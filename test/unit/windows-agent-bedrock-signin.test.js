'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..', '..');
const ui = 'apps/agent-windows/src/EgressView.Agent.Ui/';
const read = file => fs.readFileSync(path.join(root, ui, file), 'utf8');
const bedrock = read('MainWindow.Bedrock.cs');
const window = read('MainWindow.xaml.cs');
const ai = read('MainWindow.Ai.cs');
const xaml = read('MainWindow.xaml');

describe('Windows Agent: AWSのサインインが切れたとき', () => {
  it('インサイトのタブでサインインし直せる', () => {
    assert.match(xaml, /x:Name="AiBedrockSignInPanel"/);
    assert.match(xaml, /Click="AiBedrockSignIn_Click"/);
    assert.match(window, /private async Task RefreshInsightsAsync\(\)\s*\{\s*_ = CheckBedrockSignInAsync\(\);/);
    for (const lang of ['en', 'ja']) {
      const strings = read(`Resources/Strings.${lang}.xaml`);
      for (const key of ['AiBedrockSignInEnded', 'AiBedrockSignInPrivacy', 'AiBedrockSignedInAgain', 'AiBedrockFinishInSettings']) {
        assert.match(strings, new RegExp(`x:Key="${key}"`), `${lang}: ${key}`);
      }
    }
  });

  it('切れてもサインアウトせず、Bedrockはオフにならない', () => {
    const handler = bedrock.match(/private void HandleBedrockSetupFailure\(AwsException error\)\s*\{[^}]*\}/);
    assert.ok(handler, 'HandleBedrockSetupFailure not found');
    assert.doesNotMatch(handler[0], /SignOutOfAws|SetAiEnabled/);
    assert.match(handler[0], /MarkBedrockSignInEnded\(\)/);
    assert.match(ai, /AwsException \{ Kind: AwsFailureKind\.SignInRequired \}\) MarkBedrockSignInEnded\(\)/);
  });

  it('送信への同意がある場合だけ、サインインし直した後に接続を確かめる', () => {
    assert.match(bedrock, /else if \(!AgentSettings\.AiCloudConsent\(provider\) \|\| model\.Length == 0\)/);
    assert.match(bedrock, /private bool BedrockNeedsSignIn =>[^;]*AgentSettings\.AiCloudConsent\(/);
    // Signing out withdraws the agreement, so the tab does not offer to sign back in.
    assert.match(bedrock, /BedrockSignOutFailed[^\n]*\n[\s\S]{0,200}SetAiCloudConsent\(nameof\(AiProviderKind\.Bedrock\), false\)/);
  });
});
