import { Terrain } from './terrain.js?v=4';
import { Globe, R, RAD } from './globe.js?v=4';

const $ = (id) => document.getElementById(id);
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const wrap = (deg) => ((((deg + 180) % 360) + 360) % 360) - 180;
const fmt = (x) => Math.round(x).toLocaleString('en-US');
const coords = (lat, lon, d = 2) =>
  Math.abs(lat).toFixed(d) +
  '° ' +
  (lat >= 0 ? 'N' : 'S') +
  '   ' +
  Math.abs(lon).toFixed(d) +
  '° ' +
  (lon >= 0 ? 'E' : 'W');
const paths = {
  pin: 'M20 10c0 5-8 12-8 12S4 15 4 10a8 8 0 1 1 16 0ZM15 10a3 3 0 1 1-6 0 3 3 0 1 1 6 0',
  up: 'm6 15 6-6 6 6',
  down: 'm6 9 6 6 6-6',
  x: 'm6 6 12 12M18 6 6 18',
  minus: 'M5 12h14',
  plus: 'M5 12h14M12 5v14',
  info: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM12 11v6M12 7v.3',
  home: 'M3 9V3h6M3 9a9.5 9.5 0 1 1 .8 8',
  waves: 'M2 6q2.5-3 5 0t5 0 5 0 5 0M2 12q2.5-3 5 0t5 0 5 0 5 0M2 18q2.5-3 5 0t5 0 5 0 5 0',
};
for (const icon of document.querySelectorAll('[data-icon]')) {
  icon.outerHTML =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="' +
    paths[icon.dataset.icon] +
    '"/></svg>';
}
function starfield() {
  const sky = document.createElement('canvas');
  sky.width = 2160;
  sky.height = 1400;
  const ctx = sky.getContext('2d');
  let seed = 43921;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let i = 0; i < 2500; i++) {
    ctx.fillStyle = 'rgba(195,222,245,' + (0.11 + random() ** 3 * 0.63) + ')';
    ctx.beginPath();
    ctx.arc(random() * 2160, random() * 1400, 0.3 + random() ** 4 * 1.2, 0, Math.PI * 2);
    ctx.fill();
  }
  $('sky').append(sky);
}
starfield();

const cameraHome = { lat: 16, lon: -29, tilt: 0, yaw: 0, zoom: 1 };
const view = { ...cameraHome, relief: 16, level: -4000, floor: false, wireframe: false };
const canvas = $('earth');
const terrain = new Terrain(invalidate);
let globe,
  areas,
  frame,
  refinement,
  ready = false;
let kmPerPixel = 18;
const markSlider = (el) =>
  el.style.setProperty('--p', (100 * (el.value - el.min)) / (el.max - el.min) + '%');

function invalidate() {
  if (!frame && ready) frame = requestAnimationFrame(render);
}
function showImagerySource() {
  $('imagery').hidden = $('credits').hidden = !terrain.satellite;
  if (!terrain.satellite) return;
  const [eox, usgs] = terrain.imagery;
  const loading = terrain.loadingOverview || eox.pending || usgs.pending;
  const source = terrain.imageryAt(view.lon, view.lat);
  const failed = terrain.overviewError || eox.error || usgs.error || (usgs.box.z && source !== 'USGS');
  const state = loading ? ' · Loading' : failed ? ' · Fallback' : '';
  $('imagery').textContent = source + state;
  if (loading || failed) $('light').className = 'busy';
}
function render() {
  frame = 0;
  const status = globe.draw(view);
  kmPerPixel = status.kmPerPixel;
  const { point, scale } = status;
  $('stage').classList.toggle('close-view', view.zoom > 1.17 || view.tilt > 15);
  const loading = terrain.layers.some((l) => l.pending);
  const failed = terrain.error || terrain.layers.some((l) => l.error);
  const grid =
    point.spacing >= 1000 ? (point.spacing / 1000).toFixed(1) + ' km' : Math.round(point.spacing) + ' m';
  const finest = terrain.layers.findLast((l) => l.pending || l.box.z);
  const filling = loading && (!finest.pending || finest.pending.centerReady);
  const progress = filling ? 'Loading more…' : loading ? 'Loading…' : failed ? 'Fallback' : '';
  $('data').textContent = point.source + ' · ' + grid + ' grid' + (progress ? ' · ' + progress : '');
  $('light').className = loading || failed ? 'busy' : '';
  showImagerySource();
  $('factor').textContent = scale.toFixed(1).replace(/\.0$/, '') + '×';
  $('angle').textContent = Math.round(status.tilt) + '°';
  $('needle').style.transform = 'rotate(' + view.yaw + 'deg)';
  $('coords').textContent = coords(view.lat, view.lon, view.zoom > 100 ? 4 : 2);
  const width = kmPerPixel * 110;
  const step = 10 ** Math.floor(Math.log10(width));
  const length = step * (width / step >= 5 ? 5 : width / step >= 2 ? 2 : 1);
  $('scaleBar').style.width = Math.round(length / kmPerPixel) + 'px';
  $('scaleBar').textContent = length >= 1 ? fmt(length) + ' km' : fmt(length * 1000) + ' m';
}
function refine() {
  terrain.refine(view.lon, view.lat, globe.overview / view.zoom);
}
function updateStreams() {
  terrain.satellite = $('satellite').checked;
  terrain.online = $('online').checked;
  refine();
}
function changed(delay = 75) {
  view.lat = clamp(view.lat, -89.999, 89.999);
  view.lon = wrap(view.lon);
  view.zoom = clamp(view.zoom, 0.72, globe.overview / 1.6);
  view.tilt = clamp(view.tilt, 0, 75);
  $('tilt').value = view.tilt;
  markSlider($('tilt'));
  $('guide').style.opacity = '0';
  $('probe').hidden = true;
  invalidate();
  clearTimeout(refinement);
  refinement = setTimeout(refine, delay);
}

