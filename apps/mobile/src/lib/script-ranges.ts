/**
 * The right-to-left script blocks the app ships: the Hebrew block and its
 * presentation forms, then Arabic, Arabic Supplement, Arabic Extended-B,
 * Arabic Extended-A, and the Arabic Presentation Forms-A and -B. The mono
 * family ships no glyph of either script, so any character in them means the
 * copy needs a font with its glyphs (see `withoutMonoFamily`).
 */
export const RTL_SCRIPT =
  /[\u0590-\u05FF\uFB1D-\uFB4F\u0600-\u06FF\u0750-\u077F\u0870-\u089F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;

/**
 * The joined script blocks whose letters connect or combine into one shape:
 * Arabic, Arabic Supplement, Arabic Extended-B, Arabic Extended-A and the two
 * Arabic Presentation Forms blocks; the Brahmic blocks from Devanagari through
 * Sinhala (U+0900-U+0DFF); Thai and Lao (U+0E00-U+0EFF); Myanmar
 * (U+1000-U+109F); and Khmer (U+1780-U+17FF). Hebrew joins nothing and stays
 * out of this class.
 */
export const JOINED_SCRIPT =
  /[\u0600-\u06FF\u0750-\u077F\u0870-\u089F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF\u0900-\u0DFF\u0E00-\u0EFF\u1000-\u109F\u1780-\u17FF]/;
