'use strict';

// The statistics globe: the geometry sent to the graphics card, the points a
// dot moves along on the flat map, and the one download of the countries.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..', '..');
const d3 = require(path.join(root, 'public/vendor/d3-7.9.0.min.js'));

function load(file, globals = {}) {
  const source = fs.readFileSync(path.join(root, 'public/js', file), 'utf8')
    .replace(/^import .*$/gm, '').replace(/^export \{.*\};?$/gm, '').replace(/^export /gm, '');
  const names = [...source.matchAll(/^(?:async )?function (\w+)/gm)].map(m => m[1]);
  const ctx = { exports: {}, Map, Number, Math, Float32Array, Array, console, ...globals };
  vm.runInNewContext(`${source}\n${names.map(n => `exports.${n} = ${n};`).join('\n')}`, ctx);
  return ctx.exports;
}

const gl = load('stats-globe-gl.js', { d3 });
const helpers = load('stats-helpers.js');
const near = (a, b, message) => assert.ok(Math.abs(a - b) < 1e-9, `${message}: ${a} / ${b}`);

describe('statistics globe on the graphics card', () => {
  it('turns places to where d3 puts them', () => {
    for (const rotation of [[0, 0], [-139.7, -14.3], [77, 40], [200, -90]]) {
      const projection = d3.geoOrthographic().scale(1).translate([0, 0]).clipAngle(null).rotate(rotation);
      const m = gl.turnMatrix(rotation);
      for (const place of [[0, 0], [139.7, 35.7], [-77, 38.9], [18, -34], [30, 89]]) {
        const v = gl.unitVector(...place);
        const at = row => m[row] * v[0] + m[3 + row] * v[1] + m[6 + row] * v[2];
        const [x, y] = projection(place);
        near(at(0), x, 'x');
        near(at(1), -y, 'y, which counts up here and down in d3');
        near(at(2), Math.cos(d3.geoDistance(place, [-rotation[0], -rotation[1]])), 'depth');
      }
    }
  });

  it('follows the great circle d3 draws, in short steps', () => {
    const from = [139.7, 35.7], to = [-77, 38.9];
    const points = gl.greatCircle(from, to);
    const at = d3.geoInterpolate(from, to);
    points.forEach((p, i) => {
      const expected = gl.unitVector(...at(i / (points.length - 1)));
      p.forEach((value, axis) => near(value, expected[axis], `point ${i}`));
    });
    assert.ok(d3.geoDistance(from, to) / (points.length - 1) <= 4 * Math.PI / 180 + 1e-9);
  });

  it('has no gap or broken number for a destination at home', () => {
    const data = gl.routeVertices([{ from: [139.7, 35.7], to: [139.7, 35.7], rgb: [1, 0, 0], threat: false }]);
    assert.equal(data.length, 6 * 14);
    assert.ok([...data].every(Number.isFinite));
  });

  it('marks threats for the shaders', () => {
    const dots = gl.dotVertices([{ at: [0, 0], r: 3, rgb: [1, 1, 1], threat: true }, { at: [0, 0], r: 3, rgb: [1, 1, 1] }]);
    assert.deepEqual([dots[7], dots[15]], [1, 0]);
  });

  it('is null where there is no graphics card, so the SVG globe is used', () => {
    const asked = [];
    assert.equal(gl.createGlobe({ getContext: (kind, options) => { asked.push(options); return null; } }, {}), null);
    assert.equal(asked[0].failIfMajorPerformanceCaveat, true);
  });
});

describe('dots on the flat map', () => {
  it('move evenly from one end of the route to the other', () => {
    const route = helpers.sampleRoute({ getTotalLength: () => 100, getPointAtLength: l => ({ x: l, y: 2 * l }) });
    for (const phase of [0, 0.1, 0.5, 0.999, 1]) {
      const [x, y] = helpers.routePoint(route, phase);
      near(x, phase * 100, 'x');
      near(y, phase * 200, 'y');
    }
  });

  it('are not made for a route too short to see', () => {
    assert.equal(helpers.sampleRoute({ getTotalLength: () => 4 }), null);
  });
});

describe('the outlines of the countries', () => {
  const setup = json => load('map-common.js', {
    _BASE: '', getFilteredConnections: () => [], d3: { json },
    topojson: { feature: () => ({ features: [] }) }, console: { error() {} },
  });

  it('are fetched once for two requests at the same time', async () => {
    let fetched = 0, called = 0;
    const map = setup(async () => { fetched++; return { objects: {} }; });
    map.ensureWorldGeo(() => { called++; });
    map.ensureWorldGeo(() => { called++; });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual([fetched, called], [1, 2]);
  });

  it('are asked for again after a failure', async () => {
    let fetched = 0, called = 0;
    const map = setup(async () => { if (++fetched === 1) throw new Error('offline'); return { objects: {} }; });
    map.ensureWorldGeo(() => { called++; });
    await new Promise(resolve => setImmediate(resolve));
    map.ensureWorldGeo(() => { called++; });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual([fetched, called], [2, 1]);
  });
});