function setSea(value) {
  view.level = clamp(Math.round(Number(value) || 0), -11000, 9000);
  const m = view.level;
  $('meters').value = m;
  $('meters').style.width = String(m).length + 0.08 + 'ch';
  $('sea').value = m;
  $('sea').setAttribute('aria-valuetext', fmt(m) + ' meters');
  markSlider($('sea'));
  for (const b of document.querySelectorAll('[data-k]'))
    b.setAttribute('aria-pressed', m === -1000 * Number(b.dataset.k));
  const water = areas.water[m + 11000];
  const delta = areas.water[11000] - water;
  const percent = (100 * water) / areas.total;
  $('water').textContent = percent.toFixed(1) + '%';
  $('land').textContent = (100 - percent).toFixed(1) + '%';
  $('wet').style.width = percent + '%';
  $('added').style.width = Math.max(0, (100 * delta) / areas.total) + '%';
  $('change').lastChild.textContent = delta < 0 ? 'Flooded land' : 'Exposed seabed';
  $('change').firstChild.style.background = delta < 0 ? 'var(--ocean)' : 'var(--sand)';
  const a = Math.abs(delta);
  $('area').textContent = (a > 1e6 ? (a / 1e6).toFixed(1) + 'M' : fmt(a)) + ' km²';
  $('probe').hidden = true;
  invalidate();
}

