// ─── Threat tag in the reader's language ──────────────────────────────────────
import { t } from './i18n.js?v=__ASSET_VERSION__';

// The notes the Hub writes at the end of a tag (src/threat-tag.js), and the
// Japanese ones it wrote until 2026-12-31, which older rows still hold.
const NOTES = [
  ['legitimate service — check the URL path', 'threat.note.shared'],
  ['正規サービス — 要パス確認', 'threat.note.shared'],
  ['正規サービス上 — 要パス確認', 'threat.note.shared'],
  ['compromised legitimate site', 'threat.note.compromised'],
  ['改ざんされた正規サイト', 'threat.note.compromised'],
];

export function threatTagText(tag) {
  if (typeof tag !== 'string') return tag;
  const note = NOTES.find(([words]) => tag.endsWith(` (${words})`));
  return note ? `${tag.slice(0, -(note[0].length + 2))}(${t(note[1])})` : tag;
}
