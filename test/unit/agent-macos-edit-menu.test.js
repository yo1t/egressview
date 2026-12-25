'use strict';

const assert = require('node:assert/strict');
const { describe, it } = require('node:test');
const { readAgentSource } = require('../helpers/agent-macos-sources.js');

const delegate = readAgentSource('AgentAppDelegate.swift');

describe('コピーとペーストのキーが効く', () => {
  // The keys are looked up in the main menu. The app had none of them there,
  // so a question could be neither pasted nor copied (0.5.175 and before).
  it('編集メニューに標準の操作とキーがある', () => {
    assert.match(delegate, /mainMenu\.addItem\(editMenuItem\(\)\)/);
    for (const [action, key] of [
      ['#selector(NSText.cut(_:))', 'x'], ['#selector(NSText.copy(_:))', 'c'],
      ['#selector(NSText.paste(_:))', 'v'], ['#selector(NSText.selectAll(_:))', 'a'],
      ['Selector(("undo:"))', 'z'], ['Selector(("redo:"))', 'Z'],
    ]) {
      assert.ok(delegate.includes(`${action}, "${key}")`), action);
    }
  });

  it('送り先を決めず、入力中の欄に届く', () => {
    const menu = delegate.slice(delegate.indexOf('func editMenuItem'), delegate.indexOf('func refreshLocalization'));
    assert.doesNotMatch(menu, /target = self|[^M]item\(L\(/);
  });
});
