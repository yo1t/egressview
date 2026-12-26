// Globe and flat-map rendering for the statistics view (P2-28 stage 3,
// extracted from stats.js). Owns every piece of map state: projections,
// rotation, spin, particles, zoom/pan, resize bookkeeping, and the render
// signature that suppresses redundant redraws.
import { statsMode } from './view-tabs.js?v=__ASSET_VERSION__';
import { sampleRoute, routePoint } from './stats-helpers.js?v=__ASSET_VERSION__';
import { createGlobe } from './stats-globe-gl.js?v=__ASSET_VERSION__';
import { worldGeo, getHomeCoord, getMapRotation, buildMapPoints, ensureWorldGeo } from './map-common.js?v=__ASSET_VERSION__';

// ── Stats page: Globe + Flat map ─────────────────────────────────────────────
var stGlobeSvg = null, stGlobeProj = null;
var stFlatSvg = null, stFlatTopSvg = null, stFlatProj = null, stFlatPath = null;
var stGlobeRotate = null; // initialised lazily from home country
var stColorScale = null;
var stSpin = true, stSpinTimer = null, stSpinResume = null;
var stFlatParticles = [], stFlatAnimId = null;
var stFlatInitScale = null, stFlatInitTranslate = null;
var stFlatZoom = 1, stFlatPanX = 0, stFlatPanY = 0;
var stSelIp = null; // active device filter (null = all)
var stMapPointOverride = null;
var stMapRenderSignature = null;
var stMapResizeTimer = null;
var stMapSize = { globeW: 0, globeH: 0, flatW: 0, flatH: 0 };
// Degrees a second, so that a 120 Hz screen does not turn it twice as fast.
const ST_SPEEDS = [2.4, 4.8, 9.6, 19.2, 38.4];
var stSpeedIdx = 2;
var stDragging = false;
var stGlobe = null; // drawn on the graphics card; null means the SVG globe
var stGlobeLost = false;
var stMapsOnScreen = true, stMapsObserver = null;
var stFlatRings = [];
// About 30 frames a second on 60 and 120 Hz screens alike: the wait is a
// little under two frames of 60, so that a frame arriving early still counts.
const ST_FRAME_MS = 30;
// The SVG globe rebuilds every country for each frame, so it gets fewer.
const ST_SVG_FRAME_MS = 64;

function stColor(d) {
  return d.threat ? '#ff2d55' : (stColorScale ? stColorScale(d.totalSessions) : '#9333ea');
}

function stGlobeDrag() {
  return d3.drag()
    .on('start', () => { stDragging = true; if (stSpinResume) clearTimeout(stSpinResume); })
    .on('drag', ev => {
      stGlobeRotate[0] += ev.dx * 0.4;
      stGlobeRotate[1] = Math.max(-90, Math.min(90, stGlobeRotate[1] - ev.dy * 0.4));
      stGlobeProj.rotate(stGlobeRotate);
      stDrawGlobe();
    })
    .on('end', () => { stSpinResume = setTimeout(() => { stDragging = false; }, 2500); });
}

// The graphics card's globe, if this browser can have one. Browsers take the
// context away when they need it, on a phone in the background for example:
// the SVG globe stands in until it is given back.
function stSetUpGlobe() {
  const canvas = document.getElementById('st-globe-canvas');
  if (!canvas || stGlobe || stGlobeLost) return;
  try {
    stGlobe = createGlobe(canvas, worldGeo);
  } catch (error) {
    console.warn('[stats] globe falls back to SVG:', error);
    stGlobe = null;
  }
  if (!stGlobe) { stGlobeLost = true; return; }
  if (canvas.dataset.watched) return;
  canvas.dataset.watched = '1';
  canvas.addEventListener('webglcontextlost', event => {
    event.preventDefault();
    stGlobe = null;
    stGlobeLost = true;
    if (stGlobeSvg && stRenderGlobeBase()) stRenderGlobeData();
  });
  canvas.addEventListener('webglcontextrestored', () => {
    stGlobeLost = false;
    if (stGlobeSvg && stRenderGlobeBase()) stRenderGlobeData();
  });
}

