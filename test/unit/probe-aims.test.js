'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { aimOf, vulnerabilityOf, AIMS } = require('../../src/probe-aims');

describe('probe-aims: 断られた要求が探していたもの', () => {
  const cases = {
    keys: ['/.aws/credentials', '/.ssh/id_ed25519', '/service-account-credentials.json', '/.config/gcloud/configurations/config_default', '/server.pem', '/_netrc', '/aws-credentials.json', '/client_secret.json', '/.secrets', '/config/initializers/secret_token.rb'],
    source: ['/.git/config', '/.git/HEAD', '/CVS/Root', '/package.json', '/js/main.js.map', '/api/.git/config'],
    backup: ['/wp-content/uploads/dump.sql', '/backup.zip', '/db.sqlite3'],
    config: ['/.env', '/.env.local', '/blog.env', '/.env_prd', '/.env1', '/env.js', '/env-config.js', '/config.json', '/config.js', '/runtime-config.js', '/config/database.yml', '/appsettings.json', '/api/env.js', '/wp-config.php', '/next.config.js', '/aws_config.properties', '/.bash_history'],
    wordpress: ['/wp-login.php', '/wp-content/plugins/example/readme.txt', '/xmlrpc.php'],
    vpn: ['/+CSCOE+/logon.html', '/+CSCOT+/oem-customization', '/remote/login', '/dana-na/auth/url_default/welcome.cgi'],
    mail: ['/owa/auth/logon.aspx', '/autodiscover/autodiscover.json', '/_layouts/15/error.aspx'],
    router: ['/boaform/admin/formLogin', '/cgi-bin/luci/;stok=/locale', '/HNAP1/'],
    ai: ['/mcp', '/sse', '/v1/models', '/api/tags'],
    dev: ['/@vite/client', '/@fs/etc/passwd'],
    debug: ['/phpinfo.php', '/_profiler/phpinfo', '/actuator/health'],
    apiDocs: ['/api/swagger.json', '/openapi.json', '/graphql'],
    api: ['/api/settings', '/api/v1/version'],
    login: ['/admin/', '/login.html', '/phpmyadmin/index.php'],
    program: ['/wpas.php', '/Login2.jsp'],
  };
  for (const [aim, paths] of Object.entries(cases)) {
    it(aim, () => { for (const one of paths) assert.equal(aimOf(one, 404), aim, one); });
  }
  it('すべての種類を試している', () => {
    assert.deepEqual([...Object.keys(cases), 'hub'].sort(), [...AIMS].sort());
  });
  it('手がかりのないURLには名前を付けない', () => {
    for (const one of ['/', '/aab8', '/stream', '/environment-news', '/configurator', '/keyboard', '/users-guide', '/secretariat', '/history', '/<img src=x>']) assert.equal(aimOf(one, 404), null, one);
  });
  it('このHubが404以外で断ったAPIは、このHubのAPIとする', () => {
    assert.equal(aimOf('/api/devices', 401), 'hub');
    assert.equal(aimOf('/hub/api/auth/login', 429), 'hub');
    assert.equal(aimOf('/api/devices', 404), 'api');
    assert.equal(aimOf('/.env', 429), 'config');
  });
  it('長いURLでも時間がかからない', () => {
    const started = process.hrtime.bigint();
    for (const piece of ['/.env_a', '/config.a', 'a.env', '/-._', '/a.a.a']) for (let n = 0; n < 200; n += 1) aimOf(`${piece.repeat(200).slice(0, 199)}!`, 404);
    assert.ok(Number(process.hrtime.bigint() - started) / 1e6 < 1000);
  });
  it('どの種類にも、日英の名前と説明がある', () => {
    const texts = JSON.parse(fs.readFileSync(path.join(__dirname, '../../src/data/i18n.json'), 'utf8'));
    for (const lang of ['ja', 'en']) {
      for (const aim of AIMS) for (const key of [`access.aim.${aim}`, `access.aim.${aim}.note`]) assert.ok(texts[lang][key], `${lang} ${key}`);
    }
  });
});

describe('probe-aims: 狙った可能性のある脆弱性', () => {
  const table = JSON.parse(fs.readFileSync(path.join(__dirname, '../../src/data/probe-cves.json'), 'utf8'));
  it('大文字小文字と重なった/の違いは同じURLとみなす', () => {
    assert.deepEqual(vulnerabilityOf('//vendor/phpunit/phpunit/src/Util/PHP/eval-stdin.php', 'program'), { product: 'PHPUnit', cves: ['CVE-2017-9841'], entrance: false });
  });
  it('多くの製品が使うURLや、置き忘れのファイル、このHubのAPIには出さない', () => {
    for (const one of ['/', '/login', '/admin/', '/index.php', '/api/devices', '/api/user', '/js/log.js', '/oauth/authorize', '/api/auth/me', '/.env', '/constructor', '/__proto__']) assert.equal(vulnerabilityOf(one, aimOf(one, 404)), null, one);
    const known = Object.keys(table.addresses)[0];
    assert.equal(vulnerabilityOf(known, 'config'), null);
  });
  it('Hub自身が配るファイルを、ほかの製品と呼ばない', () => {
    const files = fs.readdirSync(path.join(__dirname, '../../public'), { recursive: true }).map(name => `/${name}`);
    assert.deepEqual(files.filter(name => vulnerabilityOf(name, null)), []);
  });
  it('表の中身がそろっている', () => {
    assert.match(table.license, /MIT License/);
    assert.ok(Object.keys(table.addresses).length > 2000);
    for (const [address, [product, cves, entrance]] of Object.entries(table.addresses)) {
      assert.match(address, /^\/[\x21-\x7e]{1,199}$/);
      assert.match(product, /^[\x20-\x7e]{1,60}$/, address);
      assert.ok(cves.length > 0 && cves.every(cve => /^CVE-\d{4}-\d{4,7}$/.test(cve)), address);
      assert.ok(entrance === 0 || entrance === 1);
    }
  });
});
