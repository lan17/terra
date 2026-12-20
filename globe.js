import * as T from './vendor/three.module.min.js';

export const R = 6371,
  RAD = Math.PI / 180;
// Check the path to the camera target at the same density used for picking.
const sightlineSteps = 32;
const wrap = (value, period) => value - period * Math.round(value / period);
const common = `
  uniform mat3 basis;
  uniform float sea, vertical, baseStep, distanceKm;
  uniform sampler2D baseMap,localMap,fineMap,detailMap;
  uniform vec4 localBox, fineBox, detailBox;
  uniform bool coastal, showFloor;
  uniform float wireSegments;
  varying vec2 vGrid;
  const float radius=6371.0;
  const float pi=3.14159265359;
  vec2 toUV(vec3 n){
    return vec2(atan(n.y,n.x)/(2.*pi)+.5,.5-atan(n.z,length(n.xy))/pi);
  }
  bool lake(float k){return k>.32 && k<.68;}
  vec2 readGrid(sampler2D tex, vec2 uv,bool merc){
    vec3 t=textureLod(tex,uv,0.).rgb;
    float h=dot(t.rg,vec2(65280.,255.))-32768.;
    if(merc){
      h+=t.b*(255./256.);
      return vec2(h,h<0.?1.:0.);
    }
    // Mask classes must not interpolate into a spurious lake along the coast.
    if(t.b>0. && t.b<1.){
      ivec2 dims=textureSize(tex,0);
      t.b=texelFetch(tex,clamp(ivec2(uv*vec2(dims)),ivec2(0),dims-1),0).b;
    }
    return vec2(h,t.b);
  }
  vec2 patchUV(vec2 uv,vec4 box){
    vec2 offset=uv-box.xy;
    offset.x-=floor(offset.x+.5);
    return offset/box.zw;
  }
  float edgeBlend(vec2 uv){
    vec2 rim=min(uv,1.-uv);
    return smoothstep(.003,.065,min(rim.x,rim.y));
  }
  vec2 webMercator(vec2 uv){
    return vec2(uv.x,.5-log(tan(pi*(.5-uv.y*.5)))/(2.*pi));
  }
  void refine(inout vec3 value,sampler2D tex,vec2 uv,vec4 box,bool merc,bool masked){
    vec2 p=patchUV(uv,box);
    float weight=edgeBlend(p);
    if(weight<=0.)return;
    vec2 cell=readGrid(tex,p,merc);
    if(merc && !coastal && cell.x<=0. && value.x< -1.)return;
    // Preserve inland depressions when the finer grid only provides elevation.
    if(!masked && value.y<.32 && value.x<0. && cell.x<0.)cell.y=0.;
    float stepU=box.z/float(textureSize(tex,0).x);
    value.x=mix(value.x,cell.x,weight);
    if(weight>.5)value.y=cell.y;
    value.z=mix(value.z,stepU,weight);
  }
  vec3 terrain(vec2 uv){
    uv.x=fract(uv.x);
    vec3 a=vec3(readGrid(baseMap,uv,false),baseStep);
    if(localBox.z>0.)refine(a,localMap,uv,localBox,false,true);
    if(!lake(a.y)){
      if(fineBox.z>0.) refine(a,fineMap,uv,fineBox,false,false);
      if(detailBox.z>0. && abs(uv.y-.5)<.47222){
        refine(a,detailMap,webMercator(uv),detailBox,true,false);
      }
    }
    return a;
  }
  bool flooded(vec3 a){
    if(lake(a.y))return true;
    if(a.y>.68)return a.x<sea||sea>=0.;
    return sea>0.&&a.x<sea;
  }
`;

