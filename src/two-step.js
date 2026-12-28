'use strict';

// The second step of the local administrator's sign-in (P3-226): a six-digit
// code from an authenticator app (TOTP, RFC 6238), or one of a few single-use
// backup codes for when the phone is not there.
//
// The key sits in the config file next to the other secrets the Hub has to be
// able to read back (mode 0600). It cannot be hashed: the server needs it to
// work out the code. Backup codes are only ever compared, so they are hashed.

const crypto = require('node:crypto');

const STEP_SECONDS = 30;
const DIGITS = 6;
// One step either side, for a phone whose clock is a little off.
const WINDOW_STEPS = 1;
const SECRET_BYTES = 20;
const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; // pragma: allowlist secret
// No 0/O or 1/I: these are copied by hand from paper. 32 characters, so a
// random byte maps onto them without bias.
const BACKUP_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'; // pragma: allowlist secret
const BACKUP_CODE_COUNT = 8;
const BACKUP_CODE_LENGTH = 8;
const SCRYPT_OPTS = { N: 16384, r: 8, p: 1 };
const SETUP_TTL_MS = 10 * 60_000;

// The per-address limit alone would let someone who knows the password guess
// from many addresses at once. Six digits are few enough for that to matter,
// so wrong app codes are also counted for the Hub as a whole. Backup codes are
// left out of this one: with the password known, it would otherwise let a
// stranger keep the administrator out.
const HUB_MAX_FAILS = 20;
const HUB_WINDOW_MS = 15 * 60_000;

function base32Encode(buffer) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
    value &= (1 << bits) - 1;
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

function base32Decode(text) {
  let bits = 0;
  let value = 0;
  const out = [];
  for (const char of String(text || '').toUpperCase().replace(/[\s=]/g, '')) {
    const index = BASE32.indexOf(char);
    if (index < 0) return null;
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
    value &= (1 << bits) - 1;
  }
  return Buffer.from(out);
}

function codeForStep(secret, step) {
  const key = base32Decode(secret);
  if (!key || !key.length) return null;
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const digest = crypto.createHmac('sha1', key).update(counter).digest();
  const offset = digest[digest.length - 1] & 15;
  const number = digest.readUInt32BE(offset) & 0x7fffffff;
  return String(number % 10 ** DIGITS).padStart(DIGITS, '0');
}

