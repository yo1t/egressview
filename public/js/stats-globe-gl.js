// The statistics globe, drawn on the graphics card.
//
// The SVG globe rebuilt the outline of every country and every route for each
// frame. With 200 destinations that kept a browser at about 90% of a CPU core
// for as long as the tab was open. Here the map is drawn once, onto the six
// faces of a cube, and the routes are uploaded once; a frame sends only the
// rotation.
//
// No state of the page lives here: stats-map.js owns the rotation, the points
// and the clock, and falls back to its SVG globe where this returns null.

const RAD = Math.PI / 180;
const ROUTE_STEP = 4 * RAD;
const LINE_FLOATS = 14;
const DOT_FLOATS = 8;

const COMMON = 'precision highp float;uniform mat3 turn;uniform vec2 size;uniform float R;uniform float px;';

const GLOBE_VS = 'attribute vec2 a;varying vec2 v;void main(){v=a;gl_Position=vec4(a,0.,1.);}';
const GLOBE_FS = `${COMMON}
varying vec2 v;uniform samplerCube map;
void main(){
  vec2 q=v*size*.5/R;float d=length(q);float edge=.75*px/R;vec4 c=vec4(0.);
  float air=d*R/(R+6.*px);
  float halo=.4*smoothstep(.84,.98,air)*(1.-smoothstep(.98,1.,air));
  c=vec4(vec3(.22,.741,.973)*halo,halo);
  if(d<1.+edge){
    vec3 p=vec3(q,sqrt(max(0.,1.-d*d)));
    float k=length(q-vec2(-.16,.24))/1.4;
    vec3 sea=k<.6?mix(vec3(.055,.145,.282),vec3(.035,.082,.188),k/.6)
                 :mix(vec3(.035,.082,.188),vec3(.016,.027,.059),min(1.,(k-.6)/.4));
    vec4 land=textureCube(map,p*turn);
    vec3 s=land.rgb+sea*(1.-land.a);
    c=mix(c,vec4(s,1.),1.-smoothstep(1.-edge,1.+edge,d));
  }
  float off=abs(d-1.)*R/px;
  float rim=.5*(1.-smoothstep(.2,1.1,off))+.22*(1.-smoothstep(0.,3.,off));
  c=c*(1.-rim)+vec4(vec3(.22,.741,.973)*rim,rim);
  gl_FragColor=c;
}`;

// A route is a ribbon on the surface, facing the reader. Only its near part is
// drawn, and all of it is faint while its destination is on the far side.
const LINE_VS = `${COMMON}
attribute vec3 a;attribute vec3 b;attribute vec3 to;attribute float side;attribute vec4 tint;
varying float w;varying float z;varying float half_;varying float alpha;varying vec3 rgb;
void main(){
  vec3 p=turn*a;vec3 n=turn*b;vec2 along=n.xy-p.xy;
  along=length(along)<1e-6?vec2(1.,0.):normalize(along);
  half_=(tint.a>.5?.75:.5)*px;w=side*(half_+2.*px);z=p.z;rgb=tint.rgb;
  alpha=(turn*to).z>.02?(tint.a>.5?.95:.6):.13;
  gl_Position=vec4((p.xy*R+vec2(-along.y,along.x)*w)*2./size,0.,1.);
}`;
const LINE_FS = `precision highp float;
varying float w;varying float z;varying float half_;varying float alpha;varying vec3 rgb;uniform float px;
void main(){
  if(z<0.)discard;
  float d=abs(w);
  float a=alpha*((1.-smoothstep(half_-.4*px,half_+.4*px,d))+.25*(1.-smoothstep(0.,half_+2.*px,d)));
  a=min(a,1.);gl_FragColor=vec4(rgb*a,a);
}`;

const DOT_VS = `${COMMON}
attribute vec3 a;attribute float r;attribute vec4 tint;uniform float ring;
varying vec3 rgb;varying float z;varying float half_;varying float glow;
void main(){
  vec3 p=turn*a;z=p.z;rgb=tint.rgb;glow=tint.a>.5?1.:0.;
  half_=(ring>=0.?22.:r+(glow>0.?6.:1.))*px;
  gl_PointSize=half_*2.;gl_Position=vec4(p.xy*R*2./size,0.,1.);
  if(ring>=0.&&(glow<.5||z<.02))gl_Position=vec4(2.,2.,2.,1.);
}`;
const DOT_FS = `precision highp float;
varying vec3 rgb;varying float z;varying float half_;varying float glow;uniform float px;uniform float ring;
void main(){
  float d=length(gl_PointCoord-.5)*2.*half_;float a;
  if(ring>=0.){
    float at=mix(5.,20.,ring)*px;
    a=.9*(1.-ring)*(1.-smoothstep(.4*px,1.4*px,abs(d-at)));
  }else{
    float r=half_-(glow>0.?6.:1.)*px;
    a=1.-smoothstep(r-.5*px,r+.5*px,d);
    if(glow>0.)a=max(a,.6*(1.-smoothstep(r,half_,d)));
    a*=z>.02?.95:.2;
  }
  gl_FragColor=vec4(rgb*a,a);
}`;

