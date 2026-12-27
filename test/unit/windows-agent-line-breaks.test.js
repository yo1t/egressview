'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { describe, it } = require('node:test');

const resources = path.join(__dirname, '..', '..', 'apps', 'agent-windows', 'src', 'EgressView.Agent.Ui', 'Resources');

describe('Line breaks in the Windows Agent texts', () => {
  for (const language of ['en', 'ja']) {
    // XAML reads a line break in a string as a space unless told to keep it.
    it(`are kept in ${language}`, () => {
      const strings = fs.readFileSync(path.join(resources, `Strings.${language}.xaml`), 'utf8');
      const broken = [...strings.matchAll(/<system:String x:Key="([^"]+)"([^>]*)>([^<]*)<\/system:String>/g)]
        .filter(([, , , text]) => /&#(?:10|13|x0*[ad]);|\n/i.test(text));
      assert.ok(broken.some(([, key]) => key === 'SettingsImportPreviewFormat'));
      assert.deepEqual(broken.filter(([, , attributes]) => !attributes.includes('xml:space="preserve"')).map(([, key]) => key), []);
    });
  }
});