const vertexShader =
  common +
  `
  uniform float radialLog;
  uniform float wireScale;
  uniform vec2 wireOffset;
  varying vec3 vDir,vNormal,vView;
  void main(){
    vGrid=uv*wireSegments;
    vec2 direction=position.xy;
    float slope=exp(position.z*radialLog)-1.;
    if(wireSegments>0.){
      // Shift before the skew and keep the central lattice evenly spaced.
      // Only the outer rows need to stretch toward the horizon.
      vec2 grid=position.xy+wireOffset;
      vec2 p=vec2(grid.x-.5*grid.y,.8660254*grid.y);
      float r=length(p);
      direction=p/max(r,1e-6);
      float outer=max(0.,(r-.65)/.35);
      float edge=max(.001,1.-outer*outer);
      slope=wireScale*r/(edge*edge);
    }
    float angle=min(1.86,slope*distanceKm/radius);
    vec3 local=vec3(direction*sin(angle),cos(angle));
    vDir=basis*local;
    vec3 a=terrain(toUV(vDir));
    float h=a.x;
    if(!showFloor && !lake(a.y) && flooded(a))h=sea;
    h*=vertical*.001;
    float s=sin(.5*angle);
    vec3 xyz=vec3((radius+h)*local.xy,h*local.z-2.*radius*s*s);
    vNormal=local;
    vView=cameraPosition-xyz;
    gl_Position=projectionMatrix*modelViewMatrix*vec4(xyz,1.);
  }
`;

const fragmentShader =
  common +
  `
  varying vec3 vDir,vNormal,vView;
  uniform float pixelKm;
  uniform sampler2D overviewMap,eoxMap,usgsMap;
  uniform vec4 eoxBox,usgsBox;
  uniform bool showOverview;
  vec4 overlay(vec4 base,sampler2D tex,vec4 box,vec2 uv){
    if(box.z<=0.)return base;
    vec2 pos=patchUV(uv,box);
    float weight=edgeBlend(pos);
    if(weight<=0.)return base;
    // Premultiplied alpha preserves the underlying image across coverage gaps.
    vec4 photo=texture2D(tex,pos)*weight;
    return photo+base*(1.-photo.a);
  }
  vec4 imagery(vec2 uv){
    vec4 photo=showOverview?texture2D(overviewMap,uv):vec4(0.);
    if((eoxBox.z>0.||usgsBox.z>0.) && abs(uv.y-.5)<.47222){
      vec2 m=webMercator(uv);
      photo=overlay(photo,eoxMap,eoxBox,m);
      photo=overlay(photo,usgsMap,usgsBox,m);
    }
    return photo;
  }
  vec3 dryLand(float h,float lat){
    vec3 grass=mix(vec3(.160,.405,.315),vec3(.47,.625,.362),smoothstep(-80.,850.,h));
    vec3 ochre=mix(grass,vec3(.70,.615,.415),smoothstep(730.,2200.,h));
    vec3 rock=mix(ochre,vec3(.61,.535,.455),smoothstep(2100.,3300.,h));
    float snow=smoothstep(3350.,6400.,h+pow(abs(lat),5.)*4100.);
    snow=max(snow,smoothstep(.927,.96,abs(lat))*smoothstep(10.,300.,h));
    return mix(rock,vec3(.774,.838,.89),snow);
  }
  vec3 shore(float depth){
    vec3 c=mix(vec3(.95,.765,.44),vec3(.805,.487,.241),smoothstep(0.,5300.,depth));
    return mix(c,vec3(.459,.247,.179),smoothstep(5400.,10500.,depth));
  }
  vec3 ocean(float d){
    vec3 a=mix(vec3(.145,.742,.729),vec3(.09,.508,.646),smoothstep(0.,160.,d));
    a=mix(a,vec3(.048,.370,.580),smoothstep(150.,720.,d));
    a=mix(a,vec3(.034,.173,.350),smoothstep(500.,4500.,d));
    return mix(a,vec3(.008,.065,.18),smoothstep(3900.,8900.,d));
  }
  void main(){
    vec3 n=normalize(vNormal);
    vec3 look=normalize(vView);
    vec3 dir=normalize(vDir);
    vec2 uv=toUV(dir);
    vec3 a=terrain(uv);
    float h=a.x;
    bool wet=flooded(a);
    bool inland=lake(a.y);
    float coslat=max(.035,length(dir.xy));
    float stepV=max(a.z*mix(2.4,1.,smoothstep(0.,.0000006,a.z)),.68*pixelKm/40030.);
    float stepU=max(a.z,stepV/coslat);
    float e=terrain(uv+vec2(stepU,0.)).x;
    float north=terrain(uv-vec2(0.,stepV*2.)).x;
    vec2 slope=(vec2(e,north)-h)/(vec2(stepU*coslat,stepV)*40030000.);
    float amp=clamp(1.5*sqrt(max(pixelKm,.18)),1.15,7.)+vertical*.32;
    vec2 grad=slope*(wet && !showFloor ? amp*.47:amp);
    vec3 normal=normalize(vec3(-grad,1.));
    float side=dot(normal,normalize(vec3(-.73,.6,.64)));
    float shade=.655+.607*side;
    vec3 rgb;
    if(wet){
      rgb=inland?vec3(.083,.367,.523):ocean(max(sea-h,0.));
      if(!showFloor)shade=mix(1.,shade,.65);
    }else if(a.y>.68){
      rgb=shore(-h);
    }else{
      vec4 photo=imagery(uv);
      rgb=photo.rgb+dryLand(max(0.,h),dir.z)*(1.-photo.a);
      // Photos already carry shadows. Retain enough relief to read the terrain.
      shade=mix(shade,1.,.62*photo.a);
    }
    // Soft directional light, and a thin atmospheric rim at the horizon.
    float daylight=dot(n,normalize(vec3(-.48,.56,.87)));
    float farView=smoothstep(180.,11000.,distanceKm);
    float light=mix(.99,.78+.29*daylight,farView);
    float rim=pow(1.-clamp(dot(n,look),0.,1.),3.8);
    rgb*=max(.31,shade)*light;
    rgb=mix(rgb,vec3(.38,.73,.99),rim*(.27+.36*farView));
    if(wireSegments>0.){
      // These three integer isolines are the edges of the indexed plane triangles.
      // Screen-space derivatives give them a consistent antialiased stroke.
      vec3 g=vec3(vGrid,vGrid.x-vGrid.y);
      vec3 dx=dFdx(g),dy=dFdy(g);
      vec3 width=max(sqrt(dx*dx+dy*dy),vec3(1e-6));
      vec3 d=abs(fract(g+.5)-.5)/width;
      // A quadratic B-spline spreads the stroke across subpixel shifts.
      // Fade line families as their spacing approaches two raster pixels.
      vec3 outer=max(1.5-d,0.), inner=max(.5-d,0.);
      vec3 lines=.545*(outer*outer-3.*inner*inner)*(1.-smoothstep(.24,.5,width));
      float stroke=max(lines.x,max(lines.y,lines.z));
      // Distant, stretched triangles sweep much faster than the foreground.
      stroke*=1.-.8*smoothstep(1.8,3.8,length(vView)/distanceKm);
      vec3 ink=wet?vec3(.14,.68,1.):a.y>.68?vec3(1.,.72,.33):vec3(.44,1.,.78);
      rgb=mix(rgb*.23+vec3(.008,.02,.032),mix(ink,rgb,.24),stroke);
    }
    gl_FragColor=vec4(rgb,1.);
  }
`;

