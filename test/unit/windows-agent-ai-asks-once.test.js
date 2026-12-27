'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { describe, it } = require('node:test');

const uiRoot = path.join(__dirname, '..', '..', 'apps', 'agent-windows', 'src', 'EgressView.Agent.Ui');
const read = (...parts) => fs.readFileSync(path.join(uiRoot, ...parts), 'utf8');
const ai = read('MainWindow.Ai.cs');
const windowCode = read('MainWindow.xaml.cs');

describe('Windows Agent AI questions', () => {
  // Consent is given once, in Settings. Asking again at every question was
  // pressed through without reading.
  it('sends a question without a confirmation in between', () => {
    assert.doesNotMatch(ai, /MessageBox|ShowDialog/);
  });

  it('still needs the provider to be allowed in Settings', () => {
    assert.match(ai, /if \(!AgentSettings\.AiEnabled\(SelectedAiProvider\(\)\.ToString\(\)\)/);
    assert.match(windowCode, /provider != AiProviderKind\.Ollama && AiCloudConsent\.IsChecked != true/);
  });

  it('says beside the question who gets it and that it may cost', () => {
    assert.match(windowCode, /AiAskHint\.Text = .*Ollama/);
    for (const [language, cost] of [['en', /charges may apply/], ['ja', /料金がかかる場合/]]) {
      const strings = read('Resources', `Strings.${language}.xaml`);
      const hint = strings.match(/x:Key="AiConversationHintCloudFormat">([^<]*)</)?.[1] ?? '';
      assert.match(hint, /\{0\}/);
      assert.match(hint, cost);
      // Nothing may promise a confirmation that no longer comes.
      assert.doesNotMatch(strings, /after I confirm the question|until you confirm that question|質問ごとに確認/);
    }
  });
});