function travel(lat, lon, zoom, tilt = 0) {
  Object.assign(view, { lat, lon, zoom, tilt, yaw: 0 });
  $('dock').classList.remove('expanded');
  $('expand').setAttribute('aria-expanded', 'false');
  $('expand').setAttribute('aria-label', 'More controls');
  changed(0);
}
const places = [
  ['North Atlantic', 'Mid-ocean ridge', 27, -36, 1.8, 0],
  ['Drake Passage', 'Antarctic land bridge', -58, -60, 6, 10],
  ['Bering Strait', 'Alaska and Siberia', 65, -169, 11, 14],
  ['Sunda Shelf', 'Southeast Asia', -3, 118, 5, 14],
  ['Mariana Trench', 'Challenger Deep', 11.36, 142.2, 74, 42],
  ['Hawaii', 'Volcanic islands', 19.6, -155.55, 97, 43],
  ['Mount Everest', 'Himalayas', 27.9881, 86.925, 900, 46],
  ['Grand Canyon', 'Colorado River', 36.105, -112.11, 700, 49],
  ['Swiss Alps', 'Matterhorn', 45.976, 7.658, 820, 50],
  ['Bay Area', 'San Francisco', 37.8, -122.39, 240, 35],
];
function bindings() {
  $('sea').oninput = (e) => setSea(e.target.value);
  $('meters').onkeydown = (e) => {
    if (e.key === 'Enter') e.target.blur();
  };
  $('meters').onfocus = (e) => {
    e.target.style.width = '6ch';
    e.target.select();
  };
  $('meters').onblur = (e) => setSea(e.target.value);
  $('less').onclick = () => setSea(view.level - 100);
  $('more').onclick = () => setSea(view.level + 100);
  $('today').onclick = () => setSea(0);
  document.querySelectorAll('[data-k]').forEach((b) => {
    b.title = 'Lower sea level by ' + b.dataset.k + ' km from today';
    b.onclick = () => setSea(-1000 * Number(b.dataset.k));
  });
  $('relief').oninput = (e) => {
    view.relief = Number(e.target.value);
    markSlider(e.target);
    invalidate();
  };
  for (const key of ['floor', 'wireframe']) {
    $(key).onchange = (e) => {
      view[key] = e.target.checked;
      invalidate();
    };
  }
  $('credits').innerHTML = $('eoxCredit').innerHTML;
  $('satellite').onchange = $('online').onchange = updateStreams;
  $('tilt').oninput = (e) => {
    view.tilt = Number(e.target.value);
    changed();
  };
  $('expand').onclick = () => {
    const open = $('dock').classList.toggle('expanded');
    $('expand').setAttribute('aria-expanded', open);
    $('expand').setAttribute('aria-label', open ? 'Fewer controls' : 'More controls');
  };
  $('home').onclick = () => travel(cameraHome.lat, cameraHome.lon, 1);
  $('north').onclick = () => {
    view.yaw = 0;
    changed();
  };
  $('in').onclick = () => zoom(1.55);
  $('out').onclick = () => zoom(1 / 1.55);
  $('places').onclick = () => $('explore').showModal();
  $('help').onclick = $('source').onclick = () => $('about').showModal();
  for (const dialog of document.querySelectorAll('dialog')) {
    dialog.querySelector('.close').onclick = () => dialog.close();
    dialog.onclick = (e) => {
      const b = dialog.getBoundingClientRect();
      if (e.clientX < b.left || e.clientX > b.right || e.clientY < b.top || e.clientY > b.bottom)
        dialog.close();
    };
  }
  for (const [label, hint, lat, lon, z, t] of places) {
    const b = document.createElement('button');
    b.append(label);
    const info = document.createElement('small');
    info.textContent = hint;
    b.append(info);
    b.onclick = () => {
      $('explore').close();
      travel(lat, lon, z, t);
    };
    $('destinations').append(b);
  }
  $('goto').onsubmit = (e) => {
    e.preventDefault();
    $('explore').close();
    travel(Number($('lat').value), Number($('lon').value), Math.max(25, view.zoom));
  };
}
function pan(dx, dy) {
  const yaw = view.yaw * RAD;
  const c = Math.cos(yaw),
    s = Math.sin(yaw),
    t = Math.max(0.4, Math.cos(view.tilt * RAD));
  const degrees = globe.overview / view.zoom / globe.focal / R / RAD;
  view.lon -= (degrees * (c * dx + (s * dy) / t)) / Math.max(0.035, Math.cos(view.lat * RAD));
  view.lat += degrees * ((c * dy) / t - s * dx);
}
function zoom(mult, x = globe.cx, y = globe.h / 2) {
  const old = view.zoom;
  view.zoom = clamp(old * mult, 0.72, globe.overview / 1.6);
  const adjusted = view.zoom / old - 1;
  pan((globe.cx - x) * adjusted, (globe.h / 2 - y) * adjusted);
  changed();
}
function showPoint(x, y) {
  const hit = globe.locate(x, y);
  const probe = $('probe');
  if (!hit) {
    probe.hidden = true;
    return;
  }
  const title = hit.lake ? 'Inland water' : fmt(hit.elevation) + ' m';
  const label = hit.lake
    ? ''
    : hit.wet
      ? fmt(Math.max(0, view.level - hit.elevation)) + ' m deep'
      : hit.ocean
        ? 'Exposed seabed'
        : 'Land';
  probe.innerHTML = '<b>' + title + '</b>' + coords(hit.lat, hit.lon, 3) + (label ? '<br>' + label : '');
  probe.hidden = false;
  probe.style.left = clamp(x + 16, 3, globe.w - probe.offsetWidth - 4) + 'px';
  probe.style.top = clamp(y + 16, 3, globe.h - probe.offsetHeight - 4) + 'px';
}
function gestures() {
  const pointers = new Map();
  let moved = 0,
    hoverFrame;
  canvas.oncontextmenu = (e) => e.preventDefault();
  canvas.onpointerdown = (e) => {
    canvas.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, e);
    moved = pointers.size > 1 ? 10 : 0;
    $('probe').hidden = true;
  };
  canvas.onpointermove = (e) => {
    const prev = pointers.get(e.pointerId);
    if (!prev) {
      if (e.pointerType === 'mouse') {
        cancelAnimationFrame(hoverFrame);
        hoverFrame = requestAnimationFrame(() => showPoint(e.offsetX, e.offsetY));
      }
      return;
    }
    cancelAnimationFrame(hoverFrame);
    const dx = e.clientX - prev.clientX,
      dy = e.clientY - prev.clientY;
    moved += Math.hypot(dx, dy);
    pointers.set(e.pointerId, e);
    if (pointers.size === 2) {
      const other = [...pointers.values()].find((p) => p !== e);
      const span = (p) => Math.hypot(p.clientX - other.clientX, p.clientY - other.clientY);
      view.tilt -= dy * 0.18;
      zoom(
        span(e) / Math.max(1, span(prev)),
        (e.offsetX + other.offsetX) / 2,
        (e.offsetY + other.offsetY) / 2,
      );
      return;
    }
    if (e.shiftKey || e.buttons & 2) {
      view.yaw += dx * 0.33;
      view.tilt -= dy * 0.29;
    } else pan(dx, dy);
    changed();
  };
  canvas.onpointerup = (e) => {
    pointers.delete(e.pointerId);
    if (moved < 4 && e.pointerType !== 'mouse') showPoint(e.offsetX, e.offsetY);
  };
  canvas.onpointercancel = canvas.onlostpointercapture = (e) => pointers.delete(e.pointerId);
  canvas.onpointerleave = (e) => {
    // Touch releases fire pointerleave immediately after showing the reading.
    if (e.pointerType !== 'mouse') return;
    cancelAnimationFrame(hoverFrame);
    $('probe').hidden = true;
  };
  canvas.ondblclick = (e) => {
    const hit = globe.locate(e.offsetX, e.offsetY);
    if (hit) {
      view.lon = hit.lon;
      view.lat = hit.lat;
      zoom(2.5);
    }
  };
  canvas.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      const delta = e.deltaY * (e.deltaMode === 1 ? 18 : 1) * (e.ctrlKey ? 4 : 1);
      zoom(Math.exp(-clamp(delta * 0.0027, -0.45, 0.45)), e.offsetX, e.offsetY);
    },
    { passive: false },
  );
  document.addEventListener('keydown', (e) => {
    if (document.querySelector('dialog[open]') || e.metaKey || e.ctrlKey || e.altKey) return;
    const key = e.key.toLowerCase();
    if ((key === 'w' || key === 's') && !e.target.matches('input[type=number]')) {
      if (!e.repeat) $(key === 'w' ? 'wireframe' : 'satellite').click();
      return;
    }
    if (e.target.matches('input')) return;
    const move = { ArrowRight: [-50, 0], ArrowLeft: [50, 0], ArrowUp: [0, 50], ArrowDown: [0, -50] }[e.key];
    if (move) {
      pan(...move);
      changed();
    } else if (e.key === '+' || e.key === '=') zoom(1.45);
    else if (e.key === '-') zoom(1 / 1.45);
    else if (e.key === 'Home') $('home').click();
    else return;
    e.preventDefault();
  });
}
async function start() {
  globe = new Globe(canvas, terrain);
  const [data] = await Promise.all([fetch('data/area.json').then((r) => r.json()), terrain.init()]);
  areas = data;
  bindings();
  gestures();
  ready = true;
  $('loading').hidden = true;
  updateStreams();
  setSea(view.level);
  markSlider($('tilt'));
  markSlider($('relief'));
  new ResizeObserver(() => {
    const previous = globe.overview;
    globe.resize();
    // Rotation changes the camera range and can cross a tile zoom boundary.
    if (globe.overview !== previous) changed();
    else invalidate();
  }).observe($('stage'));
}
start().catch((error) => {
  console.error(error);
  $('loading').textContent = 'Could not load Earth. Open the local app with WebGL 2 enabled.';
});
