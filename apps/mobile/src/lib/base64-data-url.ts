/** Maximum decoded size allowed for inline `data:` attachment data. */
export const MAX_INLINE_DATA_URL_BYTES = 200 * 1024 * 1024;
/** Bounded header window inspected for a tolerant `data:<mime>;base64,` prefix. */
const DATA_URL_HEADER_INSPECTION_LIMIT = 512;

function dataUrlBodyStart(url: string, mime: string): number | undefined {
  const prefixLength = 5 + mime.length + 8;
  if (prefixLength <= DATA_URL_HEADER_INSPECTION_LIMIT) {
    const prefix = `data:${mime};base64,`;
    if (url.startsWith(prefix)) {
      return prefix.length;
    }
  }
  const header = url.slice(0, DATA_URL_HEADER_INSPECTION_LIMIT);
  const match = /^data:[^;]+;base64,/.exec(header);
  return match ? match[0].length : undefined;
}

function decodedBase64ByteLengthFrom(url: string, start: number): number {
  const bodyLength = Math.max(0, url.length - start);
  let padding = 0;
  if (url.endsWith('==')) {
    padding = 2;
  } else if (url.endsWith('=')) {
    padding = 1;
  }
  return Math.max(0, Math.floor((bodyLength * 3) / 4) - padding);
}

/** Size of a `data:` URL without slicing its base64 body. */
export function estimateDataUrlByteLength(url: string, mime: string): number {
  const start = dataUrlBodyStart(url, mime);
  return start === undefined ? url.length : decodedBase64ByteLengthFrom(url, start);
}

/** Decoded byte count of a base64 body, from its length and padding. */
export function base64DecodedByteLength(encoded: string): number {
  let padding = 0;
  if (encoded.endsWith('==')) {
    padding = 2;
  } else if (encoded.endsWith('=')) {
    padding = 1;
  }
  return Math.floor((encoded.length * 3) / 4) - padding;
}

/**
 * Strip the `data:<mime>;base64,` prefix from a data URL. Returns undefined
 * when the value is not a base64 data URL for the given mime.
 */
export function stripDataUrlBase64Prefix(dataUrl: string, mime: string): string | undefined {
  const prefix = `data:${mime};base64,`;
  if (!dataUrl.startsWith(prefix)) {
    // Tolerant fallback: any data URL with a base64 body.
    const generic = /^data:[^;]+;base64,/;
    const match = generic.exec(dataUrl);
    if (!match) {
      return undefined;
    }
    return dataUrl.slice(match[0].length);
  }
  return dataUrl.slice(prefix.length);
}
