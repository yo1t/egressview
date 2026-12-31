'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const authAudit = require('../../src/auth-audit');
const notifier = require('../../src/notifier');
const vulnMessages = require('../../src/vuln-messages');
const { createHubAccess, placeOf } = require('../../src/hub-access');
const { createSignInWatch, WAIT_MS } = require('../../src/sign-in-watch');
const { runMigrations } = require('../../src/db-migrate');

const DAY = 86_400_000;
const HOME = '203.0.113.5';
const AWAY = '198.51.100.7';
const settle = () => new Promise(resolve => setTimeout(resolve, 5));

let clock, hubAccess, told, detection, lookups, watch, dir, dbPath;

beforeEach(() => {
  clock = Date.now();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'egressview-sign-in-'));
  dbPath = path.join(dir, 'hub.db');
  const db = new Database(dbPath);
  runMigrations(db, dbPath);
  db.close();
  authAudit._resetForTest(dbPath);
  hubAccess = createHubAccess({ now: () => clock, fingerprint: authAudit.fingerprint });
  hubAccess.initDb(dbPath);
  told = []; lookups = []; detection = { slack: true, history: true, newPlace: true };
  watch = make();
});
afterEach(() => { hubAccess.closeDb(); authAudit.closeDb(); fs.rmSync(dir, { recursive: true, force: true }); });

function make(more = {}) {
  return createSignInWatch({
    hubAccess, authAudit, now: () => clock,
    notifier: { getDetectionConfig: () => ({ hubSignIn: detection }), notifyHubSignIn: async finding => { told.push(finding); } },
    enrichment: {
      lookupGeoBatch: async list => { lookups.push(...list); }, lookupRdapBatch: async () => {},
      getGeoCache: () => new Map([[AWAY, { countryCode: 'NL' }]]), getRdapCache: () => new Map([[AWAY, { org: 'Example Hosting' }]]),
    },
    ...more,
  });
}
const audit = (clientIp, eventType, outcome, more) => authAudit.append({ clientIp, eventType, outcome, ...more });
const fail = (clientIp, times) => { for (let i = 0; i < times; i += 1) audit(clientIp, 'login', 'failure', { metadata: { reason: 'invalid_credentials' } }); };
// As the login route does: the check first, then the audit row.
async function signIn(clientIp, method = 'local') {
  watch.signedIn(clientIp, method);
  audit(clientIp, 'login', 'success');
  await settle();
}

describe('sign-in-watch: 初めての場所', () => {
  it('入れたばかりのHubの最初のサインインは知らせず、別の場所からは知らせる', async () => {
    await signIn(HOME);
    assert.equal(told.length, 0);
    await signIn(AWAY);
    assert.deepEqual(told.map(f => [f.reason, f.address, f.country, f.org, f.known]), [['newPlace', AWAY, 'NL', 'Example Hosting', false]]);
    assert.equal('failures' in told[0], true);
  });

  it('一度入った場所は、次からは知らせない。31日あけば、また知らせる', async () => {
    await signIn(HOME); await signIn(AWAY); await signIn(AWAY);
    assert.equal(told.length, 1);
    clock += 31 * DAY;
    await signIn(AWAY);
    assert.equal(told.length, 2);
  });

  it('サインイン中に使った場所は、知っている場所にする', async () => {
    await signIn(HOME);
    hubAccess.signedIn(AWAY);
    await signIn(AWAY);
    assert.equal(told.length, 0);
  });

  it('正しいパスワードを送っただけでは、知っている場所にならない', async () => {
    await signIn(HOME);
    audit(AWAY, 'login_password_accepted', 'success');
    audit(AWAY, 'two_step_backup_code_used', 'success');
    await signIn(AWAY);
    assert.equal(told.length, 1);
  });

  it('同じLANと、同じIPv6の回線の中でアドレスが変わっても、同じ場所とみなす', async () => {
    hubAccess.signedIn('192.168.1.20'); hubAccess.signedIn('2001:db8:1:2:aaaa::1');
    await signIn('192.168.1.99'); await signIn('2001:db8:1:2:bbbb:0:0:9');
    assert.equal(told.length, 0);
    await signIn('2001:db8:1:3::1');
    assert.equal(told.length, 1);
    assert.deepEqual(['192.168.1.20', '203.0.113.5', '2001:db8::1', '::1', 'fe80::1%en0', 'not-an-address'].map(placeOf),
      ['192.168.1.0/24', '203.0.113.5', '2001:db8:0:0::/64', '0:0:0:0::/64', 'fe80:0:0:0::/64', 'not-an-address']);
  });

  it('切っておけば知らせないが、失敗のあとのサインインは知らせる', async () => {
    detection.newPlace = false;
    await signIn(HOME); await signIn(AWAY);
    assert.equal(told.length, 0);
    fail(AWAY, 3);
    await signIn(AWAY);
    assert.deepEqual(told.map(f => f.reason), ['failures']);
  });

  it('SlackもUI履歴も切ってあれば、外へ問い合わせもしない', async () => {
    Object.assign(detection, { slack: false, history: false });
    await signIn(HOME); await signIn(AWAY);
    assert.deepEqual([told.length, lookups.length], [0, 0]);
  });
});