function stRenderGlobeBase() {
  const cell = document.getElementById('st-globe');
  if (!cell) return false;
  const w = cell.clientWidth, h = cell.clientHeight;
  if (!w || !h) return false;
  if (!stGlobeRotate) {
    const home = getHomeCoord();
    stGlobeRotate = [-home.lon, -home.lat * 0.4];
  }
  stGlobeProj = d3.geoOrthographic()
    .fitSize([Math.min(w, h) - 16, Math.min(w, h) - 16], { type: 'Sphere' })
    .translate([w / 2, h / 2]).rotate(stGlobeRotate);
  stSetUpGlobe();
  cell.classList.toggle('is-gl', !!stGlobe);
  stGlobeSvg = d3.select('#st-globe-svg').attr('viewBox', `0 0 ${w} ${h}`);
  stGlobeSvg.selectAll('*').remove();
  if (stGlobe) {
    stGlobe.resize(w, h, stGlobeProj.scale(), Math.min(2, window.devicePixelRatio || 1));
    d3.select('#st-globe-canvas').call(stGlobeDrag());
    return true;
  }
  stGlobeSvg.append('defs').html(`
    <radialGradient id="sg-ocean" cx="42%" cy="38%" r="70%">
      <stop offset="0" stop-color="#0e2548"/><stop offset="60%" stop-color="#091530"/><stop offset="100%" stop-color="#04070f"/>
    </radialGradient>
    <radialGradient id="sg-atmo" cx="50%" cy="50%" r="50%">
      <stop offset="84%" stop-color="#38bdf8" stop-opacity="0"/><stop offset="98%" stop-color="#38bdf8" stop-opacity="0.4"/><stop offset="100%" stop-color="#38bdf8" stop-opacity="0"/>
    </radialGradient>
    <filter id="sg-glow" x="-40%" y="-40%" width="180%" height="180%"><feGaussianBlur stdDeviation="1.1" result="b"/><feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge></filter>
    <filter id="sg-glowS" x="-90%" y="-90%" width="280%" height="280%"><feGaussianBlur stdDeviation="3.2" result="b"/><feMerge><feMergeNode in="b"/><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge></filter>`);
  const R = stGlobeProj.scale();
  stGlobeSvg.append('circle').attr('cx', w/2).attr('cy', h/2).attr('r', R+6).attr('fill', 'url(#sg-atmo)');
  stGlobeSvg.append('path').attr('class', 'sg-ocean').datum({type:'Sphere'}).attr('fill', 'url(#sg-ocean)');
  stGlobeSvg.append('path').attr('class', 'sg-grat').datum(d3.geoGraticule()()).attr('fill','none').attr('stroke','#2dd4bf').attr('stroke-width',0.25).attr('stroke-opacity',0.13);
  stGlobeSvg.append('g').attr('class','sg-countries').attr('filter','url(#sg-glow)')
    .selectAll('path').data(worldGeo.features).join('path')
    .attr('fill','#0c2036').attr('fill-opacity',0.5).attr('stroke','#38bdf8').attr('stroke-width',0.5).attr('stroke-opacity',0.8);
  stGlobeSvg.append('path').attr('class','sg-rim').datum({type:'Sphere'}).attr('fill','none').attr('stroke','#38bdf8').attr('stroke-width',0.9).attr('stroke-opacity',0.5).attr('filter','url(#sg-glow)');
  stGlobeSvg.append('g').attr('class','sg-back').attr('filter','url(#sg-glow)');
  stGlobeSvg.append('g').attr('class','sg-arcs').attr('filter','url(#sg-glow)');
  stGlobeSvg.append('g').attr('class','sg-front').attr('filter','url(#sg-glow)');
  stGlobeSvg.append('g').attr('class','sg-pulses');
  stGlobeSvg.call(stGlobeDrag());
  return true;
}

