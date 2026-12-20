// Decode elevation off the render thread. All mosaics use UV north to south.
// R and G are the high and low bytes of elevation in metres, biased by 32768.
importScripts('vendor/geotiff.js');

const tiles = new Map();
const rasters = new Map();
const wrap = (n, size) => ((n % size) + size) % size;
const clamp = (n, a, b) => Math.max(a, Math.min(b, n));

async function cached(cache, key, max, load) {
  if (cache.has(key)) {
    const entry = cache.get(key);
    cache.delete(key);
    cache.set(key, entry);
    return entry;
  }
  const result = load();
  cache.set(key, result);
  if (cache.size > max) cache.delete(cache.keys().next().value);
  try {
    return await result;
  } catch (error) {
    if (cache.get(key) === result) cache.delete(key);
    throw error;
  }
}

async function image(url) {
  return cached(tiles, url, 128, async () => {
    const response = await fetch(url, { signal: AbortSignal.timeout(14000) });
    if (!response.ok) throw Error('Tile ' + response.status);
    const sources = response.headers.get('x-amz-meta-x-imagery-sources') || '';
    const bitmap = await createImageBitmap(await response.blob(), { colorSpaceConversion: 'none' });
    return { bitmap, sources };
  });
}

function tiff(col, row) {
  const west = col * 15 - 180,
    north = 90 - row * 15;
  const name =
    (north < 0 ? 'S' : 'N') +
    String(Math.abs(north)).padStart(2, '0') +
    (west < 0 ? 'W' : 'E') +
    String(Math.abs(west)).padStart(3, '0');
  return cached(rasters, name, 8, async () => {
    const url =
      'https://www.ngdc.noaa.gov/mgg/global/relief/ETOPO2022/data/15s/15s_surface_elev_gtif/ETOPO_2022_v1_15s_' +
      name +
      '_surface.tif';
    const file = await GeoTIFF.fromUrl(
      url,
      { blockSize: 65536, cacheSize: 64 },
      AbortSignal.timeout(15000),
    );
    return file.getImage();
  });
}

async function readNOAA(x, y) {
  const col = Math.floor(x / 8),
    row = Math.floor(y / 8);
  const ox = (x % 8) * 450,
    oy = (y % 8) * 450;
  const dem = await tiff(col, row);
  const [values] = await dem.readRasters({
    window: [ox, oy, ox + 450, oy + 450],
    signal: AbortSignal.timeout(18000),
  });
  const pixels = new ImageData(450, 450);
  for (let i = 0; i < values.length; i++) {
    const h = clamp(Math.round(values[i]) + 32768, 0, 65535);
    pixels.data[4 * i] = h >> 8;
    pixels.data[4 * i + 1] = h & 255;
    pixels.data[4 * i + 2] = values[i] < 0 ? 255 : 0;
    pixels.data[4 * i + 3] = 255;
  }
  return pixels;
}

const newest = {};
async function mosaic(request) {
  const { level, seq, x, y, count, cols, rows } = request;
  const size = level > 2 ? 256 : 450;
  const surface = new OffscreenCanvas(size * count, size * count);
  const ctx = surface.getContext('2d', { willReadFrequently: true });
  const queue = [];
  for (let j = 0; j < count; j++) for (let i = 0; i < count; i++) queue.push([i, j]);
  const center = (count - 1) / 2;
  const distance = ([i, j]) => (i - center) ** 2 + (j - center) ** 2;
  queue.sort((a, b) => distance(a) - distance(b));
  // The inner 3x3 Mapzen tiles (or single NOAA window) can be displayed
  // before the outer ring finishes. Only publish complete rectangles.
  let innerLeft = (count - 2) ** 2;
  let haveLand = false,
    haveCoast = false;
  let survey = '';
  function publish(inset) {
    if (newest[level] !== seq) return;
    const span = count - 2 * inset;
    const width = span * size;
    const { data } = ctx.getImageData(inset * size, inset * size, width, width);
    self.postMessage(
      {
        ...request,
        x: x + inset,
        y: y + inset,
        count: span,
        partial: inset > 0,
        haveLand,
        haveCoast,
        survey,
        width,
        bytes: data.buffer,
      },
      [data.buffer],
    );
  }
  async function load() {
    while (queue.length && newest[level] === seq) {
      const [i, j] = queue.shift();
      const tx = wrap(x + i, cols),
        ty = clamp(y + j, 0, rows - 1);
      if (level === 2) {
        const tile = await cached(tiles, 'tiff/' + tx + '/' + ty, 128, () => readNOAA(tx, ty));
        ctx.putImageData(tile, i * size, j * size);
      } else {
        const url =
          level === 1
            ? 'data/tiles/' + tx + '-' + ty + '.png'
            : 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/' +
              level +
              '/' +
              tx +
              '/' +
              ty +
              '.png';
        const { bitmap, sources } = await image(url);
        ctx.drawImage(bitmap, i * size, j * size);
        if (level > 2) {
          if (i === center && j === center)
            survey = sources
              .split('/')[0]
              .replace(/[^a-z0-9_]/gi, '')
              .slice(0, 20)
              .toUpperCase();
          haveCoast ||= sources.includes('topobathy');
          haveLand ||=
            !sources || /srtm|ned|3dep|eu_dem|arctic|canada|australia|gmted|lidar/i.test(sources);
        }
      }
      if (request.preview && i > 0 && j > 0 && i < count - 1 && j < count - 1) {
        if (--innerLeft === 0) publish(1);
      }
    }
  }
  // A failed border request must not prevent in-flight center tiles from displaying.
  const results = await Promise.allSettled(Array.from({ length: level > 2 ? 6 : 4 }, load));
  const failure = results.find((result) => result.status === 'rejected');
  if (failure) throw failure.reason;
  publish(0);
}

self.onmessage = ({ data }) => {
  newest[data.level] = data.seq;
  if (data.cancel) return;
  mosaic(data).catch((e) => {
    if (newest[data.level] !== data.seq) return;
    self.postMessage({ ...data, error: String(e) });
  });
};