describe('sign-in-watch: 失敗のあとのサインイン', () => {
  it('3回から知らせる。2回の打ち間違いでは知らせない', async () => {
    await signIn(HOME);
    fail(HOME, 2); await signIn(HOME);
    assert.equal(told.length, 0);
    await new Promise(resolve => setTimeout(resolve, 2));
    fail(HOME, 3); await signIn(HOME);
    assert.deepEqual(told.map(f => [f.reason, f.failures, f.known]), [['failures', 3, true]]);
  });

  it('入れたあとは数え直す。ほかの接続元の失敗は数えない', async () => {
    await signIn(HOME); await new Promise(resolve => setTimeout(resolve, 2));
    fail(HOME, 4); await signIn(HOME); await new Promise(resolve => setTimeout(resolve, 2));
    fail(AWAY, 5); await signIn(HOME);
    assert.equal(told.length, 1);
  });

  it('24時間より前の失敗は数えない', async () => {
    await signIn(HOME); await new Promise(resolve => setTimeout(resolve, 2));
    fail(HOME, 4);
    clock += DAY + 60_000;
    await signIn(HOME);
    assert.equal(told.length, 0);
  });
});

describe('sign-in-watch: パスワードは合い、2段階認証で止まった', () => {
  it('10分以内に入れたら知らせない', async () => {
    hubAccess.signedIn(HOME);
    watch.passwordAccepted(HOME);
    clock += WAIT_MS - 1; watch.check(); await signIn(HOME);
    clock += WAIT_MS; watch.check(); await settle();
    assert.equal(told.length, 0);
  });

  it('10分たったら1回だけ知らせ、1日たてばまた知らせる。Hubが起動し直しても忘れない', async () => {
    const at = clock;
    watch.passwordAccepted(`::ffff:${AWAY}`);
    hubAccess.closeDb(); hubAccess.initDb(dbPath);
    watch = make();
    clock += WAIT_MS; watch.check(); watch.check();
    watch.passwordAccepted(AWAY); clock += WAIT_MS; watch.check(); await settle();
    assert.deepEqual(told.map(f => [f.reason, f.address, f.known, f.at]), [['password', AWAY, false, at]]);
    clock += DAY; watch.passwordAccepted(AWAY); clock += WAIT_MS; watch.check(); await settle();
    assert.equal(told.length, 2);
  });
});

describe('sign-in-watch: 知らせる側が壊れていても', () => {
  it('調べ物が終わらなくても知らせ、記録が読めなくてもサインインは止めない', async () => {
    hubAccess.signedIn(HOME);
    watch = make({
      lookupMs: 5,
      enrichment: { lookupGeoBatch: () => new Promise(() => {}), lookupRdapBatch: () => new Promise(() => {}), getGeoCache: () => new Map(), getRdapCache: () => new Map() },
    });
    watch.signedIn(AWAY, 'local');
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.deepEqual(told.map(f => [f.country, f.org]), [[null, null]]);
    const broken = make({ hubAccess: { waiting: { add() { throw new Error('x'); }, clear() { throw new Error('x'); }, takeDue() { throw new Error('x'); } } } });
    assert.doesNotThrow(() => { broken.passwordAccepted(AWAY); broken.signedIn(AWAY, 'local'); broken.check(); });
  });
});

describe('sign-in-watch: 文', () => {
  const finding = { reason: 'failures', address: AWAY, network: null, country: 'NL', org: '<!channel> & Co', failures: 4, known: false, method: 'local', proxyUnknown: false, at: 0 };
  it('回数と場所を書き、回線の持ち主の名前をSlackの命令にしない', () => {
    const text = vulnMessages.hubSignIn(finding);
    assert.match(text, /4回失敗/);
    assert.match(text, /オランダ \/ &lt;!channel&gt; &amp; Co（この30日、サインインなし）/);
    assert.match(vulnMessages.hubSignIn(finding, 'en'), /failed 4 times[\s\S]*Netherlands/);
  });
  it('入られていないときは、そう書く。Googleのときは、パスワードを変えるようには言わない', () => {
    assert.match(vulnMessages.hubSignIn({ ...finding, reason: 'password' }), /入られていません/);
    for (const lang of ['ja', 'en']) {
      assert.doesNotMatch(vulnMessages.hubSignIn({ ...finding, method: 'oidc' }, lang), /パスワードを変え|change the password/);
      assert.match(vulnMessages.hubSignIn({ ...finding, proxyUnknown: true }, lang), /EGRESSVIEW_TRUST_PROXY/);
    }
    assert.match(vulnMessages.hubSignIn({ ...finding, network: 'LAN' }), /LANの中/);
  });
  it('履歴には接続元と理由を残す', async () => {
    const logged = [];
    notifier.setLogCallback((entry, type, slackSent) => logged.push({ entry, type, slackSent }));
    await notifier.notifyHubSignIn(finding);
    notifier._resetLogCallback();
    assert.deepEqual([logged[0].type, logged[0].entry.src, logged[0].entry.country, logged[0].slackSent], ['hub_sign_in', AWAY, 'NL', false]);
    assert.equal(JSON.parse(logged[0].entry.threat.tag).reason, 'failures');
  });
});
