'use strict';

const AI_PRIOR_ANALYSIS_MAX_CHARS = 8_000;

// Output budget for one analysis or chat answer. Models that think before they
// answer (reasoning output) spend part of it before the first visible word;
// 2048 ran out before any text on Amazon Ergo, which returned an empty answer.
// A plain answer stops well short of this, so it only costs anything when a
// model needs the room. Kept within what a fast model writes inside the 90 s
// generation timeout.
const AI_MAX_OUTPUT_TOKENS = 16384;
// Many models cap output lower (4096, 8192). When a provider refuses the
// budget, the request is sent once more with the limit its error names, or
// with this one when the error names none.
const AI_FALLBACK_OUTPUT_TOKENS = 2048;

module.exports = { AI_PRIOR_ANALYSIS_MAX_CHARS, AI_MAX_OUTPUT_TOKENS, AI_FALLBACK_OUTPUT_TOKENS };
