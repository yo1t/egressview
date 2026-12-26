'use strict';

// Opening the records behind an AI answer (P3-219) must stay a local read of
// a fixed period: no second request to the AI, and no re-reading on a timer.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '../../apps/agent-macos');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const between = (text, from, to) => {
  const start = text.indexOf(from);
  assert.notEqual(start, -1, `missing: ${from}`);
  const end = text.indexOf(to, start + from.length);
  assert.notEqual(end, -1, `missing: ${to}`);
  return text.slice(start, end);
};
const model = read('Xcode/Host/AgentMainViewModel.swift');

describe('macOS Agent: AIの回答から記録を開く', () => {
  it('4つのAIすべてに同じ番号の指示を渡す', () => {
    for (const name of ['Ollama', 'OpenAI', 'Anthropic', 'Bedrock']) {
      assert.match(read(`Sources/EgressViewAgentCore/Agent${name}Client.swift`), /\\\(AgentAIEvidenceReader\.instruction\)/, name);
    }
  });

  it('4つのAIすべての回答を、番号を外して記録と一緒に保存する', () => {
    const controller = read('Xcode/Host/AgentOllamaController.swift');
    assert.equal(controller.match(/AgentAIEvidenceReader\.read\(reply\.text, question: cleanQuestion, context: snapshot\.context\)/g)?.length, 4);
    assert.equal(controller.match(/evidence: answer\.evidence/g)?.length, 4);
    assert.doesNotMatch(controller, /body: reply\.text/);
  });

  it('開くときにAIへ聞き直さない', () => {
    const open = between(read('Xcode/Host/AgentInsightPanel.swift'), 'private func open(_ item: AgentAIEvidence', 'private func messageRow');
    assert.doesNotMatch(open, /analyze|\.chat\(|Task/);
    assert.doesNotMatch(read('Sources/EgressViewAgentUI/AgentAIAnswerView.swift'), /URLSession|Client\(/);
  });

  it('終わった期間の通信ログは、時計や新しい通信で読み直さない', () => {
    assert.match(between(model, 'private func scheduleLiveLogRefresh()', 'liveFollowInterval'), /guard logEvidence == nil else \{ return \}/);
    assert.match(between(model, 'func refresh() {', 'requestRefresh'), /logEvidence != nil, logEvidenceFound != nil \{ return \}/);
  });

  it('別のタブや期間に移ったら絞り込みを終え、前の行を残さない', () => {
    assert.match(between(model, 'func adopt(', 'var changes'), /new\.tab != \.log \|\| new\.scale != scale \{ endLogEvidence\(\) \}/);
    assert.match(between(model, 'private func clearLogRows()', 'private func endLogEvidence'), /rowsRevision \+= 1/);
  });
});
