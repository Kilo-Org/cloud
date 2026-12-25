const STREAM_STRING_FLUSH_THRESHOLD_CHARS = 65_536;
const STREAM_RAW_CARRY_CHARS = 2048;
const MAX_LEFT_CONTEXT_REWIND_CHARS = 256;

function countPrecedingBackslashes(raw: string, index: number): number {
  let count = 0;
  for (let i = index - 1; i >= 0 && raw[i] === '\\'; i -= 1) {
    count += 1;
  }
  return count;
}

function isInsideUnicodeEscape(raw: string, index: number): boolean {
  const start = Math.max(0, index - 5);
  for (let pos = index - 1; pos >= start; pos -= 1) {
    if (
      raw[pos] === '\\' &&
      raw[pos + 1] === 'u' &&
      countPrecedingBackslashes(raw, pos) % 2 === 0 &&
      index - pos < 6
    ) {
      return true;
    }
  }
  return false;
}

function stepBeforeEscapeAndSurrogate(raw: string, index: number): number {
  let cut = index;
  while (cut > 0) {
    const prev = cut;
    if (countPrecedingBackslashes(raw, cut) % 2 === 1) {
      cut -= 1;
      continue;
    }
    if (isInsideUnicodeEscape(raw, cut)) {
      const start = Math.max(0, cut - 5);
      for (let pos = cut - 1; pos >= start; pos -= 1) {
        if (
          raw[pos] === '\\' &&
          raw[pos + 1] === 'u' &&
          countPrecedingBackslashes(raw, pos) % 2 === 0
        ) {
          cut = pos;
          break;
        }
      }
      continue;
    }
    const lastCode = raw.charCodeAt(cut - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      cut -= 1;
      continue;
    }
    if (
      cut >= 6 &&
      /^\\u[dD][89abAB][0-9a-fA-F]{2}$/.test(raw.slice(cut - 6, cut)) &&
      countPrecedingBackslashes(raw, cut - 6) % 2 === 0
    ) {
      cut -= 6;
      continue;
    }
    if (cut === prev) break;
  }
  return cut;
}

