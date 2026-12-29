'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { describe, it } = require('node:test');

const file = path.join(__dirname, '..', '..', 'public', 'js', 'ai-inline-format.js');
const raw = fs.readFileSync(file, 'utf8');
const context = { String, RegExp };
vm.createContext(context);
vm.runInContext(
  `${raw.replace(/^export\s+\{[^}]*\};?\s*$/gm, '')}\nglobalThis.inlineSegments = inlineSegments;\nglobalThis.renderInlineFormatted = renderInlineFormatted;`,
  context,
);
const { inlineSegments, renderInlineFormatted } = context;
const plain = value => JSON.parse(JSON.stringify(value));

// Just enough of a document to see which nodes are built.
function fakeElement() {
  const doc = {
    createTextNode: text => ({ kind: 'text', text }),
    createElement: tag => ({ kind: tag, textContent: '' }),
  };
  return {
    ownerDocument: doc,
    children: [],
    replaceChildren(...nodes) { this.children = nodes; },
  };
}

describe('AIの回答の中の数字を押せるようにする', () => {
  const element = () => ({
    ownerDocument: {
      createTextNode: text => text,
      createElement: tag => ({ tag, children: [], append(...nodes) { this.children.push(...nodes); }, addEventListener(_, fn) { this.click = fn; } }),
    },
    replaceChildren(...nodes) { this.children = nodes; },
  });
  const shape = node => (typeof node === 'string' ? node
    : node.tag === 'button' ? { button: node.textContent } : { strong: node.children.map(shape) });

  it('太字の中でも外でも、印の位置だけをボタンにし、ほかは文字のまま置く', () => {
    const target = element();
    const text = '<b>計</b> **48,210** 件と12件';
    const mark = part => ({ start: text.indexOf(part), end: text.indexOf(part) + part.length, className: 'n', title: 't', onClick() {} });
    renderInlineFormatted(target, text, [mark('48,210'), mark('12件')]);
    assert.deepEqual(plain(target.children.map(shape)),
      ['<b>計</b> ', { strong: [{ button: '48,210' }] }, ' 件と', { button: '12件' }]);
  });
});

describe('AIの回答の **太字** を太字で表示する', () => {
  it('**で囲んだ部分だけを太字にする', () => {
    assert.deepEqual(plain(inlineSegments('今週は、**通信量は減った**一方、**warn 62**です。')), [
      { bold: false, text: '今週は、' },
      { bold: true, text: '通信量は減った' },
      { bold: false, text: '一方、' },
      { bold: true, text: 'warn 62' },
      { bold: false, text: 'です。' },
    ]);
  });

  it('閉じていない ** や空の **** はそのまま残す', () => {
    assert.deepEqual(plain(inlineSegments('a ** b')), [{ bold: false, text: 'a ** b' }]);
    assert.deepEqual(plain(inlineSegments('x****y')), [{ bold: false, text: 'x****y' }]);
    assert.deepEqual(plain(inlineSegments('**行を\nまたがない**')), [{ bold: false, text: '**行を\nまたがない**' }]);
    assert.deepEqual(plain(inlineSegments('')), [{ bold: false, text: '' }]);
  });

  it('端末名などに含まれるHTMLは文字のまま表示し、要素にしない', () => {
    const element = fakeElement();
    renderInlineFormatted(element, '**<img src=x onerror=alert(1)>** と <b>raw</b>');
    assert.deepEqual(plain(element.children), [
      { kind: 'strong', textContent: '<img src=x onerror=alert(1)>' },
      { kind: 'text', text: ' と <b>raw</b>' },
    ]);
  });

  it('innerHTMLを使わない', () => {
    assert.doesNotMatch(raw, /innerHTML|insertAdjacentHTML|outerHTML/);
  });
});