// Position on a sphere: x east, y north, z towards longitude 0.
export function unitVector(lon, lat) {
  const a = lon * RAD, b = lat * RAD;
  return [Math.cos(b) * Math.sin(a), Math.sin(b), Math.cos(b) * Math.cos(a)];
}

// The turn d3.geoOrthographic().rotate([lambda, phi]) makes, column by column:
// x to the right, y up, z towards the reader.
export function turnMatrix([lambda, phi]) {
  const cl = Math.cos(lambda * RAD), sl = Math.sin(lambda * RAD);
  const cp = Math.cos(phi * RAD), sp = Math.sin(phi * RAD);
  return [cl, -sp * sl, -cp * sl, 0, cp, -sp, sl, sp * cl, cp * cl];
}

// The points of the great circle between two places, both ends included.
export function greatCircle(from, to) {
  const a = unitVector(...from), b = unitVector(...to);
  const angle = Math.acos(Math.max(-1, Math.min(1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2])));
  const steps = Math.max(1, Math.ceil(angle / ROUTE_STEP));
  const sin = Math.sin(angle);
  if (sin < 1e-6) return [a, b];
  return Array.from({ length: steps + 1 }, (_, i) => {
    const f = i / steps;
    const ka = Math.sin((1 - f) * angle) / sin, kb = Math.sin(f * angle) / sin;
    return [a[0] * ka + b[0] * kb, a[1] * ka + b[1] * kb, a[2] * ka + b[2] * kb];
  });
}

// Two triangles per step. `b` is a point further along the route, which gives
// the ribbon its direction on screen.
export function routeVertices(routes) {
  const out = [];
  for (const { from, to, rgb, threat } of routes) {
    const points = greatCircle(from, to);
    const end = points[points.length - 1];
    const tint = [...rgb, threat ? 1 : 0];
    const ahead = points.map((p, i) => {
      const n = points[i + 1];
      if (n) return n;
      const before = points[i - 1];
      return [2 * p[0] - before[0], 2 * p[1] - before[1], 2 * p[2] - before[2]];
    });
    for (let i = 0; i + 1 < points.length; i++) {
      for (const [k, side] of [[i, -1], [i, 1], [i + 1, -1], [i + 1, -1], [i, 1], [i + 1, 1]]) {
        out.push(...points[k], ...ahead[k], ...end, side, ...tint);
      }
    }
  }
  return new Float32Array(out);
}

export function dotVertices(dots) {
  return new Float32Array(dots.flatMap(d =>
    [...unitVector(...d.at), d.r, ...d.rgb, d.threat ? 1 : 0]));
}

function program(gl, vs, fs) {
  const p = gl.createProgram();
  for (const [type, source] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]]) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(p, shader);
  }
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
    throw new Error(`globe shader: ${gl.getProgramInfoLog(p) || 'link failed'}`);
  }
  return p;
}

// The centre of each cube face, in the order WebGL numbers them. Seen from
// outside, a gnomonic map of a face has the layout a cube texture expects.
const FACES = [[90, 0], [-90, 0], [0, 90], [0, -90], [0, 0], [180, 0]];

function drawFaces(gl, texture, side, linePx, world) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = side;
  const ctx = canvas.getContext('2d');
  ctx.lineJoin = 'round';
  const graticule = d3.geoGraticule()();
  gl.bindTexture(gl.TEXTURE_CUBE_MAP, texture);
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
  FACES.forEach(([lon, lat], i) => {
    const path = d3.geoPath(d3.geoGnomonic().scale(side / 2).translate([side / 2, side / 2])
      .rotate([-lon, -lat]).clipAngle(60).precision(0.3), ctx);
    const stroke = (style, width) => { ctx.strokeStyle = style; ctx.lineWidth = width * linePx; ctx.stroke(); };
    ctx.clearRect(0, 0, side, side);
    ctx.beginPath(); path(graticule);
    stroke('rgba(45,212,191,0.13)', 0.35);
    ctx.beginPath(); world.features.forEach(f => path(f));
    ctx.fillStyle = 'rgba(12,32,54,0.5)'; ctx.fill();
    stroke('rgba(56,189,248,0.1)', 3.2);
    stroke('rgba(56,189,248,0.2)', 1.6);
    stroke('rgba(56,189,248,0.85)', 0.6);
    gl.texImage2D(gl.TEXTURE_CUBE_MAP_POSITIVE_X + i, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, canvas);
  });
  gl.generateMipmap(gl.TEXTURE_CUBE_MAP);
  gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  canvas.width = canvas.height = 0;
}

