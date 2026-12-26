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
    const nextCode = cut < raw.length ? raw.charCodeAt(cut) : -1;
    const nextIsLowSurrogate =
      (nextCode >= 0xdc00 && nextCode <= 0xdfff) ||
      (cut + 6 <= raw.length && /^\\u[dD][c-fC-F][0-9a-fA-F]{2}$/.test(raw.slice(cut, cut + 6)));
    if (nextIsLowSurrogate) {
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
    }
    if (cut === prev) break;
  }
  return cut;
}

const SAFE_DELIMITER_CHAR_PATTERN = /[ ,;)\]}<>&?#=:]/;
const WORKSPACE_ROOT_START_PATTERN = /(?:\\?\/|\\u002f|%2f)workspace(?:\\?\/|\\u002f|%2f)/gi;
const ROOT_BREAK_PATTERN = /\s|\\[nrt"]|\\u0000/i;

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

interface CollectedRootGuard {
  pattern: RegExp;
  maxEncodedLength: number;
}

function buildCollectedRootGuard(directories: readonly string[]): CollectedRootGuard | null {
  const nonWorkspaceRoots = new Set<string>();
  let maxEncodedLength = 64;
  for (const dir of directories) {
    if (/^\/workspace\//i.test(dir)) continue;
    // Use regex on the original string (never `.toLowerCase().indexOf`) so
    // Unicode case-folding length changes (e.g. `İ`) never shift slice offsets.
    const sepMatch = /\/worktrees\//i.exec(dir);
    if (!sepMatch || sepMatch.index <= 0) continue;
    // Match plain `/`, JSON-escaped `\/`, unicode-escaped `\u002f`, or percent-encoded `%2f`,
    // and accept both literal and percent-encoded spellings of each segment (e.g. `My%20Pro`, `%C4%B0`).
    const segments = dir.split('/');
    let encodedLen = (segments.length - 1) * 6;
    const segmentPatterns = segments.map(segment => {
      // Surrogate-safe percent-encoding so lone UTF-16 surrogates in metadata never throw URIError.
      const encodedSegment = segment.replace(/[^\p{Cs}]+/gu, run => encodeURIComponent(run));
      encodedLen += Math.max(segment.length, encodedSegment.length);
      if (encodedSegment === segment) return escapeRegexLiteral(segment);
      return `(?:${escapeRegexLiteral(segment)}|${escapeRegexLiteral(encodedSegment)})`;
    });
    nonWorkspaceRoots.add(segmentPatterns.join(String.raw`(?:\\?\/|\\u002f|%2f)`));
    if (encodedLen > maxEncodedLength) maxEncodedLength = encodedLen;
  }
  if (nonWorkspaceRoots.size === 0) return null;
  return {
    pattern: new RegExp([...nonWorkspaceRoots].join('|'), 'gi'),
    maxEncodedLength,
  };
}

function findCollectedSpanStart(
  raw: string,
  cut: number,
  collectedGuard: CollectedRootGuard | null
): number {
  if (collectedGuard === null || cut <= 0) return -1;
  const scanStart = Math.max(
    0,
    cut - Math.max(STREAM_RAW_CARRY_CHARS, collectedGuard.maxEncodedLength)
  );
  const scanEnd = Math.min(raw.length, cut + collectedGuard.maxEncodedLength);
  const windowText = raw.slice(scanStart, scanEnd);
  let collectedSpanStart = -1;
  collectedGuard.pattern.lastIndex = 0;
  let match = collectedGuard.pattern.exec(windowText);
  while (match !== null) {
    const absStart = scanStart + match.index;
    const absEnd = absStart + match[0].length;
    if (absStart < cut && absEnd > cut) {
      if (collectedSpanStart === -1 || absStart < collectedSpanStart) {
        collectedSpanStart = absStart;
      }
    }
    match = collectedGuard.pattern.exec(windowText);
  }
  return collectedSpanStart;
}

function avoidSpanningWorkspaceRoot(
  raw: string,
  cut: number,
  collectedGuard: CollectedRootGuard | null
): number {
  const safeCut = stepBeforeEscapeAndSurrogate(raw, cut);
  if (safeCut <= 0) return 0;

  // 1. Check exact collected non-`/workspace` worktree directories first.
  // Checking `>= 0` (not `> 0`) ensures a collected root starting at buffer
  // index 0 returns 0 so `findSafeJsonStringCut` skips inner space cuts instead
  // of splitting the root.
  const collectedSpanStart = findCollectedSpanStart(raw, safeCut, collectedGuard);
  if (collectedSpanStart >= 0) {
    return stepBeforeEscapeAndSurrogate(raw, collectedSpanStart);
  }

  // 2. Guard `/workspace/` roots (plain, `\/`, `\u002f`, `%2f`).
  const scanStart = Math.max(0, safeCut - STREAM_RAW_CARRY_CHARS);
  const scanWindow = raw.slice(scanStart, Math.min(raw.length, safeCut + 64));
  let spanningStart = -1;
  WORKSPACE_ROOT_START_PATTERN.lastIndex = 0;
  let match = WORKSPACE_ROOT_START_PATTERN.exec(scanWindow);
  while (match !== null) {
    const absStart = scanStart + match.index;
    if (absStart < safeCut && !ROOT_BREAK_PATTERN.test(raw.slice(absStart, safeCut))) {
      if (absStart > spanningStart) {
        spanningStart = absStart;
      }
    }
    match = WORKSPACE_ROOT_START_PATTERN.exec(scanWindow);
  }

  if (spanningStart > 0) {
    // Rewind up to MAX_LEFT_CONTEXT_REWIND_CHARS to the start of the enclosing
    // path token so local prefixes (e.g. `/Users/alice` before `/workspace/...`)
    // stay intact, while guaranteeing forward progress on long delimiter-free runs.
    const rewindFloor = Math.max(0, spanningStart - MAX_LEFT_CONTEXT_REWIND_CHARS);
    let tokenStart = spanningStart;
    let foundBoundary = false;
    while (tokenStart > rewindFloor) {
      if (
        /[\s"'`<>&?#=,;:()[\]{}]/.test(raw[tokenStart - 1] ?? '') ||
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
    let chosen = foundBoundary && tokenStart > 0 ? tokenStart : spanningStart;
    // Re-check collected roots on `chosen` so rewinding from an inner `/workspace/`
    // segment to a space inside `/Users/alice/My Pro/workspace/.../worktrees/...`
    // moves all the way before the collected root instead of splitting it.
    const recheck = findCollectedSpanStart(raw, chosen, collectedGuard);
    if (recheck >= 0) chosen = recheck;
    return stepBeforeEscapeAndSurrogate(raw, chosen);
  }
  return safeCut;
}

function findSafeJsonStringCut(
  raw: string,
  maxCut: number,
  collectedGuard: CollectedRootGuard | null
): number {
  const limit = Math.min(maxCut, raw.length);
  for (let i = limit; i >= 1; i -= 1) {
    const ch = raw[i - 1];
    if (
      ch !== undefined &&
      SAFE_DELIMITER_CHAR_PATTERN.test(ch) &&
      countPrecedingBackslashes(raw, i - 1) % 2 === 0 &&
      !isInsideUnicodeEscape(raw, i)
    ) {
      const safe = avoidSpanningWorkspaceRoot(raw, i, collectedGuard);
      if (safe > 0) return safe;
    }
    if (
      i >= 2 &&
      raw[i - 2] === '\\' &&
      (ch === 'n' || ch === 'r' || ch === 't' || ch === '"') &&
      countPrecedingBackslashes(raw, i - 2) % 2 === 0
    ) {
      const safe = avoidSpanningWorkspaceRoot(raw, i, collectedGuard);
      if (safe > 0) return safe;
    }
    if (
      i >= 6 &&
      raw.slice(i - 6, i).toLowerCase() === '\\u0000' &&
      countPrecedingBackslashes(raw, i - 6) % 2 === 0
    ) {
      const safe = avoidSpanningWorkspaceRoot(raw, i, collectedGuard);
      if (safe > 0) return safe;
    }
  }
  return avoidSpanningWorkspaceRoot(raw, limit, collectedGuard);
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
  collectedDirectories?: readonly string[];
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
  const collectedGuard = options.collectedDirectories
    ? buildCollectedRootGuard(options.collectedDirectories)
    : null;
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
    const cut = findSafeJsonStringCut(stringBuf, maxCut, collectedGuard);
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
  replace: (text: string) => string,
  collectedDirectories?: readonly string[]
): Promise<void> {
  await pipeProjectedJsonByteStream(
    obj.body,
    chunk => controller.enqueue(chunk),
    encoder,
    replace,
    { collectedDirectories }
  );
}
