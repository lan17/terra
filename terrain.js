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

// A single equirectangular image covers the globe, including the polar caps.
const overviewURL =
  'https://tiles.maps.eox.at/map?SERVICE=WMS&REQUEST=GetMap&VERSION=1.1.1&LAYERS=s2cloudless-2025' +
  '&STYLES=&SRS=EPSG:4326&BBOX=-180,-90,180,90&WIDTH=2048&HEIGHT=1024&FORMAT=image/jpeg';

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

// Avoid querying USGS globally. These rough bounds include border tiles,
// whose missing or transparent pixels fall through to Sentinel-2.
function nearUS(lon, lat) {
  return (
    (lat >= 24 && lat <= 50 && lon >= -125 && lon <= -66) ||
    (lat >= 51 && lat <= 72 && (lon <= -130 || lon >= 172)) || // Alaska
    (lat >= 18 && lat <= 23 && lon >= -161 && lon <= -154) || // Hawaii
    (lat >= 17 && lat <= 19 && lon >= -68 && lon <= -64) || // Puerto Rico and USVI
    (lat >= 13 && lat <= 21 && lon >= 144 && lon <= 146) || // Guam and the Marianas
    (lat >= -15 && lat <= -10 && lon >= -172 && lon <= -168) // American Samoa
  );
}

