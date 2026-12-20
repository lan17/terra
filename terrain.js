import * as THREE from './vendor/three.module.min.js';

const clamp = (n, a, b) => Math.min(b, Math.max(a, n));
const rad = Math.PI / 180;
const mod = (x, n) => ((x % n) + n) % n;
const uv = (lon, lat, mercator = false) => [
  mod(lon / 360 + 0.5, 1),
  mercator
    ? 0.5 - Math.asinh(Math.tan(clamp(lat, -85.0511288, 85.0511288) * rad)) / (2 * Math.PI)
    : 0.5 - lat / 180,
];

function makeTexture(bytes, w, h, global = false) {
  const t = new THREE.DataTexture(bytes, w, h, THREE.RGBAFormat);
  t.minFilter = t.magFilter = THREE.LinearFilter;
  if (global) t.wrapS = THREE.RepeatWrapping;
  t.needsUpdate = true;
  return t;
}

async function globalMap(name) {
  const r = await fetch('data/' + name + '.png');
  if (!r.ok) throw Error('Cannot read ' + name);
  const bitmap = await createImageBitmap(await r.blob(), { colorSpaceConversion: 'none' });
  const { width, height } = bitmap;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();
  const pixels = ctx.getImageData(0, 0, width, height).data;
  canvas.width = canvas.height = 1;
  return makeTexture(new Uint8Array(pixels.buffer), width, height, true);
}

// Geographic mosaics at 1' and 15", then Web Mercator relief for close land views.
function region(level, lon, lat) {
  const merc = level > 2;
  const cols = merc ? 2 ** level : level === 1 ? 48 : 192;
  const rows = merc ? cols : cols / 2;
  const count = level === 1 ? 4 : level === 2 ? 3 : 5;
  const [u, v] = uv(lon, lat, merc);
  const x = Math.round(u * cols - count / 2),
    y = clamp(Math.round(v * rows - count / 2), 0, rows - count);
  return { level, x, y, count, cols, rows, key: [level, x, y].join('/') };
}

function relative([u, v], box) {
  return [mod(u - box.x + 0.5, 1) - 0.5, v - box.y].map((n, i) => n / (i ? box.w : box.z));
}

function sample(texture, u, v, terrarium = false) {
  const { width: w, height: h, data } = texture.image;
  const x = u * w - 0.5,
    y = v * h - 0.5;
  const ix = Math.floor(x),
    iy = Math.floor(y);
  // Elevations interpolate continuously. Flags are categorical, even at coasts.
  const kind = data[4 * (clamp(Math.floor(v * h), 0, h - 1) * w + mod(Math.floor(u * w), w)) + 2] / 255;
  let elevation = 0;
  for (let j = 0; j < 2; j++)
    for (let i = 0; i < 2; i++) {
      const weight = (1 - Math.abs(x - ix - i)) * (1 - Math.abs(y - iy - j));
      const a = 4 * (clamp(iy + j, 0, h - 1) * w + mod(ix + i, w));
      elevation += weight * (data[a] * 256 + data[a + 1] - 32768 + (terrarium ? data[a + 2] / 256 : 0));
    }
  return { elevation, kind: terrarium ? Number(elevation < 0) : kind };
}

