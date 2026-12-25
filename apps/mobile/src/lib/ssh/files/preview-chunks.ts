/** The most lines a single preview chunk may span. */
export const PREVIEW_CHUNK_MAX_LINES = 100;
/** The most UTF-16 code units a single preview chunk may hold. */
export const PREVIEW_CHUNK_MAX_CHARS = 4096;

/** The highest Unicode code point encoded in a single UTF-16 code unit. */
const MAX_BMP_CODE_POINT = 65_535;

function splitsSurrogatePair(text: string, index: number): boolean {
  const codePoint = text.codePointAt(index);
  return codePoint !== undefined && codePoint > MAX_BMP_CODE_POINT;
}

/**
 * Split one over-long line into pieces capped at `PREVIEW_CHUNK_MAX_CHARS`,
 * backing the cut off one unit when it would land inside a surrogate pair.
 */
function splitLongLine(line: string, chunks: string[]): void {
  let start = 0;
  while (line.length - start > PREVIEW_CHUNK_MAX_CHARS) {
    let end = start + PREVIEW_CHUNK_MAX_CHARS;
    if (splitsSurrogatePair(line, end - 1)) {
      end -= 1;
    }
    if (end === start) {
      // A single surrogate pair wider than the cap cannot be split; keep it whole.
      end = start + PREVIEW_CHUNK_MAX_CHARS;
    }
    chunks.push(line.slice(start, end));
    start = end;
  }
  if (start < line.length) {
    chunks.push(line.slice(start));
  }
}

/**
 * Split decoded file preview text into bounded chunks for a virtualized list.
 * Every chunk holds at most `PREVIEW_CHUNK_MAX_LINES` lines and at most
 * `PREVIEW_CHUNK_MAX_CHARS` UTF-16 code units, never cuts a surrogate pair,
 * and the chunks concatenate back to the exact input text.
 */
export function chunkPreviewText(text: string): string[] {
  if (text.length === 0) {
    return [];
  }

  const chunks: string[] = [];
  let current = '';
  let currentLines = 0;

  let start = 0;
  while (start < text.length) {
    const newline = text.indexOf('\n', start);
    const end = newline === -1 ? text.length : newline + 1;
    const line = text.slice(start, end);
    start = end;

    if (line.length > PREVIEW_CHUNK_MAX_CHARS) {
      if (current.length > 0) {
        chunks.push(current);
        current = '';
        currentLines = 0;
      }
      splitLongLine(line, chunks);
    } else {
      if (
        current.length > 0 &&
        (currentLines >= PREVIEW_CHUNK_MAX_LINES ||
          current.length + line.length > PREVIEW_CHUNK_MAX_CHARS)
      ) {
        chunks.push(current);
        current = '';
        currentLines = 0;
      }
      current += line;
      currentLines += 1;
    }
  }

  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks;
}
