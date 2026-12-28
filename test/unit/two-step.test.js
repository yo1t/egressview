// Unit tests for src/two-step.js (P3-226)
// Run: node --test test/unit/two-step.test.js
'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  createTwoStep, base32Decode, base32Encode, codeForStep, HUB_MAX_FAILS, HUB_WINDOW_MS, STEP_SECONDS,
} = require('../../src/two-step');

const START = 1_800_000_000_000;

function makeHub() {
  const clock = { now: START };
  const saved = [];
  const appState = { twoStep: null };
  let broken = false;
  const deps = {
    appState,
    saveConfig: () => {
      if (broken) throw new Error('disk full');
      saved.push(JSON.stringify(appState.twoStep));
    },
    now: () => clock.now,
  };
  const twoStep = createTwoStep(deps);
  const code = (offset = 0) => codeForStep(
    appState.twoStep.secret, Math.floor(clock.now / 1000 / STEP_SECONDS) + offset
  );
  return { twoStep, appState, clock, saved, code, deps, breakSaving: value => { broken = value; } };
}

function turnOn(hub) {
  const { secret } = hub.twoStep.begin('hub.example.com');
  const result = hub.twoStep.enable(codeForStep(secret, Math.floor(hub.clock.now / 1000 / STEP_SECONDS)));
  assert.equal(result.ok, true);
  hub.clock.now += 5 * STEP_SECONDS * 1000;
  return result.backupCodes;
}

describe('two-step: 6桁の数字', () => {
  it('RFC 6238 の試験値と一致する', () => {
    const secret = base32Encode(Buffer.from('12345678901234567890'));
    // The RFC lists eight digits; six-digit codes are their last six.
    for (const [seconds, expected] of [
      [59, '94287082'], [1111111109, '07081804'], [1111111111, '14050471'],
      [1234567890, '89005924'], [2000000000, '69279037'], [20000000000, '65353130'],
    ]) {
      assert.equal(codeForStep(secret, Math.floor(seconds / 30)), expected.slice(-6));
    }
  });

  it('base32 は往復で一致し、空白と小文字を許す', () => {
    for (let length = 1; length <= 21; length += 1) {
      const bytes = Buffer.from(Array.from({ length }, (_, i) => (i * 37 + length) & 255));
      assert.deepEqual(base32Decode(base32Encode(bytes)), bytes);
    }
    assert.equal(base32Decode('mzxw 6ytb').toString(), 'fooba');
    assert.equal(base32Decode('not base32!'), null);
  });

  it('前後1回分のずれまで受け付け、それより古い数字は断る', () => {
    for (const [offset, ok] of [[-2, false], [-1, true], [0, true], [1, true], [2, false]]) {
      const hub = makeHub();
      turnOn(hub);
      assert.equal(hub.twoStep.verify(hub.code(offset)).ok, ok, `offset ${offset}`);
    }
  });

  it('使った数字と、それより前の数字は二度と受け付けない', () => {
    const hub = makeHub();
    turnOn(hub);
    const earlier = hub.code(-1);
    const current = hub.code();
    assert.equal(hub.twoStep.verify(current).ok, true);
    assert.equal(hub.twoStep.verify(current).ok, false);
    assert.equal(hub.twoStep.verify(earlier).ok, false);
  });

  it('全角や空白まじりの数字も読む', () => {
    const hub = makeHub();
    turnOn(hub);
    const wide = [...hub.code()].map(digit => String.fromCharCode(digit.charCodeAt(0) + 0xfee0)).join('');
    assert.equal(hub.twoStep.verify(`${wide.slice(0, 3)} ${wide.slice(3)}`).ok, true);
  });
});