export class Terrain {
  constructor(invalidate) {
    this.invalidate = invalidate;
    this.layers = ['base', 'local', 'fine', 'detail'].map((name) => ({
      name,
      box: new THREE.Vector4(0, 0, 0, 0),
      texture: null,
      seq: 0,
      pending: null,
    }));
    this.uniforms = { coastal: { value: false }, baseStep: { value: 1 / 1800 } };
    for (const layer of this.layers) {
      this.uniforms[layer.name + 'Map'] = { value: null };
      this.uniforms[layer.name + 'Box'] = { value: layer.box };
    }
    this.worker = new Worker('detail-worker.js?v=3');
    this.worker.onmessage = ({ data }) => this.receive(data);
    this.worker.onerror = () => {
      this.error = 'Detail worker unavailable';
      this.invalidate();
    };
    this.online = true;
  }
  async init() {
    const set = (texture) => {
      this.layers[0].texture?.dispose();
      this.layers[0].texture = texture;
      this.uniforms.baseMap.value = texture;
      this.uniforms.baseStep.value = 1 / texture.image.width;
      this.invalidate();
    };
    set(await globalMap('preview'));
    if (this.maxTextureSize >= 5400)
      globalMap('world')
        .then(set)
        .catch(() => {
          this.error = 'Using preview';
          this.invalidate();
        });
  }
  receive(data) {
    const layer = this.layers[Math.min(3, data.level)];
    if (layer.seq !== data.seq || !layer.pending) return;
    if (data.partial) layer.pending.centerReady = true;
    else layer.pending = null;
    if (data.error) {
      layer.error = data.error;
      console.warn('Terrain refinement', data.error);
    } else {
      const { x, y, cols, rows, count, width, bytes, level, haveLand, haveCoast } = data;
      layer.texture?.dispose();
      layer.texture = makeTexture(new Uint8Array(bytes), width, width);
      this.uniforms[layer.name + 'Map'].value = layer.texture;
      layer.box.set(x / cols, y / rows, count / cols, count / rows);
      // A center patch does not cover the whole request. It replaces the old
      // texture, so neither region can be treated as completely loaded yet.
      layer.key = data.partial ? null : data.key;
      layer.level = level;
      layer.error = null;
      if (level > 2) {
        layer.survey = data.survey;
        this.uniforms.coastal.value = haveCoast;
        if (!haveLand && !haveCoast) layer.box.z = 0;
      }
    }
    this.invalidate();
  }
  refine(lon, lat, range) {
    const cos = Math.max(0.08, Math.cos(lat * rad));
    const zoom = clamp(Math.floor(Math.log2((40075 * cos * 2.65) / range)), 9, 15);
    const depths = [
      0,
      range < 3600 ? 1 : 0,
      this.online && range < 720 ? 2 : 0,
      this.online && range < 190 && Math.abs(lat) < 84.99 ? zoom : 0,
    ];
    for (let i = 1; i < this.layers.length; i++) {
      const layer = this.layers[i],
        level = depths[i];
      if (!level) {
        if (layer.pending) {
          this.worker.postMessage({ cancel: true, level: layer.pending.level, seq: ++layer.seq });
          layer.pending = null;
        }
        layer.box.z = 0;
        layer.key = null;
        layer.error = null;
        continue;
      }
      const target = region(level, lon, lat);
      if (layer.pending?.key === target.key) continue;
      if (layer.key === target.key) {
        if (layer.pending) {
          this.worker.postMessage({ cancel: true, level: layer.pending.level, seq: ++layer.seq });
          layer.pending = null;
        }
        layer.error = null;
        continue;
      }
      if (layer.pending && layer.pending.level !== level)
        this.worker.postMessage({ cancel: true, level: layer.pending.level, seq: layer.seq + 1 });
      layer.pending = target;
      // Panning one tile usually leaves the focus inside the previous mosaic.
      // Keep that coverage until its replacement is ready.
      const covered =
        layer.level === level &&
        layer.box.z > 0 &&
        relative(uv(lon, lat, i === 3), layer.box).every((v) => v > 0.1 && v < 0.9);
      this.worker.postMessage({ ...target, seq: ++layer.seq, preview: i > 1 && !covered });
    }
    this.invalidate();
  }
  at(lon, lat) {
    const pos = uv(lon, lat);
    let result = sample(this.layers[0].texture, ...pos);
    let spacing = this.uniforms.baseStep.value * 40075000;
    let source = 'ETOPO';
    for (let i = 1; i < this.layers.length; i++) {
      const layer = this.layers[i];
      if (!layer.box.z) continue;
      const p = relative(i === 3 ? uv(lon, lat, true) : pos, layer.box);
      if (Math.min(...p) < 0.006 || Math.max(...p) > 0.994) continue;
      const point = sample(layer.texture, ...p, i === 3);
      if (i > 1 && result.kind > 0.32 && result.kind < 0.68) continue;
      if (i === 3 && !this.uniforms.coastal.value && point.elevation <= 0 && result.elevation < -1)
        continue;
      if (i > 1 && result.kind < 0.32 && result.elevation < 0 && point.elevation < 0) point.kind = 0;
      result = point;
      if (i === 3) {
        source = 'Mapzen' + (layer.survey ? ' / ' + layer.survey : '');
        spacing = (40075000 * Math.cos(lat * rad)) / (256 * 2 ** layer.level);
      } else spacing = i === 1 ? 1855 : 464;
    }
    return { ...result, source, spacing };
  }
}