function rings(segments, bands) {
  const vertices = new Float32Array((bands + 1) * segments * 3);
  const indices = new Uint32Array(6 * bands * segments);
  let at = 0;
  for (let j = 0; j <= bands; j++)
    for (let i = 0; i < segments; i++) {
      const a = j * segments + i,
        b = j * segments + ((i + 1) % segments);
      const angle = (2 * Math.PI * i) / segments;
      vertices[3 * a] = Math.cos(angle);
      vertices[3 * a + 1] = Math.sin(angle);
      vertices[3 * a + 2] = j / bands;
      if (j === bands) continue;
      indices[at++] = a;
      indices[at++] = a + segments;
      indices[at++] = b + segments;
      indices[at++] = a;
      indices[at++] = b + segments;
      indices[at++] = b;
    }
  const geo = new T.BufferGeometry();
  geo.setAttribute('position', new T.BufferAttribute(vertices, 3));
  geo.setIndex(new T.BufferAttribute(indices, 1));
  return geo;
}

export function surface(point, level, showFloor) {
  const { kind, elevation: h } = point;
  const lake = kind > 0.32 && kind < 0.68;
  const ocean = kind > 0.68;
  const wet = lake || (ocean ? h < level || level >= 0 : level > 0 && h < level);
  return { wet, lake, ocean, altitude: wet && !lake && !showFloor ? level : h };
}

