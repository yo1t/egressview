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
  const component = packageWxs.match(/<Component Id="ServiceDataFolder"[\s\S]*?<\/Component>/)[0];
  const sddl = component.match(/<PermissionEx Sddl="([^"]+)" \/>/)[1];

  it('takes nothing from Program Files and names everyone who may open it', () => {
    assert.ok(sddl.startsWith('D:P'), 'protected from inheritance');
    const entries = [...sddl.matchAll(/\(A;OICI;([^;]+);;;([^)]+)\)/g)].map(([, rights, who]) => [who, rights]);
    assert.equal(entries.length, (sddl.match(/\(/g) || []).length, 'and every entry reaches the files inside');
    assert.deepEqual(Object.fromEntries(entries), { SY: 'FA', BA: 'FA', LS: '0x1301bf', '[UserSID]': '0x1200a9' });
  });

  it('grants read to the same account the pipe answers', () => {
    assert.ok(packageWxs.includes('<RegistryValue Name="AllowedUserSid" Type="string" Value="[UserSID]" KeyPath="yes" />'));
  });

  it('is checked by installing the package', () => {
    assert.match(read('.github', 'workflows', 'ci.yml'), /check-data-folder-access\.ps1 -MsiPath/);
  });
});
