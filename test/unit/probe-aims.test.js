'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { aimOf, AIMS } = require('../../src/probe-aims');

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