export class Globe {
  constructor(canvas, terrain) {
    this.renderer = new T.WebGLRenderer({
      canvas,
      alpha: true,
      antialias: true,
      powerPreference: 'high-performance',
    });
    terrain.maxTextureSize = this.renderer.capabilities.maxTextureSize;
    this.terrain = terrain;
    this.scene = new T.Scene();
    this.camera = new T.PerspectiveCamera(36, 1, 0.1, 50000);
    this.basis = new T.Matrix3();
    this.u = {
      ...terrain.uniforms,
      basis: { value: this.basis },
      sea: { value: 0 },
      showFloor: { value: false },
      vertical: { value: 1 },
      radialLog: { value: 1 },
      distanceKm: { value: 1 },
      pixelKm: { value: 1 },
      wireSegments: { value: 0 },
      wireScale: { value: 0 },
      wireOffset: { value: new T.Vector2() },
    };
    const material = new T.ShaderMaterial({ uniforms: this.u, vertexShader, fragmentShader });
    const small = matchMedia('(pointer: coarse)').matches;
    this.solid = rings(small ? 768 : 1280, small ? 272 : 416);
    const segments = small ? 160 : 240;
    this.wire = new T.PlaneGeometry(2.4, 2.4, segments, segments);
    this.mesh = new T.Mesh(this.solid, material);
    this.mesh.frustumCulled = false;
    this.scene.add(this.mesh);
    this.resize();
  }
  resize() {
    const { clientWidth: w, clientHeight: h } = this.renderer.domElement;
    this.w = w;
    this.h = h;
    const sidebar = parseFloat(
      getComputedStyle(this.renderer.domElement.parentElement).getPropertyValue('--sidebar'),
    );
    this.cx = (w + sidebar) * 0.5;
    this.camera.setViewOffset(w, h, -sidebar * 0.5, 0, w, h);
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, 1.65, Math.sqrt(3200000 / (w * h))));
    this.renderer.setSize(w, h, false);
    this.focal = (h * 0.5) / Math.tan(18 * RAD);
    this.u.wireScale.value = (1.6 * Math.min(w - sidebar, h)) / this.focal;
    this.overview = R * (Math.sqrt(1 + (this.focal / (Math.min(w - sidebar, h) * 0.385)) ** 2) - 1);
  }
  #alignWire(lon, lat, distance) {
    const last = this.wireFocus;
    this.wireFocus = { lon, lat };
    if (!last) return;
    const scale = (R * RAD) / (distance * this.u.wireScale.value);
    const east = wrap(lon - last.lon, 360) * Math.cos((lat + last.lat) * RAD * 0.5) * scale;
    const north = (lat - last.lat) * scale;
    // Invert the equilateral skew and wrap by whole cells, so the same
    // vertices follow the ground as the camera moves across the mesh.
    const { width, widthSegments } = this.wire.parameters;
    const pitch = width / widthSegments;
    const offset = this.u.wireOffset.value;
    const x = offset.x - east - north / Math.sqrt(3);
    const y = offset.y - (2 * north) / Math.sqrt(3);
    offset.set(wrap(x, pitch), wrap(y, pitch));
  }
  draw(view) {
    const { lon, lat, yaw, tilt, level, floor, relief } = view;
    const r = this.overview / view.zoom;
    const a = lon * RAD,
      b = lat * RAD;
    const ca = Math.cos(a),
      sa = Math.sin(a),
      cb = Math.cos(b),
      sb = Math.sin(b);
    this.basis.set(-sa, -sb * ca, cb * ca, ca, -sb * sa, cb * sa, 0, cb, sb);
    const scale = view.autoScale ? 1 + (relief - 1) * Math.min(1, r / 2600) : relief;
    const point = this.terrain.at(lon, lat);
    const up = surface(point, level, floor).altitude * 0.001 * scale;
    let t = tilt * RAD;
    const y = yaw * RAD;
    const { sin, cos } = Math;
    const camera = this.camera;
    // With fixed exaggeration a ridge can rise hundreds of km above the target.
    // Protect the sightline by reducing tilt, never the requested scale.
    const margin = Math.min(0.2, 0.09 * r);
    const target = new T.Vector3(0, 0, up);
    const probe = new T.Vector3();
    for (;;) {
      camera.position.set(r * sin(y) * sin(t), -r * cos(y) * sin(t), up + r * cos(t));
      if (!t) break;
      let blocked = false;
      for (let i = 1; i <= sightlineSteps; i++) {
        const f = i / sightlineSteps;
        probe.lerpVectors(target, camera.position, f);
        if (probe.z > 9.1 * scale + margin) break;
        if (this.sampleAt(probe, level, floor, scale).clearance <= margin * f) {
          blocked = true;
          break;
        }
      }
      if (!blocked) break;
      t = Math.max(0, t - 3 * RAD);
    }
    camera.up.set(-sin(y) * cos(t), cos(y) * cos(t), sin(t));
    camera.lookAt(0, 0, up);
    camera.near = Math.max(0.004, r * 0.001);
    camera.far = r + 2.2 * R;
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld();
    this.mesh.geometry = view.wireframe ? this.wire : this.solid;
    if (view.wireframe) this.#alignWire(lon, lat, r);
    this.u.wireSegments.value = view.wireframe ? this.wire.parameters.widthSegments : 0;
    this.u.vertical.value = scale;
    this.u.sea.value = level;
    this.u.showFloor.value = floor;
    this.u.distanceKm.value = r;
    this.u.pixelKm.value = r / this.focal;
    const extent = Math.min(1.86, 2 * Math.sqrt(r / R) + 0.075);
    this.u.radialLog.value = Math.log1p((extent * R) / r);
    this.renderer.render(this.scene, camera);
    const center = R + up;
    const halo = (this.focal * R) / Math.sqrt(Math.max(1, (center + r) ** 2 - R ** 2));
    this.renderer.domElement.parentElement.style.background =
      r > this.overview * 0.65 && !tilt
        ? 'radial-gradient(circle ' +
          halo +
          'px at ' +
          this.cx +
          'px 50%, #208fe822 92%, #449bed47 99%, #2a8ce42a 102%, #2175ce10 110%, transparent 126%)'
        : 'none';
    return { point, scale, kmPerPixel: r / this.focal, r, tilt: t / RAD };
  }
  sampleAt(position, level, floor, scale) {
    const dir = position.clone();
    dir.z += R;
    const height = dir.length() - R;
    dir.normalize().applyMatrix3(this.basis);
    const lon = Math.atan2(dir.y, dir.x) / RAD,
      lat = Math.asin(dir.z) / RAD;
    const point = this.terrain.at(lon, lat);
    const ground = surface(point, level, floor);
    return { lon, lat, ...point, ...ground, clearance: height - ground.altitude * 0.001 * scale };
  }
  locate(x, y) {
    const { sea, showFloor, vertical } = this.u;
    const caster = new T.Raycaster();
    caster.setFromCamera(new T.Vector2((2 * x) / this.w - 1, 1 - (2 * y) / this.h), this.camera);
    const { ray } = caster;
    const center = new T.Vector3(0, 0, -R);
    // Bracket the first terrain crossing, even with the camera below modern sea level.
    const closest = center.sub(ray.origin).dot(ray.direction);
    if (closest <= 0) return;
    const d2 = Math.max(0, center.lengthSq() - closest ** 2);
    const root = (r) => closest - Math.sqrt(Math.max(0, r * r - d2));
    const top = R + 9.1 * vertical.value;
    if (d2 > top * top) return;
    let lo = Math.max(0, root(top));
    const end = root(R - 11.2 * vertical.value),
      p = new T.Vector3();
    const at = (t) => this.sampleAt(ray.at(t, p), sea.value, showFloor.value, vertical.value);
    // Exaggeration stretches the shell. Keep samples near the camera so a
    // close ridge isn't skipped by a multi-kilometer step when picking.
    const focus = this.u.distanceKm.value;
    const split = lo < focus && focus < end;
    for (let i = 0; i < 2 * sightlineSteps; i++) {
      const toFocus = split && i < sightlineSteps;
      const stop = toFocus ? focus : end;
      const remaining = (toFocus ? sightlineSteps : 2 * sightlineSteps) - i;
      let hi = lo + (stop - lo) / remaining;
      if (at(hi).clearance <= 1e-7) {
        for (let k = 0; k < 16; k++) {
          const m = (lo + hi) * 0.5;
          if (at(m).clearance > 0) lo = m;
          else hi = m;
        }
        return at(hi);
      }
      lo = hi;
    }
  }
}