// A face covers a quarter turn, so it needs about as many pixels as the globe
// is wide. A power of two, which WebGL 1 asks for.
export function faceSide(globePixels) {
  return globePixels > 450 ? 1024 : globePixels > 220 ? 512 : 256;
}

/**
 * A globe on `canvas`, or null where the browser has no graphics card to draw
 * it with: a software WebGL would cost more than the SVG globe it replaces.
 */
export function createGlobe(canvas, world) {
  const gl = canvas.getContext('webgl', {
    alpha: true, antialias: true, premultipliedAlpha: true,
    powerPreference: 'low-power', failIfMajorPerformanceCaveat: true,
  });
  if (!gl || gl.isContextLost()) return null;

  const layer = (vs, fs, floats, attributes) => {
    const p = program(gl, vs, fs);
    let offset = 0;
    return {
      p, buffer: gl.createBuffer(), count: 0, floats,
      at: attributes.map(([name, n]) => {
        const a = { i: gl.getAttribLocation(p, name), n, offset: offset * 4 };
        offset += n;
        return a;
      }),
      u: Object.fromEntries(['turn', 'size', 'R', 'px', 'ring'].map(n => [n, gl.getUniformLocation(p, n)])),
    };
  };
  const globe = layer(GLOBE_VS, GLOBE_FS, 2, [['a', 2]]);
  const lines = layer(LINE_VS, LINE_FS, LINE_FLOATS, [['a', 3], ['b', 3], ['to', 3], ['side', 1], ['tint', 4]]);
  const dots = layer(DOT_VS, DOT_FS, DOT_FLOATS, [['a', 3], ['r', 1], ['tint', 4]]);
  const texture = gl.createTexture();
  let side = 0, radius = 0, px = 1, threats = false;

  const load = (l, data) => {
    gl.bindBuffer(gl.ARRAY_BUFFER, l.buffer);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
    l.count = data.length / l.floats;
  };
  load(globe, new Float32Array([-1, -1, 3, -1, -1, 3]));
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

  const run = (l, mode, turn, ring = -1) => {
    if (!l.count) return;
    gl.useProgram(l.p);
    gl.bindBuffer(gl.ARRAY_BUFFER, l.buffer);
    for (let i = 0; i < 5; i++) gl.disableVertexAttribArray(i);
    for (const a of l.at) {
      gl.enableVertexAttribArray(a.i);
      gl.vertexAttribPointer(a.i, a.n, gl.FLOAT, false, l.floats * 4, a.offset);
    }
    gl.uniformMatrix3fv(l.u.turn, false, turn);
    gl.uniform2f(l.u.size, canvas.width, canvas.height);
    gl.uniform1f(l.u.R, radius);
    gl.uniform1f(l.u.px, px);
    if (l.u.ring) gl.uniform1f(l.u.ring, ring);
    gl.drawArrays(mode, 0, l.count);
  };

  return {
    // `r` is the globe's radius in CSS pixels.
    resize(width, height, r, ratio) {
      px = ratio;
      radius = r * px;
      canvas.width = Math.round(width * px);
      canvas.height = Math.round(height * px);
      const next = faceSide(radius * 2);
      if (next === side) return;
      side = next;
      drawFaces(gl, texture, side, side / 2 / r, world);
    },
    setData(routes, places) {
      load(lines, routeVertices(routes));
      load(dots, dotVertices(places));
      threats = places.some(p => p.threat);
    },
    // Rings keep moving while the globe is paused.
    get moving() { return threats; },
    draw(rotation, now) {
      if (gl.isContextLost()) return;
      const turn = new Float32Array(turnMatrix(rotation));
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      run(globe, gl.TRIANGLES, turn);
      run(lines, gl.TRIANGLES, turn);
      run(dots, gl.POINTS, turn);
      if (threats) run(dots, gl.POINTS, turn, (now % 1400) / 1400);
    },
  };
}
