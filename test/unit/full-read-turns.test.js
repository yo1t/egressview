'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createFullReadTurns } = require('../../src/full-read-turns');

const settle = () => new Promise(resolve => setImmediate(resolve));

function setup(options = {}) {
  const lines = [];
  const logger = { info: line => lines.push(line), warn: line => lines.push(`WARN ${line}`) };
  const turns = createFullReadTurns({ logger, ...options });
  const events = [];
  const ends = {};
  const job = name => () => {
    events.push(name);
    return new Promise((resolve, reject) => { ends[name] = { resolve, reject }; });
  };
  return { turns, lines, events, ends, job };
}

describe('DB全体を読む処理の順番待ち', () => {
  it('1つずつ、来た順に動かす', async () => {
    const { turns, events, ends, job, lines } = setup();
    const a = turns.run('a', job('a'));
    const b = turns.run('b', job('b'));
    const c = turns.run('c', job('c'));
    await settle();
    assert.deepEqual(events, ['a']);
    ends.a.resolve(1);
    assert.equal(await a, 1);
    await settle();
    assert.deepEqual(events, ['a', 'b']);
    ends.b.resolve();
    await b;
    await settle();
    assert.deepEqual(events, ['a', 'b', 'c']);
    ends.c.resolve();
    await c;
    assert.ok(lines.includes('[disk] c waits for: a, b'), lines.join('\n'));
  });

  it('失敗した処理も順番を空け、失敗は呼び出し元に返る', async () => {
    const { turns, events, ends, job } = setup();
    const a = turns.run('a', job('a'));
    const b = turns.run('b', job('b'));
    await settle();
    ends.a.reject(new Error('disk said no'));
    await assert.rejects(a, /disk said no/);
    await settle();
    assert.deepEqual(events, ['a', 'b']);
    ends.b.resolve();
    await b;
  });

  it('人が待っている処理はすぐ始まり、予約の処理はその終わりも待つ', async () => {
    const { turns, events, ends, job } = setup();
    const a = turns.run('a', job('a'));
    await settle();
    const urgent = turns.hold('urgent', job('urgent'));
    const b = turns.run('b', job('b'));
    await settle();
    assert.deepEqual(events, ['a', 'urgent']);
    ends.a.resolve();
    await a;
    await settle();
    assert.deepEqual(events, ['a', 'urgent']);
    ends.urgent.resolve();
    await urgent;
    await settle();
    assert.deepEqual(events, ['a', 'urgent', 'b']);
    ends.b.resolve();
    await b;
  });

  it('自分の順番の中で始めた処理を待って、止まることはない', async () => {
    const { turns } = setup();
    assert.equal(await turns.run('outer', () => turns.hold('inner', async () => 'done')), 'done');
  });

  it('前の処理が終わらなくても、上限の時間で始める', async () => {
    const { turns, events, ends, job, lines } = setup({ maxWaitMs: 20 });
    const stuck = turns.run('stuck', job('stuck'));
    const b = turns.run('b', job('b'));
    // The wait's own timer is unref'd, so keep the process up meanwhile.
    for (let i = 0; i < 100 && events.length < 2; i += 1) await new Promise(resolve => setTimeout(resolve, 10));
    assert.deepEqual(events, ['stuck', 'b']);
    assert.ok(lines.some(line => line.startsWith('WARN') && line.includes('stuck')));
    ends.b.resolve();
    ends.stuck.resolve();
    await Promise.all([b, stuck]);
    assert.equal(await turns.run('after', async () => 'ok'), 'ok');
  });
});
