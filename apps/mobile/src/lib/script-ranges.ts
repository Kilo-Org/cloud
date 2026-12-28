const RTL_RANGES = String.raw`\u0590-\u05FF\uFB1D-\uFB4F\u0600-\u06FF\u0750-\u077F\u0870-\u089F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF`;
const JOINED_RANGES = String.raw`\u0600-\u06FF\u0750-\u077F\u0870-\u089F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF\u0900-\u0DFF\u0E00-\u0EFF\u1000-\u109F\u1780-\u17FF`;
const FULL_WIDTH_RANGES = String.raw`\u1100-\u115F\u2329\u232A\u2E80-\u3247\u3250-\u4DBF\u4E00-\uA4C6\uA960-\uA97C\uAC00-\uD7A3\uF900-\uFAFF\uFE10-\uFE19\uFE30-\uFE6B\uFF01-\uFF60\uFFE0-\uFFE6\u{1B000}-\u{1B001}\u{1F200}-\u{1F251}\u{20000}-\u{3FFFD}`;

/**
 * The right-to-left script blocks the app ships: the Hebrew block and its
 * presentation forms, then Arabic, Arabic Supplement, Arabic Extended-B,
 * Arabic Extended-A, and the Arabic Presentation Forms-A and -B. The mono
 * family ships no glyph of either script, so any character in them means the
 * copy needs a font with its glyphs (see `withoutMonoFamily`).
 */
export const RTL_SCRIPT = new RegExp(`[${RTL_RANGES}]`);

/**
 * The joined script blocks whose letters connect or combine into one shape:
 * Arabic, Arabic Supplement, Arabic Extended-B, Arabic Extended-A and the two
 * Arabic Presentation Forms blocks; the Brahmic blocks from Devanagari through
 * Sinhala (U+0900-U+0DFF); Thai and Lao (U+0E00-U+0EFF); Myanmar
 * (U+1000-U+109F); and Khmer (U+1780-U+17FF). Hebrew joins nothing and stays
 * out of this class.
 */
export const JOINED_SCRIPT = new RegExp(`[${JOINED_RANGES}]`);

/**
 * The scripts whose glyphs the mono family cannot draw, so copy holding them
 * renders in the system fallback font: every `RTL_SCRIPT` block and every
 * `JOINED_SCRIPT` block.
 */
const FALLBACK_SCRIPT = new RegExp(`[${RTL_RANGES}${JOINED_RANGES}]`);

/**
 * The code point ranges whose letters are right to left (bidi class R or AL):
 * Hebrew through Arabic Extended-A, the Hebrew and Arabic presentation forms,
 * and the two supplementary areas Unicode reserves for right-to-left scripts
 * (U+10800-U+10FFF, Cypriot Syllabary through Elymaic and Arabic Extended-C;
 * U+1E800-U+1EFFF, Mende Kikakui through the Arabic mathematical symbols).
 * Every letter in these ranges is R or AL, Cypriot, Lydian and Meroitic
 * included. Unlike `RTL_SCRIPT`, which lists the scripts the app has glyphs
 * for, this covers every right-to-left script content can arrive in — Syriac,
 * Thaana, NKo, Samaritan, Mandaic, Adlam. Only a letter is tested, so the few
 * neutral code points in these ranges never decide a direction.
 */
export const RTL_LETTER =
  /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF\u{10800}-\u{10FFF}\u{1E800}-\u{1EFFF}]/u;

/**
 * Characters the tab label's monospace stack draws one em wide: CJK
 * ideographs, Kana, Hangul and fullwidth forms/punctuation. A conservative
 * class — it only bounds the glyph advance, so a stray match over-estimates
 * the width and reserves a second line or leans on tail truncation rather than
 * leaving a mid-word break on screen. Ranges mirror the
 * `is-fullwidth-code-point` class.
 */
const FULL_WIDTH_CHARACTER = new RegExp(`[${FULL_WIDTH_RANGES}]`, 'u');

/** Whether a glyph renders in the system fallback font rather than the mono family. */
export function isFallbackScriptCharacter(character: string): boolean {
  return FALLBACK_SCRIPT.test(character);
}

/** Whether a glyph is a full-width character the mono stack draws one em wide. */
export function isFullWidthCharacter(character: string): boolean {
  return FULL_WIDTH_CHARACTER.test(character);
}