function sameText(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

/** The time step this code belongs to, or null when it fits none we accept. */
function matchingStep(secret, code, now) {
  const current = Math.floor(now / 1000 / STEP_SECONDS);
  let found = null;
  for (let step = current - WINDOW_STEPS; step <= current + WINDOW_STEPS; step += 1) {
    const expected = codeForStep(secret, step);
    if (expected && sameText(expected, code)) found = step;
  }
  return found;
}

/** What was typed, without the spaces and hyphens people add. */
function readCode(input) {
  const text = String(input || '').normalize('NFKC').toUpperCase().replace(/[\s-]/g, '');
  if (!text) return { kind: 'missing', text };
  if (/^\d{6}$/.test(text)) return { kind: 'app', text };
  if (text.length === BACKUP_CODE_LENGTH && [...text].every(char => BACKUP_ALPHABET.includes(char))) {
    return { kind: 'backup', text };
  }
  return { kind: 'unknown', text };
}

function hashBackupCode(code, salt) {
  return crypto.scryptSync(code, salt, 32, SCRYPT_OPTS).toString('hex');
}

function newBackupCodes() {
  const codes = Array.from({ length: BACKUP_CODE_COUNT }, () => (
    [...crypto.randomBytes(BACKUP_CODE_LENGTH)].map(byte => BACKUP_ALPHABET[byte % 32]).join('')
  ));
  // One salt for the set: a typed code then costs one scrypt, not eight.
  const salt = crypto.randomBytes(16).toString('hex');
  return {
    shown: codes.map(code => `${code.slice(0, 4)}-${code.slice(4)}`),
    stored: { salt, total: codes.length, hashes: codes.map(code => hashBackupCode(code, salt)) },
  };
}

function setupUri(secret, account) {
  const label = encodeURIComponent(`EgressView:${String(account || 'Hub').slice(0, 64)}`);
  return `otpauth://totp/${label}?secret=${secret}&issuer=EgressView`;
}

/**
 * @param {{ appState: object, saveConfig: Function, now?: Function }} deps
 *   `appState.twoStep` is null while it is off.
 */
function createTwoStep({ appState, saveConfig, now = Date.now }) {
  let pending = null;
  // A code stays valid for up to 90 seconds; whoever watches it being typed
  // must not be able to use it again.
  let lastUsedStep = -1;
  let hubFailures = [];

  const isOn = () => Boolean(appState.twoStep);

  function store(next) {
    const previous = appState.twoStep;
    appState.twoStep = next;
    try {
      saveConfig();
    } catch (error) {
      appState.twoStep = previous;
      throw error;
    }
  }

  function status() {
    const backup = appState.twoStep?.backup;
    return {
      enabled: isOn(),
      enabledAt: Number(appState.twoStep?.enabledAt) || null,
      backupCodesLeft: isOn() ? (backup?.hashes?.length || 0) : 0,
      backupCodesTotal: isOn() ? (Number(backup?.total) || 0) : 0,
    };
  }

  function begin(account) {
    const secret = base32Encode(crypto.randomBytes(SECRET_BYTES));
    pending = { secret, expiresAt: now() + SETUP_TTL_MS };
    return { secret, uri: setupUri(secret, account), expiresAt: pending.expiresAt };
  }

  /** @returns {{ ok: true, backupCodes: string[] } | { ok: false, reason: string }} */
  function enable(input) {
    if (!pending || pending.expiresAt <= now()) {
      pending = null;
      return { ok: false, reason: 'setup_expired' };
    }
    const { kind, text } = readCode(input);
    const step = kind === 'app' ? matchingStep(pending.secret, text, now()) : null;
    if (step === null) return { ok: false, reason: 'invalid' };
    const backup = newBackupCodes();
    store({ secret: pending.secret, enabledAt: now(), backup: backup.stored });
    pending = null;
    lastUsedStep = step;
    return { ok: true, backupCodes: backup.shown };
  }

  function hubLock() {
    const since = now() - HUB_WINDOW_MS;
    hubFailures = hubFailures.filter(at => at > since);
    return hubFailures.length >= HUB_MAX_FAILS ? hubFailures[0] + HUB_WINDOW_MS - now() : 0;
  }

  /**
   * Check a code and use it up.
   * @returns {{ ok: true, method: string, backupCodesLeft?: number }
   *   | { ok: false, reason: 'missing'|'invalid'|'locked', retryAfterMs?: number }}
   */
  function verify(input) {
    const { kind, text } = readCode(input);
    if (kind === 'missing') return { ok: false, reason: 'missing' };
    if (kind === 'backup') return useBackupCode(text);

    const retryAfterMs = hubLock();
    if (retryAfterMs > 0) return { ok: false, reason: 'locked', retryAfterMs };
    const step = kind === 'app' ? matchingStep(appState.twoStep?.secret, text, now()) : null;
    if (step === null || step <= lastUsedStep) {
      hubFailures.push(now());
      return { ok: false, reason: 'invalid' };
    }
    lastUsedStep = step;
    return { ok: true, method: 'app' };
  }

  function useBackupCode(text) {
    const backup = appState.twoStep?.backup;
    if (!backup?.salt || !backup.hashes?.length) return { ok: false, reason: 'invalid' };
    const candidate = hashBackupCode(text, backup.salt);
    const hashes = backup.hashes.filter(hash => !sameText(hash, candidate));
    if (hashes.length === backup.hashes.length) return { ok: false, reason: 'invalid' };
    // Throws when it cannot be saved. Letting it through would bring the used
    // code back after a restart.
    store({ ...appState.twoStep, backup: { ...backup, hashes } });
    return { ok: true, method: 'backup', backupCodesLeft: hashes.length };
  }

  function replaceBackupCodes() {
    const backup = newBackupCodes();
    store({ ...appState.twoStep, backup: backup.stored });
    return backup.shown;
  }

  function disable() {
    store(null);
    pending = null;
    lastUsedStep = -1;
  }

  return { isOn, status, begin, enable, verify, replaceBackupCodes, disable };
}

module.exports = {
  createTwoStep,
  base32Decode,
  base32Encode,
  codeForStep,
  HUB_MAX_FAILS,
  HUB_WINDOW_MS,
  STEP_SECONDS,
};