describe('two-step: オンにする', () => {
  it('数字が合うまでオンにならず、何も保存しない', () => {
    const hub = makeHub();
    const { secret, uri } = hub.twoStep.begin('hub.example.com');
    assert.match(uri, /^otpauth:\/\/totp\/EgressView%3Ahub\.example\.com\?secret=[A-Z2-7]{32}&issuer=EgressView$/);
    const right = codeForStep(secret, Math.floor(hub.clock.now / 1000 / STEP_SECONDS));
    const wrong = String((Number(right) + 1) % 1_000_000).padStart(6, '0');
    assert.deepEqual(hub.twoStep.enable(wrong), { ok: false, reason: 'invalid' });
    assert.equal(hub.twoStep.isOn(), false);
    assert.equal(hub.saved.length, 0);
    assert.equal(hub.twoStep.enable(right).ok, true);
    assert.equal(hub.twoStep.isOn(), true);
  });

  it('始めてから10分を過ぎたらやり直しになる', () => {
    const hub = makeHub();
    const { secret } = hub.twoStep.begin('hub');
    hub.clock.now += 10 * 60_000;
    const code = codeForStep(secret, Math.floor(hub.clock.now / 1000 / STEP_SECONDS));
    assert.deepEqual(hub.twoStep.enable(code), { ok: false, reason: 'setup_expired' });
  });

  it('保存できなければオンにならない', () => {
    const hub = makeHub();
    const { secret } = hub.twoStep.begin('hub');
    hub.breakSaving(true);
    assert.throws(() => hub.twoStep.enable(codeForStep(secret, Math.floor(hub.clock.now / 1000 / STEP_SECONDS))));
    assert.equal(hub.twoStep.isOn(), false);
  });

  it('状態には鍵も予備コードも含まれない', () => {
    const hub = makeHub();
    turnOn(hub);
    assert.deepEqual(hub.twoStep.status(), {
      enabled: true, enabledAt: START, backupCodesLeft: 8, backupCodesTotal: 8,
    });
  });
});

describe('two-step: 予備コード', () => {
  it('8個とも違い、保存した設定には平文が残らない', () => {
    const hub = makeHub();
    const codes = turnOn(hub);
    assert.equal(new Set(codes).size, 8);
    for (const code of codes) {
      assert.match(code, /^[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/);
      assert.ok(!hub.saved.at(-1).includes(code) && !hub.saved.at(-1).includes(code.replace('-', '')));
    }
  });

  it('1回だけ使え、小文字やハイフンなしでも読む', () => {
    const hub = makeHub();
    const codes = turnOn(hub);
    const typed = codes[2].replace('-', '').toLowerCase();
    assert.deepEqual(hub.twoStep.verify(typed), { ok: true, method: 'backup', backupCodesLeft: 7 });
    assert.equal(hub.twoStep.verify(codes[2]).ok, false);
    // A restart reads what was saved, so the used code has to be gone there too.
    const restarted = createTwoStep({ ...hub.deps, appState: { twoStep: JSON.parse(hub.saved.at(-1)) } });
    assert.equal(restarted.verify(codes[2]).ok, false);
    assert.equal(restarted.verify(codes[3]).ok, true);
  });

  it('使ったことを保存できなければ通さない', () => {
    const hub = makeHub();
    const codes = turnOn(hub);
    hub.breakSaving(true);
    assert.throws(() => hub.twoStep.verify(codes[0]));
    assert.equal(hub.twoStep.status().backupCodesLeft, 8);
  });

  it('作り直すと前のコードは使えなくなる', () => {
    const hub = makeHub();
    const before = turnOn(hub);
    const after = hub.twoStep.replaceBackupCodes();
    assert.equal(hub.twoStep.verify(before[0]).ok, false);
    assert.equal(hub.twoStep.verify(after[0]).ok, true);
  });
});

describe('two-step: 間違いの上限と壊れた設定', () => {
  it('Hub全体の間違いが上限に達すると数字を止めるが、予備コードは通す', () => {
    const hub = makeHub();
    const codes = turnOn(hub);
    const right = Number(hub.code());
    for (let i = 0; i < HUB_MAX_FAILS; i += 1) {
      assert.equal(hub.twoStep.verify(String((right + 7 + i) % 1_000_000).padStart(6, '0')).reason, 'invalid');
    }
    const locked = hub.twoStep.verify(hub.code());
    assert.equal(locked.reason, 'locked');
    assert.equal(locked.retryAfterMs, HUB_WINDOW_MS);
    assert.equal(hub.twoStep.verify(codes[0]).ok, true);
    hub.clock.now += HUB_WINDOW_MS;
    assert.equal(hub.twoStep.verify(hub.code()).ok, true);
  });

  it('設定が壊れていたら、オフ扱いにせず全部断る', () => {
    const hub = makeHub();
    hub.appState.twoStep = {};
    assert.equal(hub.twoStep.isOn(), true);
    assert.equal(hub.twoStep.verify('123456').ok, false);
    assert.equal(hub.twoStep.verify('ABCD-2345').ok, false);
    assert.equal(hub.twoStep.status().backupCodesLeft, 0);
  });
});
