/**
 * The UTF-8 byte length of `text`, matching `TextEncoder.encode(text).byteLength` without
 * allocating the encoded buffer. Unpaired surrogates count as the three-byte replacement
 * character, as they do in `TextEncoder`. Stops counting once the total exceeds `maxBytes`.
 */
export function utf8ByteLength(text: string, maxBytes = Infinity): number {
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = index + 1 < text.length ? text.charCodeAt(index + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
    if (bytes > maxBytes) return bytes;
  }
  return bytes;
}

/** Whether the UTF-8 encoding of `value` fits within `maxBytes`. */
export function utf8ByteLengthWithin(value: string, maxBytes: number): boolean {
  return utf8ByteLength(value, maxBytes) <= maxBytes;
}