// Threats last, so that they are drawn over their neighbours.
function stMapPoints() {
  return (stMapPointOverride || buildMapPoints())
    .filter(p => !stSelIp || p.srcs.has(stSelIp))
    .sort((a, b) => Number(!!a.threat) - Number(!!b.threat));
}

function stGlobeColors(pts) {
  const maxS = Math.max(2, ...pts.map(d => d.totalSessions));
  stColorScale = d3.scaleSequentialLog().domain([1, maxS]).interpolator(d3.interpolate('#6d28d9', '#f97316'));
  return d => 2 + Math.sqrt(d.totalSessions / maxS) * 5;
}

function stRenderGlobeData() {
  if (!stGlobeSvg || !stGlobeProj) return;
  if (stGlobe) {
    const home = getHomeCoord(), from = [home.lon, home.lat];
    const pts = stMapPoints(), rScale = stGlobeColors(pts);
    const places = pts.map(d => {
      const c = d3.rgb(stColor(d));
      return { at: [d.lon, d.lat], r: rScale(d), rgb: [c.r / 255, c.g / 255, c.b / 255], threat: !!d.threat };
    });
    stGlobe.setData(
      places.map(p => ({ from, to: p.at, rgb: p.rgb, threat: p.threat })),
      [...places, { at: from, r: 4, rgb: [1, 0.914, 0.651], threat: false }],
    );
  }
  stDrawGlobe();
}

function stDrawGlobe() {
  if (stGlobe) stGlobe.draw(stGlobeRotate, performance.now());
  else stDrawSvgGlobe();
}

function stDrawSvgGlobe() {
  if (!stGlobeSvg || !stGlobeProj) return;
  const p = d3.geoPath(stGlobeProj);
  stGlobeSvg.selectAll('.sg-ocean,.sg-grat,.sg-rim').attr('d', p);
  stGlobeSvg.select('.sg-countries').selectAll('path').attr('d', p);
  const home = getHomeCoord();
  const HLL = [home.lon, home.lat];
  const rot = stGlobeProj.rotate();
  const center = [-rot[0], -rot[1]];
  const near = ll => d3.geoDistance(ll, center) < Math.PI / 2 - 0.02;
  const pts = stMapPoints();
  const rScale = stGlobeColors(pts);
  const items = pts.map(d => ({ d, n: near([d.lon, d.lat]), xy: stGlobeProj([d.lon, d.lat]) }));
  const hN = near(HLL), hxy = stGlobeProj(HLL);
  stGlobeSvg.select('.sg-arcs').selectAll('path').data(items).join('path')
    .attr('d', o => p({type:'LineString', coordinates:[HLL,[o.d.lon,o.d.lat]]}))
    .attr('fill','none').attr('stroke', o => stColor(o.d))
    .attr('stroke-width', o => o.d.threat ? 1.5 : 1).attr('stroke-linecap','round')
    .attr('stroke-opacity', o => o.n ? (o.d.threat ? 0.95 : 0.6) : 0.13);
  stGlobeSvg.select('.sg-back').selectAll('circle').data(items.filter(o => !o.n)).join('circle')
    .attr('cx', o => o.xy[0]).attr('cy', o => o.xy[1]).attr('r', o => rScale(o.d))
    .attr('fill', o => stColor(o.d)).attr('fill-opacity', 0.2);
  stGlobeSvg.select('.sg-front').selectAll('circle').data(items.filter(o => o.n)).join('circle')
    .attr('cx', o => o.xy[0]).attr('cy', o => o.xy[1]).attr('r', o => rScale(o.d))
    .attr('fill', o => stColor(o.d)).attr('fill-opacity', 0.95)
    .attr('filter', o => o.d.threat ? 'url(#sg-glowS)' : null);
  const pulses = stGlobeSvg.select('.sg-pulses');
  pulses.selectAll('*').remove();
  pulses.append('circle').attr('cx', hxy[0]).attr('cy', hxy[1]).attr('r', 4)
    .attr('fill','#ffe9a6').attr('fill-opacity', hN ? 1 : 0.25).attr('filter','url(#sg-glow)');
  items.filter(o => o.d.threat && o.n).forEach(o => {
    const ring = pulses.append('circle').attr('cx',o.xy[0]).attr('cy',o.xy[1]).attr('r',5)
      .attr('fill','none').attr('stroke','#ff2d55').attr('stroke-width',1.8);
    ring.append('animate').attr('attributeName','r').attr('values','5;20').attr('dur','1.4s').attr('repeatCount','indefinite');
    ring.append('animate').attr('attributeName','stroke-opacity').attr('values','0.9;0').attr('dur','1.4s').attr('repeatCount','indefinite');
  });
}

