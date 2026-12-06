'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { describe, it } = require('node:test');

const source = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'js', 'ai-question-range.js'), 'utf8')
  .replace(/^export\s+\{[^}]*\};?\s*$/gm, '');
const context = { Date, RegExp, Number, String, Math };
vm.createContext(context);
vm.runInContext(`${source}\nglobalThis.rangeFromQuestion = rangeFromQuestion;`, context);
const { rangeFromQuestion } = context;

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
// Saturday 2026-12-06 15:02 local time.
const NOW = new Date(2026, 11, 6, 15, 2).getTime();
const at = (y, m, d, h = 0, min = 0) => new Date(y, m - 1, d, h, min).getTime();

function span(question) {
  const range = rangeFromQuestion(question, NOW);
  return range && { ms: range.to - range.from, toNow: range.to === NOW, clamped: range.clamped };
}

describe('チャットの質問から期間を読む', () => {
  it('「過去1週間」「直近3日」「24時間」を、今から遡る期間にする', () => {
    assert.deepEqual(span('過去1週間の状況と脅威について教えて'), { ms: 7 * DAY, toNow: true, clamped: false });
    assert.deepEqual(span('直近3日で増えた通信は？'), { ms: 3 * DAY, toNow: true, clamped: false });
    assert.deepEqual(span('この24時間で危険な通信はあった？'), { ms: 24 * HOUR, toNow: true, clamped: false });
    assert.deepEqual(span('ここ２週間の傾向'), { ms: 14 * DAY, toNow: true, clamped: false });
    assert.deepEqual(span('一週間分を見て'), { ms: 7 * DAY, toNow: true, clamped: false });
    assert.deepEqual(span('過去十日'), { ms: 10 * DAY, toNow: true, clamped: false });
  });

  it('英語の「past 2 weeks」「last 12 hours」「past week」も読む', () => {
    assert.deepEqual(span('What happened in the past 2 weeks?'), { ms: 14 * DAY, toNow: true, clamped: false });
    assert.deepEqual(span('last 12 hours please'), { ms: 12 * HOUR, toNow: true, clamped: false });
    assert.deepEqual(span('summarize the past week'), { ms: 7 * DAY, toNow: true, clamped: false });
    assert.deepEqual(span('anything odd in the last day?'), { ms: DAY, toNow: true, clamped: false });
  });

  it('14日を超える期間は直近14日にして、狭めたことを返す', () => {
    assert.deepEqual(span('過去1か月の傾向は？'), { ms: 14 * DAY, toNow: true, clamped: true });
    assert.deepEqual(span('past 3 weeks'), { ms: 14 * DAY, toNow: true, clamped: true });
  });

  it('「昨日」「今日」「先週」「今週」は暦の区切りで読む', () => {
    assert.deepEqual({ ...rangeFromQuestion('昨日の通信は？', NOW) }, { from: at(2026, 12, 5), to: at(2026, 12, 6), clamped: false });
    assert.deepEqual({ ...rangeFromQuestion('今日の様子', NOW) }, { from: at(2026, 12, 6), to: NOW, clamped: false });
    assert.deepEqual({ ...rangeFromQuestion('一昨日は？', NOW) }, { from: at(2026, 12, 4), to: at(2026, 12, 5), clamped: false });
    assert.deepEqual({ ...rangeFromQuestion('先週の脅威', NOW) }, { from: at(2026, 11, 23), to: at(2026, 11, 30), clamped: false });
    assert.deepEqual({ ...rangeFromQuestion('this week', NOW) }, { from: at(2026, 11, 30), to: NOW, clamped: false });
  });

  it('期間が書かれていなければ null（画面の期間を使う）', () => {
    assert.equal(rangeFromQuestion('この期間で注意すべき変化は？', NOW), null);
    assert.equal(rangeFromQuestion('What changed?', NOW), null);
    assert.equal(rangeFromQuestion('', NOW), null);
  });
});