// Geographic mosaics at 1' and 15", then Web Mercator for terrain and photos.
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
    const makeLayer = (name) => ({
      name,
      box: new THREE.Vector4(0, 0, 0, 0),
      texture: null,
      seq: 0,
      pending: null,
    });
    this.layers = ['base', 'local', 'fine', 'detail'].map(makeLayer);
    this.imagery = ['eox', 'usgs'].map(makeLayer);
    this.uniforms = {
      coastal: { value: false },
      baseStep: { value: 1 / 1800 },
      overviewMap: { value: null },
      showOverview: { value: false },
    };
    for (const layer of [...this.layers, ...this.imagery]) {
      this.uniforms[layer.name + 'Map'] = { value: null };
      this.uniforms[layer.name + 'Box'] = { value: layer.box };
    }
    this.worker = new Worker('detail-worker.js?v=4');
    this.worker.onmessage = ({ data }) => this.receive(data);
    this.worker.onerror = () => {
      this.error = 'Detail worker unavailable';
      this.invalidate();
    };
    this.online = true;
    this.satellite = false;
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
  async loadOverview() {
    this.loadingOverview = true;
    this.overviewError = false;
    try {
      const texture = await new THREE.TextureLoader().loadAsync(overviewURL);
      texture.flipY = false;
      texture.wrapS = THREE.RepeatWrapping;
      this.uniforms.overviewMap.value = texture;
      this.uniforms.showOverview.value = this.satellite;
    } catch {
      this.overviewError = true;
    } finally {
      this.loadingOverview = false;
      this.invalidate();
    }
  }
  receive(data) {
    const photo = this.imagery.find((layer) => layer.name === data.name);
    const layer = photo || this.layers.find((layer) => layer.name === data.name);
    if (layer.seq !== data.seq || !layer.pending) return;
    if (data.partial) layer.pending.centerReady = true;
    else layer.pending = null;
    if (data.error) {
      layer.error = data.error;
      console.warn('Terrain refinement', data.error);
    } else if (data.empty) {
      layer.box.z = 0;
      layer.key = null;
      layer.error = 'Imagery unavailable';
    } else {
      const { x, y, cols, rows, count, width, bytes, level, haveLand, haveCoast } = data;
      layer.texture?.dispose();
      layer.texture = makeTexture(new Uint8Array(bytes), width, width);
      if (photo) {
        layer.texture.generateMipmaps = true;
        layer.texture.minFilter = THREE.LinearMipmapLinearFilter;
        layer.texture.premultiplyAlpha = true;
      }
      this.uniforms[layer.name + 'Map'].value = layer.texture;
      layer.box.set(x / cols, y / rows, count / cols, count / rows);
      // A center patch does not cover the whole request. It replaces the old
      // texture, so neither region can be treated as completely loaded yet.
      layer.key = data.partial || data.missing ? null : data.key;
      layer.level = level;
      layer.error = data.missing ? 'Incomplete imagery' : null;
      if (layer.name === 'detail') {
        layer.survey = data.survey;
        this.uniforms.coastal.value = haveCoast;
        if (!haveLand && !haveCoast) layer.box.z = 0;
      }
    }
    this.invalidate();
  }
  // One request per layer. Elevation and imagery can advance independently,
  // even when their source tiles happen to use the same zoom level.
  request(layer, level, lon, lat) {
    const target = level && region(level, lon, lat);
    if (!target || layer.key === target.key) {
      if (layer.pending) {
        this.worker.postMessage({ cancel: true, name: layer.name, seq: ++layer.seq });
        layer.pending = null;
      }
      if (!target) {
        layer.box.z = 0;
        layer.key = null;
      }
      layer.error = null;
      return;
    }
    if (layer.pending?.key === target.key) return;
    layer.pending = target;
    // Panning one tile usually leaves the focus inside the previous mosaic.
    // Keep that coverage until its replacement is ready.
    const covered =
      layer.level === level &&
      layer.box.z > 0 &&
      relative(uv(lon, lat, level > 2), layer.box).every((v) => v > 0.1 && v < 0.9);
    this.worker.postMessage({
      ...target,
      name: layer.name,
      seq: ++layer.seq,
      preview: level > 1 && !covered,
    });
  }
  refine(lon, lat, range) {
    const cos = Math.max(0.08, Math.cos(lat * rad));
    const tileZoom = Math.log2((40075 * cos * 2.65) / range);
    const zoom = Math.floor(tileZoom);
    const mercator = Math.abs(lat) < 84.99;
    this.request(this.layers[1], range < 3600 && 1, lon, lat);
    this.request(this.layers[2], this.online && range < 720 && 2, lon, lat);
    this.request(this.layers[3], this.online && range < 190 && mercator && clamp(zoom, 9, 15), lon, lat);

    const overview = this.uniforms.overviewMap.value;
    this.uniforms.showOverview.value = this.satellite && !!overview;
    if (!this.satellite) this.overviewError = false;
    if (this.satellite && !overview && !this.loadingOverview && !this.overviewError) this.loadOverview();
    // Always keep Sentinel-2 underneath close US views. The aerial service
    // has gaps even inside its bounds, especially along coastlines.
    const local = this.satellite && mercator && zoom >= 4;
    this.request(this.imagery[0], local && Math.min(zoom, 14), lon, lat);
    // Aerial can refine half a zoom step earlier, since Sentinel-2 covers its edges.
    const aerial = Math.round(tileZoom);
    const usgs = local && aerial >= 15 && nearUS(lon, lat);
    this.request(this.imagery[1], usgs && Math.min(aerial, 16), lon, lat);
    this.invalidate();
  }
  // A mosaic can straddle a border. Report the photo under the camera target.
  imageryAt(lon, lat) {
    const position = uv(lon, lat, true);
    for (let i = this.imagery.length - 1; i >= 0; i--) {
      const { box, name, texture } = this.imagery[i];
      if (!box.z || Math.abs(lat) >= 85) continue;
      const [u, v] = relative(position, box);
      if (Math.min(u, v) < 0.003 || Math.max(u, v) > 0.997) continue;
      const { data, width } = texture.image;
      if (data[4 * (Math.floor(v * width) * width + Math.floor(u * width)) + 3]) return name.toUpperCase();
    }
    return this.uniforms.showOverview.value ? 'EOX' : 'Satellite';
  }
  at(lon, lat) {
    const pos = uv(lon, lat);
    const result = sample(this.layers[0].texture, ...pos);
    let spacing = this.uniforms.baseStep.value * 40075000;
    let source = 'ETOPO';
    for (let i = 1; i < this.layers.length; i++) {
      const layer = this.layers[i];
      if (!layer.box.z || (i === 3 && Math.abs(lat) >= 85)) continue;
      const p = relative(i === 3 ? uv(lon, lat, true) : pos, layer.box);
      // Match edgeBlend in globe.js. A small elevation mismatch at a tile
      // edge can put the camera underground at high vertical scales.
      const rim = Math.min(p[0], p[1], 1 - p[0], 1 - p[1]);
      if (rim <= 0.003) continue;
      const t = clamp((rim - 0.003) / (0.065 - 0.003), 0, 1);
      const weight = t * t * (3 - 2 * t);
      const point = sample(layer.texture, ...p, i === 3);
      if (i > 1 && result.kind > 0.32 && result.kind < 0.68) continue;
      if (i === 3 && !this.uniforms.coastal.value && point.elevation <= 0 && result.elevation < -1)
        continue;
      if (i > 1 && result.kind < 0.32 && result.elevation < 0 && point.elevation < 0) point.kind = 0;
      result.elevation += weight * (point.elevation - result.elevation);
      if (weight <= 0.5) continue;
      result.kind = point.kind;
      if (i === 3) {
        source = 'Mapzen' + (layer.survey ? ' / ' + layer.survey : '');
        spacing = (40075000 * Math.cos(lat * rad)) / (256 * 2 ** layer.level);
      } else spacing = i === 1 ? 1855 : 464;
    }
    return { ...result, source, spacing };
  }
}
