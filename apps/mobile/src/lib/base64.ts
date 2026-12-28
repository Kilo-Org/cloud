const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** ASCII char codes for the standard alphabet, indexed by the 6-bit value. */
const ALPHABET_CODES = Uint8Array.from(ALPHABET, character => character.codePointAt(0) ?? 0);
const PADDING_CODE = '='.codePointAt(0) ?? 0;

/**
 * Flush the accumulated char codes in bounded slices. Passing more arguments
 * than a runtime's call-argument limit to `String.fromCodePoint` throws, so the
 * encoder folds chunks of a few thousand code units instead of one huge call.
 */
const CHUNK_SIZE = 8192;

/**
 * Base64-encode `bytes` for a consumer that takes the standard alphabet and
 * padding: the config archive the server decodes and the terminal module's
 * input. Neither `btoa` nor `Buffer` is guaranteed on every runtime the app
 * runs on, so the encoding lives here instead of at each call site.
 */
export function encodeBase64(bytes: Uint8Array): string {
  const length = bytes.length;
  if (length === 0) {
    return '';
  }

  const parts: string[] = [];
  const chunk: number[] = [];
  for (let index = 0; index < length; index += 3) {
    const first = bytes[index] ?? 0;
    const hasSecond = index + 1 < length;
    const hasThird = index + 2 < length;
    const second = hasSecond ? (bytes[index + 1] ?? 0) : 0;
    const third = hasThird ? (bytes[index + 2] ?? 0) : 0;

    const firstSix = Math.floor(first / 4);
    const secondSix = (first % 4) * 16 + Math.floor(second / 16);
    const thirdSix = (second % 16) * 4 + Math.floor(third / 64);
    const fourthSix = third % 64;

    chunk.push(
      ALPHABET_CODES[firstSix] ?? PADDING_CODE,
      ALPHABET_CODES[secondSix] ?? PADDING_CODE,
      hasSecond ? (ALPHABET_CODES[thirdSix] ?? PADDING_CODE) : PADDING_CODE,
      hasThird ? (ALPHABET_CODES[fourthSix] ?? PADDING_CODE) : PADDING_CODE
    );
    if (chunk.length >= CHUNK_SIZE) {
      parts.push(String.fromCodePoint(...chunk));
      chunk.length = 0;
    }
  }
  if (chunk.length > 0) {
    parts.push(String.fromCodePoint(...chunk));
  }
  return parts.join('');
}
