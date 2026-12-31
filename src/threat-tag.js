'use strict';

// Why a listed destination is only a weak match, written at the end of a
// threat tag. The feeds' own words are English, and so is the note: the tag is
// stored, compared, exported and handed to every Agent, whatever language its
// reader uses. The screens and Slack put the note into the reader's language.
//
// Until 2026-12-31 the note itself was Japanese, so a Hub used in English
// showed "正規サービス — 要パス確認", and rows written before then still hold it.
const NOTES = {
  shared: {
    en: 'legitimate service — check the URL path',
    ja: '正規サービス — 要パス確認',
    written: ['正規サービス — 要パス確認', '正規サービス上 — 要パス確認'],
  },
  compromised: {
    en: 'compromised legitimate site',
    ja: '改ざんされた正規サイト',
    written: ['改ざんされた正規サイト'],
  },
};

function withNote(tag, kind) {
  return kind ? `${tag} (${NOTES[kind].en})` : tag;
}

/** The tag with its note in `lang`; a tag without one comes back unchanged. */
function threatTagIn(lang, tag) {
  if (typeof tag !== 'string') return tag;
  for (const note of Object.values(NOTES)) {
    for (const words of [note.en, ...note.written]) {
      if (tag.endsWith(` (${words})`)) {
        return `${tag.slice(0, -(words.length + 2))}(${lang === 'ja' ? note.ja : note.en})`;
      }
    }
  }
  return tag;
}

/** The one spelling to store, compare and hand out. */
const canonicalThreatTag = tag => threatTagIn('en', tag);

module.exports = { withNote, threatTagIn, canonicalThreatTag };
