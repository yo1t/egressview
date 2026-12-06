'use strict';

const AI_PRIOR_ANALYSIS_MAX_CHARS = 8_000;

// Output budget for one analysis or chat answer. Models that think before they
// answer (reasoning output) spend part of it before the first visible word;
// 2048 ran out before any text on Amazon Ergo, which returned an empty answer.
const AI_MAX_OUTPUT_TOKENS = 8192;
// Older models cap output lower (Claude 3 Haiku: 4096). When a provider
// refuses the larger budget, the request is sent once more with this one.
const AI_FALLBACK_OUTPUT_TOKENS = 2048;

module.exports = { AI_PRIOR_ANALYSIS_MAX_CHARS, AI_MAX_OUTPUT_TOKENS, AI_FALLBACK_OUTPUT_TOKENS };
