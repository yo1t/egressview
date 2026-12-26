'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..', '..');

function loadStatsLayoutHelpers() {
  const source = fs.readFileSync(path.join(root, 'public/js/stats-helpers.js'), 'utf8');
  const wrapped = source.replace(/^export function /gm, 'function ');
  const fnNames = [...wrapped.matchAll(/^function (\w+)/gm)].map(m => m[1]);
  const tail = fnNames.map(n => `exports.${n} = ${n};`).join('\n');
  const context = { exports: {}, Map, Number, Math };
  vm.runInNewContext(wrapped + '\n' + tail, context);
  return context.exports;
}

describe('stats chart layout', () => {
  it('keeps bar chart width positive when the container is narrower than margins', () => {
    const { chartInnerWidth } = loadStatsLayoutHelpers();

    assert.equal(chartInnerWidth(120, { left: 180, right: 40 }), 1);
  });

  it('uses the available inner width when margins fit', () => {
    const { chartInnerWidth } = loadStatsLayoutHelpers();

    assert.equal(chartInnerWidth(600, { left: 180, right: 40 }), 380);
  });

  it('keeps the bar label column to 40% of a narrow chart so the bars have room', () => {
    const { barLabelLayout } = loadStatsLayoutHelpers();

    // The chart cell beside the device list at 915px measured about 170px.
    const narrow = barLabelLayout(170, false);
    assert.equal(narrow.left, 68);
    assert.ok(170 - narrow.left - 40 > 50, 'bars keep at least 50px');
    assert.ok(narrow.labelMax * 6 <= narrow.left - 10, 'names fit in the column');
  });

  it('keeps the wide label column but cuts names to what fits in 180px', () => {
    const { barLabelLayout } = loadStatsLayoutHelpers();

    const wide = barLabelLayout(600, false);
    assert.equal(wide.left, 180);
    // 32 characters at 10px came to about 190px and ran off the left edge.
    assert.equal(wide.labelMax, 28);
  });

  it('leaves the phone label column as it was', () => {
    const { barLabelLayout } = loadStatsLayoutHelpers();

    assert.deepEqual({ ...barLabelLayout(337, true) }, { left: 110, labelMax: 14 });
  });

  it('interpolates between windows only for the one-hour view', () => {
    const charts = fs.readFileSync(path.join(root, 'public/js/stats-charts.js'), 'utf8');
    const stats = fs.readFileSync(path.join(root, 'public/js/stats.js'), 'utf8');

    assert.match(charts, /smooth = false/);
    assert.equal((charts.match(/d3\.area\(|d3\.line\(/g) || []).length, 1);
    assert.deepEqual(stats.match(/smooth: [^})]+/g).map(s => s.trim()), Array(2).fill("smooth: currentTimeFilter === '1h'"));
    assert.match(charts, /chartMode = 'composition'/);
    assert.match(charts, /timeline-total/);
    assert.match(charts, /timeline-selected/);
  });

  it('breaks the area where nothing was recorded, not where nothing was sent', () => {
    const { timelineRuns } = loadStatsLayoutHelpers();
    const runs = (totals, gaps = []) => JSON.parse(JSON.stringify(timelineRuns(totals, gaps, 1000, 100)));

    assert.deepEqual(runs([5, 0, 5]), [[0, 2]]);
    assert.deepEqual(runs([5, 0, 0, 5], [{ from: 1100, to: 1300 }]), [[0, 0], [3, 3]]);
    // An Agent can have a record where no router answered.
    assert.deepEqual(runs([5, 4, 5], [{ from: 1100, to: 1200 }]), [[0, 2]]);
    assert.deepEqual(runs([0, 5, 0], [{ from: 0, to: 1100 }, { from: 1200, to: 9000 }]), [[1, 1]]);
    assert.deepEqual(runs([]), []);
  });

  it('keeps the timeline to ten named destinations plus Other', () => {
    const stats = fs.readFileSync(path.join(root, 'public/js/stats.js'), 'utf8');

    assert.match(stats, /const TIMELINE_TARGET_LIMIT = 10;/);
    assert.equal((stats.match(/slice\(0, TIMELINE_TARGET_LIMIT\)/g) || []).length, 2);
  });

  it('lets bars and destination labels toggle comparison mode', () => {
    const charts = fs.readFileSync(path.join(root, 'public/js/stats-charts.js'), 'utf8');

    assert.match(charts, /selectedTimelineTarget === target/);
    assert.match(charts, /activateChartMode\('composition'\)/);
    assert.match(charts, /classed\('stats-destination-tick'/);
    assert.ok((charts.match(/selectTimelineTarget\(d\[0\]\)/g) || []).length >= 2,
      'the bar and its value path should share the selection action');
  });
});
