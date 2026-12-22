/**
 * UTF-8 byte length of `str`, stopping early once it exceeds `limit` so we never allocate a
 * byte array just to measure (important for a Worker handling untrusted model output).
 */
function measureUtf8(str: string, limit: number): number {
  let bytes = 0;
  for (let index = 0; index < str.length; index += 1) {
    const code = str.charCodeAt(index);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      // A high surrogate is one 4-byte point only when paired with the next low surrogate;
      // an unpaired high surrogate is a 3-byte replacement char, matching TextEncoder.
      const next = index + 1 < str.length ? str.charCodeAt(index + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else bytes += 3;
    } else bytes += 3;
    if (bytes > limit) return bytes;
  }
  return bytes;
}

/** UTF-8 byte length of a string, matching `new TextEncoder().encode(text).byteLength`. */
export function utf8ByteLength(text: string): number {
  return measureUtf8(text, Number.POSITIVE_INFINITY);
}

/** Whether the UTF-8 byte length of `str` exceeds `limit`, with an early exit. */
export function utf8ByteLengthExceeds(str: string, limit: number): boolean {
  return measureUtf8(str, limit) > limit;
}
