'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { describe, it } = require('node:test');

const root = path.join(__dirname, '..', '..');
const read = (...parts) => fs.readFileSync(path.join(root, ...parts), 'utf8');

// The data folder holds which app talked to whom. Program Files lets every
// account on the PC read what is in it, so the installer replaces that.
// scripts/check-data-folder-access.ps1 installs the package in CI and looks.
describe('Windows Agent data folder access', () => {
  const packageWxs = read('apps', 'agent-windows', 'installer', 'Package.wxs');
  const action = (id) => packageWxs.match(new RegExp(`<CustomAction Id="${id}"[\\s\\S]*?/>`))[0].replaceAll('&quot;', '"');
  const lock = action('LockDataFolder');

  it('takes nothing from Program Files and names everyone who may open it', () => {
    assert.ok(lock.includes('"[DATAFOLDER]." /inheritance:r /grant:r '), 'nothing is inherited');
    const entries = [...lock.matchAll(/ \*(\S+?):\(OI\)\(CI\)(\w+)/g)].map(([, who, rights]) => [who, rights]);
    // The person first: installed as SYSTEM, both name one account, and the
    // last entry is the one that stays.
    assert.deepEqual(entries, [['[UserSID]', 'RX'], ['S-1-5-18', 'F'], ['S-1-5-32-544', 'F'], ['S-1-5-19', 'M']]);
  });

  it('is done as SYSTEM, and an installation that cannot do it fails', () => {
    for (const each of [lock, action('ForgetPreviousUser')]) {
      assert.match(each, /Execute="deferred" Impersonate="no" Return="check"/);
    }
    assert.match(packageWxs, /<Custom Action="LockDataFolder" After="ForgetPreviousUser" Condition="NOT REMOVE~=&quot;ALL&quot;" \/>/);
  });

  it('grants read to the same account the pipe answers', () => {
    assert.ok(packageWxs.includes('<RegistryValue Name="AllowedUserSid" Type="string" Value="[UserSID]" KeyPath="yes" />'));
  });

  it('is checked by installing the package', () => {
    assert.match(read('.github', 'workflows', 'ci.yml'), /check-data-folder-access\.ps1 -MsiPath/);
  });
});