export function stStopFlatAnim() {
  if (stFlatAnimId) { cancelAnimationFrame(stFlatAnimId); stFlatAnimId = null; }
  stFlatParticles = [];
  stFlatRings = [];
}

// The dots move on a canvas of their own, between the still map with its routes
// and the still destinations above. Moving them inside the SVG made the
// browser draw the whole map again, glow and all, for every frame.
function stStartFlatAnim() {
  if (stFlatAnimId) return;
  const canvas = document.getElementById('st-flat-canvas');
  const cell = document.getElementById('st-flat');
  if (!canvas || !cell) return;
  const ratio = Math.min(2, window.devicePixelRatio || 1);
  const w = cell.clientWidth, h = cell.clientHeight;
  canvas.width = Math.round(w * ratio);
  canvas.height = Math.round(h * ratio);
  const ctx = canvas.getContext('2d');
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  let last = null;
  const tick = now => {
    stFlatAnimId = requestAnimationFrame(tick);
    if (!stMapsOnScreen || (last != null && now - last < ST_FRAME_MS)) return;
    // Speeds are for a sixtieth of a second. A tab that was away does not jump.
    const frames = last == null ? 1 : Math.min(now - last, 100) * 60 / 1000;
    last = now;
    ctx.clearRect(0, 0, w, h);
    for (const p of stFlatParticles) {
      p.phase = (p.phase + p.speed * frames) % 1.0;
      const [x, y] = routePoint(p.route, p.phase);
      ctx.globalAlpha = p.phase > 0.85 ? (1 - p.phase) / 0.15 : 1;
      ctx.fillStyle = p.colors[Math.min(p.colors.length - 1, Math.floor(p.phase * 2.8 * p.colors.length))];
      ctx.beginPath();
      ctx.arc(x, y, 2.5, 0, 2 * Math.PI);
      ctx.fill();
    }
    const ring = (now % 1400) / 1400;
    ctx.strokeStyle = '#ff2d55';
    ctx.lineWidth = 1.8;
    ctx.globalAlpha = 0.9 * (1 - ring);
    for (const r of stFlatRings) {
      ctx.beginPath();
      ctx.arc(r.x, r.y, r.r + ring * 17, 0, 2 * Math.PI);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
  };
  stFlatAnimId = requestAnimationFrame(tick);
}

function stRenderFlatBase() {
  const cell = document.getElementById('st-flat');
  if (!cell) return false;
  const w = cell.clientWidth, h = cell.clientHeight;
  if (!w || !h) return false;
  stStopFlatAnim();
  stFlatSvg = d3.select('#st-flat-svg').attr('viewBox', `0 0 ${w} ${h}`);
  stFlatSvg.selectAll('*').remove();
  stFlatSvg.append('defs').html(`
    <radialGradient id="sf-ocean" cx="48%" cy="42%" r="80%"><stop offset="0" stop-color="#10254a"/><stop offset="55%" stop-color="#0a1730"/><stop offset="100%" stop-color="#050a14"/></radialGradient>
    <filter id="sf-glow" x="-30%" y="-30%" width="160%" height="160%"><feGaussianBlur stdDeviation="1.1" result="b"/><feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge></filter>`);
  stFlatSvg.append('defs').attr('id', 'sf-arc-grads');
  stFlatProj = d3.geoNaturalEarth1().rotate(getMapRotation()).fitSize([w, h], worldGeo);
  stFlatInitScale = stFlatProj.scale();
  stFlatInitTranslate = stFlatProj.translate().slice();
  stFlatZoom = 1; stFlatPanX = 0; stFlatPanY = 0;
  stFlatPath = d3.geoPath(stFlatProj);
  stFlatSvg.append('path').attr('class','sf-sphere').datum({type:'Sphere'}).attr('fill','url(#sf-ocean)').attr('d', stFlatPath);
  stFlatSvg.append('path').attr('class','sf-grat').datum(d3.geoGraticule()()).attr('fill','none').attr('stroke','#2dd4bf').attr('stroke-width',0.3).attr('stroke-opacity',0.2).attr('d', stFlatPath);
  stFlatSvg.append('g').attr('class','sf-world').attr('filter','url(#sf-glow)').selectAll('path').data(worldGeo.features).join('path')
    .attr('fill','#0c2036').attr('stroke','#38bdf8').attr('stroke-width',0.5).attr('stroke-opacity',0.85).attr('d', stFlatPath);
  stFlatSvg.append('g').attr('class','sf-arcs').attr('filter','url(#sf-glow)');
  stFlatTopSvg = d3.select('#st-flat-top').attr('viewBox', `0 0 ${w} ${h}`);
  stFlatTopSvg.selectAll('*').remove();
  stFlatTopSvg.append('g').attr('class','sf-dots').attr('filter','url(#sf-glow)');
  stFlatTopSvg.append('g').attr('class','sf-home');
  return true;
}

function stRenderFlatData() {
  if (!stFlatSvg || !stFlatProj) return;
  stStopFlatAnim();
  const home = getHomeCoord();
  const hxy = stFlatProj([home.lon, home.lat]);
  const pts = stMapPoints();
  const maxS = Math.max(2, ...pts.map(d => d.totalSessions));
  const rScale = d => 4 + Math.sqrt(d.totalSessions / maxS) * 10;
  const ballisticD = (a, b) => {
    const mx=(a[0]+b[0])/2, my=(a[1]+b[1])/2;
    const lf = Math.min(Math.hypot(b[0]-a[0], b[1]-a[1]) * 0.38, 160);
    return `M${a[0]},${a[1]} Q${mx},${my-lf} ${b[0]},${b[1]}`;
  };
  const items = pts.map(d => ({ d, xy: stFlatProj([d.lon, d.lat]) || [-200,-200] }));

  // Per-arc linearGradient: bright cyan at home → org colour at destination
  const gradsDefs = stFlatSvg.select('#sf-arc-grads');
  gradsDefs.selectAll('*').remove();
  const arcGradId = d => 'sfg-' + (d.key||d.org||d.dst||'x').replace(/[^a-zA-Z0-9_-]/g,'_');
  items.forEach(o => {
    const endCol = stColor(o.d);
    const g = gradsDefs.append('linearGradient')
      .attr('id', arcGradId(o.d)).attr('gradientUnits','userSpaceOnUse')
      .attr('x1',hxy[0]).attr('y1',hxy[1]).attr('x2',o.xy[0]).attr('y2',o.xy[1]);
    g.append('stop').attr('offset','0').attr('stop-color','#bff7ff').attr('stop-opacity',0.95);
    g.append('stop').attr('offset','1').attr('stop-color',endCol).attr('stop-opacity',0.9);
  });

  // Gradient arcs
  stFlatSvg.select('.sf-arcs').selectAll('path').data(items, o => o.d.key).join('path')
    .attr('d', o => ballisticD(hxy, o.xy))
    .attr('fill','none')
    .attr('stroke', o => `url(#${arcGradId(o.d)})`)
    .attr('stroke-linecap','round')
    .attr('stroke-width', o => o.d.threat ? 2 : 1.2)
    .attr('stroke-opacity', o => o.d.threat ? 0.95 : (0.35 + 0.65 * (o.d.freshness ?? 1)));

  // Destination dots
  stFlatTopSvg.select('.sf-dots').selectAll('circle').data(items, o => o.d.key).join('circle')
    .attr('cx', o => o.xy[0]).attr('cy', o => o.xy[1]).attr('r', o => rScale(o.d))
    .attr('fill', o => stColor(o.d)).attr('fill-opacity', 0.9)
    .attr('filter', o => o.d.threat ? 'url(#sf-glow)' : null);

  const homeMark = stFlatTopSvg.select('.sf-home');
  homeMark.selectAll('*').remove();
  homeMark.append('circle').attr('cx',hxy[0]).attr('cy',hxy[1]).attr('r',4).attr('fill','#ffe9a6').attr('filter','url(#sf-glow)');
  stFlatRings = items.filter(o => o.d.threat).map(o => ({ x: o.xy[0], y: o.xy[1], r: rScale(o.d) }));

  // Particles along arcs
  stFlatSvg.select('.sf-arcs').selectAll('path').each(function(o) {
    const route = sampleRoute(this);
    if (!route) return;
    const pct = o.d.totalSessions / maxS;
    const speed = (0.0025 + pct * 0.0095) * (0.3 + 0.7 * (o.d.freshness ?? 1));
    const nParts = pct > 0.5 ? 4 : pct > 0.2 ? 3 : pct > 0.05 ? 2 : 1;
    const mix = d3.interpolate('#fffde7', stColor(o.d));
    const colors = Array.from({ length: 16 }, (_, i) => mix(i / 15));
    for (let i = 0; i < nParts; i++) {
      stFlatParticles.push({ route, colors, phase: i / nParts, speed });
    }
  });
  stStartFlatAnim();
}

function stUpdateFlatProj() {
  if (!stFlatSvg || !stFlatProj || stFlatInitScale == null) return;
  stFlatProj.scale(stFlatInitScale * stFlatZoom)
    .translate([stFlatInitTranslate[0] + stFlatPanX, stFlatInitTranslate[1] + stFlatPanY]);
  stFlatPath = d3.geoPath(stFlatProj);
  stFlatSvg.select('.sf-sphere').attr('d', stFlatPath);
  stFlatSvg.select('.sf-grat').attr('d', stFlatPath);
  stFlatSvg.select('.sf-world').selectAll('path').attr('d', stFlatPath);
  stRenderFlatData();
}

const SFM_PAN = 40, SFM_ZOOM_FACTOR = 1.3, SFM_MAX_ZOOM = 8, SFM_MIN_ZOOM = 0.4;

function mapControlButton(id, title, label, className = 'fmc-btn') {
  const button = document.createElement('button');
  button.id = id;
  button.className = className;
  button.title = title;
  button.textContent = label;
  return button;
}

function stInitFlatControls() {
  const cell = document.getElementById('st-flat');
  if (!cell || document.getElementById('st-flat-controls')) return;
  const ctrl = document.createElement('div');
  ctrl.id = 'st-flat-controls';
  ctrl.className = 'flatmap-controls';
  const zoomRow = document.createElement('div');
  zoomRow.className = 'fmc-zoom-row';
  zoomRow.append(
    mapControlButton('sfm-zoom-in', '拡大', '＋'),
    mapControlButton('sfm-zoom-out', '縮小', '－'),
  );
  const dpad = document.createElement('div');
  dpad.className = 'fmc-dpad';
  const spacer = () => document.createElement('span');
  dpad.append(
    spacer(), mapControlButton('sfm-up', '上へ移動', '↑'), spacer(),
    mapControlButton('sfm-left', '左へ移動', '←'),
    mapControlButton('sfm-reset', 'リセット', '⊙', 'fmc-btn fmc-btn-reset'),
    mapControlButton('sfm-right', '右へ移動', '→'),
    spacer(), mapControlButton('sfm-down', '下へ移動', '↓'), spacer(),
  );
  ctrl.append(zoomRow, dpad);
  cell.appendChild(ctrl);
  document.getElementById('sfm-zoom-in').addEventListener('click', () => {
    stFlatZoom = Math.min(SFM_MAX_ZOOM, stFlatZoom * SFM_ZOOM_FACTOR); stUpdateFlatProj();
  });
  document.getElementById('sfm-zoom-out').addEventListener('click', () => {
    stFlatZoom = Math.max(SFM_MIN_ZOOM, stFlatZoom / SFM_ZOOM_FACTOR); stUpdateFlatProj();
  });
  document.getElementById('sfm-reset').addEventListener('click', () => {
    stFlatZoom = 1; stFlatPanX = 0; stFlatPanY = 0; stUpdateFlatProj();
  });
  document.getElementById('sfm-up').addEventListener('click',    () => { stFlatPanY += SFM_PAN; stUpdateFlatProj(); });
  document.getElementById('sfm-down').addEventListener('click',  () => { stFlatPanY -= SFM_PAN; stUpdateFlatProj(); });
  document.getElementById('sfm-left').addEventListener('click',  () => { stFlatPanX += SFM_PAN; stUpdateFlatProj(); });
  document.getElementById('sfm-right').addEventListener('click', () => { stFlatPanX -= SFM_PAN; stUpdateFlatProj(); });
}

function stStartSpin() {
  if (stSpinTimer) return;
  let last = null;
  stSpinTimer = d3.timer(() => {
    const now = performance.now();
    if (!statsMode || !stGlobeProj || !stMapsOnScreen) { last = null; return; }
    if (last != null && now - last < (stGlobe ? ST_FRAME_MS : ST_SVG_FRAME_MS)) return;
    // A tab that was away does not jump ahead.
    const seconds = last == null ? 0 : Math.min(now - last, 100) / 1000;
    last = now;
    if (stSpin && !stDragging) {
      stGlobeRotate[0] = (stGlobeRotate[0] + ST_SPEEDS[stSpeedIdx] * seconds) % 360;
      stGlobeProj.rotate(stGlobeRotate);
    } else if (!stGlobe?.moving) {
      return;
    }
    stDrawGlobe();
  });
}

// On a phone the maps scroll out of sight while the charts below are read.
function stWatchMapsOnScreen() {
  const maps = document.querySelector('.stats-maps');
  if (stMapsObserver || !maps || typeof IntersectionObserver === 'undefined') return;
  stMapsObserver = new IntersectionObserver(entries => {
    stMapsOnScreen = entries[entries.length - 1].isIntersecting;
  });
  stMapsObserver.observe(maps);
}

export function stStopSpin() {
  if (stSpinTimer) { stSpinTimer.stop(); stSpinTimer = null; }
}

function stUpdateSpinUI() {
  const btn = document.getElementById('st-spin-toggle');
  if (btn) btn.textContent = stSpin ? '⏸' : '▶';
  const slower = document.getElementById('st-spin-slower');
  const faster = document.getElementById('st-spin-faster');
  if (slower) slower.disabled = stSpeedIdx === 0;
  if (faster) faster.disabled = stSpeedIdx === ST_SPEEDS.length - 1;
}

function stInitControls() {
  const cell = document.getElementById('st-globe');
  if (!cell) return;
  let ctrl = document.getElementById('st-globe-controls');
  if (!ctrl) {
    ctrl = document.createElement('div');
    ctrl.id = 'st-globe-controls';
    ctrl.className = 'globe-controls';
    ctrl.append(
      mapControlButton('st-spin-slower', '遅く', '−', 'globe-ctrl-btn'),
      mapControlButton('st-spin-toggle', '停止 / 再生', '⏸', 'globe-ctrl-btn'),
      mapControlButton('st-spin-faster', '速く', '＋', 'globe-ctrl-btn'),
    );
    cell.appendChild(ctrl);
    document.getElementById('st-spin-toggle').addEventListener('click', () => {
      stSpin = !stSpin;
      if (stSpin && !stSpinTimer) stStartSpin();
      stUpdateSpinUI();
    });
    document.getElementById('st-spin-slower').addEventListener('click', () => {
      if (stSpeedIdx > 0) stSpeedIdx--;
      stUpdateSpinUI();
    });
    document.getElementById('st-spin-faster').addEventListener('click', () => {
      if (stSpeedIdx < ST_SPEEDS.length - 1) stSpeedIdx++;
      stUpdateSpinUI();
    });
  }
  stUpdateSpinUI();
}

export function initStatsMaps(resetRotation) {
  if (resetRotation) stGlobeRotate = null; // force re-center on home country
  ensureWorldGeo(() => {
    if (!stRenderGlobeBase()) { requestAnimationFrame(initStatsMaps); return; }
    stRenderFlatBase();
    stRememberMapSize();
    stRenderGlobeData();
    stRenderFlatData();
    stInitControls();
    stInitFlatControls();
    stWatchMapsOnScreen();
    stStartSpin();
  });
}

function stReadMapSize() {
  const globe = document.getElementById('st-globe');
  const flat = document.getElementById('st-flat');
  return {
    globeW: globe?.clientWidth || 0,
    globeH: globe?.clientHeight || 0,
    flatW: flat?.clientWidth || 0,
    flatH: flat?.clientHeight || 0,
  };
}

function stRememberMapSize() {
  stMapSize = stReadMapSize();
}

function stMapSizeChangedEnough(next) {
  return Math.abs(next.globeW - stMapSize.globeW) > 24 ||
    Math.abs(next.globeH - stMapSize.globeH) > 48 ||
    Math.abs(next.flatW - stMapSize.flatW) > 24 ||
    Math.abs(next.flatH - stMapSize.flatH) > 48;
}

export function scheduleStatsMapResize() {
  if (typeof statsMode === 'undefined' || !statsMode || !stGlobeSvg) return;
  const next = stReadMapSize();
  if (!next.globeW || !next.globeH || !next.flatW || !next.flatH) return;
  if (!stMapSizeChangedEnough(next)) return;
  if (stMapResizeTimer) clearTimeout(stMapResizeTimer);
  stMapResizeTimer = setTimeout(() => {
    stMapResizeTimer = null;
    const latest = stReadMapSize();
    if (!stMapSizeChangedEnough(latest)) return;
    stRenderGlobeBase();
    stRenderFlatBase();
    stRememberMapSize();
    stMapRenderSignature = null;
    stRenderGlobeData();
    stRenderFlatData();
  }, 250);
}

export function updateStatsMaps(selIp, mapPoints) {
  const nextSelIp = mapPoints ? null : (selIp ?? null);
  const renderSignature = mapPoints
    ? `summary|${selIp || ''}|${(mapPoints || []).map(p => [
        p.key || p.org || '',
        Number(p.lat).toFixed(3),
        Number(p.lon).toFixed(3),
        p.threat ? '1' : '0',
      ].join(':')).sort().join('|')}`
    : null;
  stMapPointOverride = mapPoints || null;
  stSelIp = nextSelIp;
  if (!stGlobeSvg) { initStatsMaps(); return; }
  if (renderSignature && stMapRenderSignature === renderSignature) {
    // The picture is already right, but the motion may not be: leaving the
    // stats tab cancels the flat map's animation and throws its particles
    // away, and only a render builds them again. Restarting an empty
    // animation would leave the map still.
    if (!stFlatParticles.length) stRenderFlatData();
    stStartSpin();
    return;
  }
  stMapRenderSignature = renderSignature;
  stRenderGlobeData();
  stRenderFlatData();
  stStartSpin();
}

export function resetStatsMaps() { stFlatSvg = null; stGlobeSvg = null; stGlobeRotate = null; }