const SAFE_DELIMITER_CHAR_PATTERN = /[ ,;)\]}<>&?#=:]/;
const POTENTIAL_ROOT_START_PATTERN = /(?:\\?\/|%2f)workspace(?:\\?\/|%2f)/gi;
const ROOT_BREAK_PATTERN = /\s|\\[nrt"]|\\u0000/i;

function avoidSpanningWorkspaceRoot(raw: string, cut: number): number {
  const safeCut = stepBeforeEscapeAndSurrogate(raw, cut);
  if (safeCut <= 0) return 0;
  const scanStart = Math.max(0, safeCut - STREAM_RAW_CARRY_CHARS);
  const scanWindow = raw.slice(scanStart, Math.min(raw.length, safeCut + 64));
  let lastSpanningStart = -1;
  POTENTIAL_ROOT_START_PATTERN.lastIndex = 0;
  let match = POTENTIAL_ROOT_START_PATTERN.exec(scanWindow);
  while (match !== null) {
    const absStart = scanStart + match.index;
    if (absStart < safeCut && !ROOT_BREAK_PATTERN.test(raw.slice(absStart, safeCut))) {
      lastSpanningStart = absStart;
    }
    match = POTENTIAL_ROOT_START_PATTERN.exec(scanWindow);
  }
  if (lastSpanningStart > 0) {
    // Rewind up to MAX_LEFT_CONTEXT_REWIND_CHARS to the start of the enclosing
    // path token so local prefixes (e.g. `/Users/alice` before `/workspace/...`)
    // stay intact, while guaranteeing forward progress on long delimiter-free runs.
    const rewindFloor = Math.max(0, lastSpanningStart - MAX_LEFT_CONTEXT_REWIND_CHARS);
    let tokenStart = lastSpanningStart;
    let foundBoundary = false;
    while (tokenStart > rewindFloor) {
      if (
        /[\s"'`<>&?#=,;:([{]/.test(raw[tokenStart - 1] ?? '') ||
        (tokenStart >= 2 &&
          raw[tokenStart - 2] === '\\' &&
          (raw[tokenStart - 1] === 'n' ||
            raw[tokenStart - 1] === 'r' ||
            raw[tokenStart - 1] === 't' ||
            raw[tokenStart - 1] === '"') &&
          countPrecedingBackslashes(raw, tokenStart - 2) % 2 === 0)
      ) {
        foundBoundary = true;
        break;
      }
      tokenStart -= 1;
    }
    const chosen = foundBoundary && tokenStart > 0 ? tokenStart : lastSpanningStart;
    return stepBeforeEscapeAndSurrogate(raw, chosen);
  }
  return safeCut;
}

function findSafeJsonStringCut(raw: string, maxCut: number): number {
  const limit = Math.min(maxCut, raw.length);
  for (let i = limit; i >= 1; i -= 1) {
    const ch = raw[i - 1];
    if (
      ch !== undefined &&
      SAFE_DELIMITER_CHAR_PATTERN.test(ch) &&
      countPrecedingBackslashes(raw, i - 1) % 2 === 0 &&
      !isInsideUnicodeEscape(raw, i)
    ) {
      const safe = avoidSpanningWorkspaceRoot(raw, i);
      if (safe > 0) return safe;
    }
    if (
      i >= 2 &&
      raw[i - 2] === '\\' &&
      (ch === 'n' || ch === 'r' || ch === 't' || ch === '"') &&
      countPrecedingBackslashes(raw, i - 2) % 2 === 0
    ) {
      const safe = avoidSpanningWorkspaceRoot(raw, i);
      if (safe > 0) return safe;
    }
    if (
      i >= 6 &&
      raw.slice(i - 6, i).toLowerCase() === '\\u0000' &&
      countPrecedingBackslashes(raw, i - 6) % 2 === 0
    ) {
      const safe = avoidSpanningWorkspaceRoot(raw, i);
      if (safe > 0) return safe;
    }
  }
  return avoidSpanningWorkspaceRoot(raw, limit);
}

function projectJsonStringSegment(rawSegment: string, replace: (text: string) => string): string {
  if (rawSegment.length === 0) return '';
  let decoded: string;
  try {
    decoded = JSON.parse(`"${rawSegment}"`) as string;
  } catch {
    return JSON.stringify(replace(rawSegment)).slice(1, -1);
  }
  const projected = replace(decoded);
  if (projected === decoded) return rawSegment;
  return JSON.stringify(projected).slice(1, -1);
}

export interface ProjectJsonStreamOptions {
  flushThresholdChars?: number;
  carryChars?: number;
}

/**
 * Projects JSON string literals inside a UTF-8 byte stream in bounded memory.
 *
 * Raw unprojected carry is retained across chunk boundaries so paths split
 * across chunks are never partially rewritten, every projected string segment
 * is decoded with `JSON.parse` and re-encoded with `JSON.stringify`, and
 * boundaries never split JSON escapes or UTF-16 surrogate pairs.
 */
export async function pipeProjectedJsonByteStream(
  body: { getReader(): ReadableStreamDefaultReader<Uint8Array> },
  emit: (chunk: Uint8Array) => void,
  encoder: TextEncoder,
  replace: (text: string) => string,
  options: ProjectJsonStreamOptions = {}
): Promise<void> {
  const flushThreshold = options.flushThresholdChars ?? STREAM_STRING_FLUSH_THRESHOLD_CHARS;
  const carryChars = options.carryChars ?? STREAM_RAW_CARRY_CHARS;
  const reader = body.getReader();
  const decoder = new TextDecoder();

  let inString = false;
  let escaped = false;
  let stringBuf = '';
  let completed = false;

  const flushStringIfLarge = () => {
    if (stringBuf.length < flushThreshold) return;
    const maxCut = stringBuf.length - carryChars;
    if (maxCut <= 0) return;
    const cut = findSafeJsonStringCut(stringBuf, maxCut);
    if (cut <= 0) return;
    const prefix = stringBuf.slice(0, cut);
    stringBuf = stringBuf.slice(cut);
    emit(encoder.encode(projectJsonStringSegment(prefix, replace)));
  };

  const processText = (text: string) => {
    if (text.length === 0) return;
    let out = '';
    let i = 0;
    while (i < text.length) {
      if (!inString) {
        const quote = text.indexOf('"', i);
        if (quote === -1) {
          out += text.slice(i);
          break;
        }
        out += text.slice(i, quote + 1);
        inString = true;
        escaped = false;
        i = quote + 1;
        continue;
      }

      // Inside a JSON string literal: scan until closing unescaped quote.
      const start = i;
      let closedAt = -1;
      while (i < text.length) {
        const ch = text[i];
        if (escaped) {
          escaped = false;
          i += 1;
          continue;
        }
        if (ch === '\\') {
          escaped = true;
          i += 1;
          continue;
        }
        if (ch === '"') {
          closedAt = i;
          break;
        }
        i += 1;
      }

      if (closedAt === -1) {
        stringBuf += text.slice(start);
        if (out.length > 0) {
          emit(encoder.encode(out));
          out = '';
        }
        flushStringIfLarge();
        break;
      }

      stringBuf += text.slice(start, closedAt);
      const projected = projectJsonStringSegment(stringBuf, replace);
      stringBuf = '';
      inString = false;
      escaped = false;
      out += `${projected}"`;
      i = closedAt + 1;
    }

    if (out.length > 0) {
      emit(encoder.encode(out));
    }
  };

  try {
    while (true) {
      const result: ReadableStreamReadResult<Uint8Array> = await reader.read();
      if (result.done) {
        completed = true;
        break;
      }
      processText(decoder.decode(result.value, { stream: true }));
    }
    processText(decoder.decode());
    if (stringBuf.length > 0) {
      emit(encoder.encode(projectJsonStringSegment(stringBuf, replace)));
      stringBuf = '';
    }
  } finally {
    if (!completed) {
      await reader.cancel().catch(() => {});
    }
    reader.releaseLock();
  }
}

export async function enqueueProjectedR2Stream(
  controller: ReadableStreamDefaultController<Uint8Array>,
  obj: R2ObjectBody,
  encoder: TextEncoder,
  replace: (text: string) => string
): Promise<void> {
  await pipeProjectedJsonByteStream(obj.body, chunk => controller.enqueue(chunk), encoder, replace);
}
