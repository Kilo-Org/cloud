/* oxlint-disable max-lines -- bounded terminal display normalization shares the terminal output semantics and cache in one module */
import { graphemePrefixWithin } from '@/lib/graphemes';

const CACHE_TTL_MS = 60_000;
const MAX_EXACT_CACHE_ENTRIES = 100;
const MAX_EXACT_CACHE_CHARS = 512 * 1024;
const MAX_PREFIX_CACHE_ENTRIES = 16;
const MAX_PREFIX_CACHE_CHARS = 512 * 1024;

type ExactCacheEntry = {
  value: string;
  chars: number;
  expiresAt: number;
};

type PrefixCacheEntry = {
  raw: string;
  normalized: string;
  chars: number;
  expiresAt: number;
};

const exactCache = new Map<string, ExactCacheEntry>();
let exactCacheChars = 0;
const prefixCache = new Map<string, PrefixCacheEntry>();
let prefixCacheChars = 0;

function stripAnsi(raw: string): string {
  // eslint-disable-next-line no-control-regex
  return raw.replaceAll(/\u001B\[[0-?]*[ -/]*[@-~]/g, '');
}

export function clearNormalizeTerminalOutputCache(): void {
  exactCache.clear();
  exactCacheChars = 0;
  prefixCache.clear();
  prefixCacheChars = 0;
}

function deleteExact(key: string): void {
  const entry = exactCache.get(key);
  if (!entry) {
    return;
  }
  exactCache.delete(key);
  exactCacheChars -= entry.chars;
}

function getExactCacheEntry(output: string, now: number): string | undefined {
  const entry = exactCache.get(output);
  if (!entry) {
    return undefined;
  }
  if (entry.expiresAt <= now) {
    deleteExact(output);
    return undefined;
  }
  exactCache.delete(output);
  exactCache.set(output, entry);
  return entry.value;
}

function setExactCacheEntry(output: string, value: string, now: number): void {
  const chars = output.length + value.length;
  if (chars > MAX_EXACT_CACHE_CHARS) {
    return;
  }
  deleteExact(output);
  exactCache.set(output, { value, chars, expiresAt: now + CACHE_TTL_MS });
  exactCacheChars += chars;
  while (exactCacheChars > MAX_EXACT_CACHE_CHARS || exactCache.size > MAX_EXACT_CACHE_ENTRIES) {
    const oldestKey = exactCache.keys().next().value;
    if (oldestKey === undefined) {
      break;
    }
    deleteExact(oldestKey);
  }
}

function deletePrefix(raw: string): void {
  const entry = prefixCache.get(raw);
  if (!entry) {
    return;
  }
  prefixCache.delete(raw);
  prefixCacheChars -= entry.chars;
}

function setPrefixCacheEntry(
  raw: string,
  normalized: string,
  now: number
): PrefixCacheEntry | undefined {
  const chars = raw.length + normalized.length;
  if (chars > MAX_PREFIX_CACHE_CHARS) {
    return undefined;
  }
  deletePrefix(raw);
  const entry: PrefixCacheEntry = { raw, normalized, chars, expiresAt: now + CACHE_TTL_MS };
  prefixCache.set(raw, entry);
  prefixCacheChars += chars;
  while (prefixCacheChars > MAX_PREFIX_CACHE_CHARS || prefixCache.size > MAX_PREFIX_CACHE_ENTRIES) {
    const oldestKey = prefixCache.keys().next().value;
    if (oldestKey === undefined) {
      break;
    }
    deletePrefix(oldestKey);
  }
  return entry;
}

function findPrefixCacheEntry(output: string, now: number): PrefixCacheEntry | undefined {
  let best: PrefixCacheEntry | undefined = undefined;
  for (const [raw, entry] of prefixCache) {
    if (entry.expiresAt <= now) {
      prefixCache.delete(raw);
      prefixCacheChars -= entry.chars;
    } else if (
      output.length >= raw.length &&
      output.startsWith(raw) &&
      (!best || raw.length > best.raw.length)
    ) {
      best = entry;
    }
  }
  return best;
}

function normalizeCrLines(text: string): string {
  const length = text.length;
  const parts: string[] = [];
  let lineStart = 0;
  let nextCr = text.indexOf('\r');

  for (;;) {
    if (nextCr !== -1 && nextCr < lineStart) {
      nextCr = text.indexOf('\r', lineStart);
    }

    const newline = text.indexOf('\n', lineStart);
    const lineEnd = newline === -1 ? length : newline;
    let effectiveEnd = lineEnd;
    if (newline !== -1 && effectiveEnd > lineStart && text.codePointAt(effectiveEnd - 1) === 13) {
      effectiveEnd -= 1;
    }

    if (nextCr === -1 || nextCr >= effectiveEnd) {
      if (effectiveEnd > lineStart) {
        parts.push(text.slice(lineStart, effectiveEnd));
      }
    } else {
      let frameEnd = effectiveEnd;
      while (frameEnd > lineStart) {
        const previousCr = text.lastIndexOf('\r', frameEnd - 1);
        const frameStart = previousCr >= lineStart ? previousCr + 1 : lineStart;
        if (frameEnd > frameStart) {
          parts.push(text.slice(frameStart, frameEnd));
          break;
        }
        if (previousCr < lineStart) {
          break;
        }
        frameEnd = previousCr;
      }
    }

    if (newline === -1) {
      break;
    }
    parts.push('\n');
    lineStart = newline + 1;
  }

  return parts.join('');
}

function normalizeUncached(output: string): string {
  if (output.length === 0) {
    return '';
  }
  let text = output;
  if (text.includes('\u001B')) {
    text = stripAnsi(text);
  }
  if (!text.includes('\r')) {
    return text;
  }
  return normalizeCrLines(text);
}

export function normalizeTerminalOutput(output: string): string {
  if (output.length === 0) {
    return '';
  }

  const hasEsc = output.includes('\u001B');
  const hasCr = output.includes('\r');
  if (!hasEsc && !hasCr) {
    return output;
  }

  const now = Date.now();
  const cached = getExactCacheEntry(output, now);
  if (cached !== undefined) {
    return cached;
  }

  const tip = findPrefixCacheEntry(output, now);
  let result = '';
  if (tip) {
    const tail = output.slice(tip.raw.length);
    if (tail.length === 0) {
      tip.expiresAt = now + CACHE_TTL_MS;
      result = tip.normalized;
    } else {
      const lastNewline = tail.lastIndexOf('\n');
      if (lastNewline === -1) {
        tip.expiresAt = now + CACHE_TTL_MS;
        result = tip.normalized + normalizeUncached(tail);
      } else {
        const committedTail = tail.slice(0, lastNewline + 1);
        const uncommitted = tail.slice(lastNewline + 1);
        const normalizedCommitted = normalizeUncached(committedTail);
        const newRaw = tip.raw + committedTail;
        const newNormalized = tip.normalized + normalizedCommitted;
        result =
          uncommitted.length === 0 ? newNormalized : newNormalized + normalizeUncached(uncommitted);

        if (newRaw === tip.raw || newRaw.length + newNormalized.length > MAX_PREFIX_CACHE_CHARS) {
          tip.expiresAt = now + CACHE_TTL_MS;
        } else {
          deletePrefix(tip.raw);
          setPrefixCacheEntry(newRaw, newNormalized, now);
        }
      }
    }
  } else {
    const lastNewline = output.lastIndexOf('\n');
    if (lastNewline === -1) {
      result = normalizeUncached(output);
    } else {
      const committed = output.slice(0, lastNewline + 1);
      const uncommitted = output.slice(lastNewline + 1);
      const normalizedCommitted = normalizeUncached(committed);
      result =
        uncommitted.length === 0
          ? normalizedCommitted
          : normalizedCommitted + normalizeUncached(uncommitted);
      setPrefixCacheEntry(committed, normalizedCommitted, now);
    }
  }

  setExactCacheEntry(output, result, now);
  return result;
}

/**
 * A bounded terminal display: the normalized output the renderer may keep
 * (capped on a grapheme boundary), whether the normalized output was cut, and
 * whether the complete normalized output holds any non-whitespace character.
 *
 * The retained text matches `normalizeTerminalOutput(output)` capped with
 * `prepareMonoScrollContent`, but only the capped prefix (plus the grapheme cut
 * window) is kept while scanning. Carriage-return frame selection and ANSI
 * stripping still scan far enough to preserve prefix semantics, including
 * controls beyond the display cap; the result never retains the full
 * normalized payload.
 */
export function normalizeTerminalOutputForDisplay(output: string, maxLength: number) {
  if (output.length === 0) {
    return { text: '', isTruncated: false, hasContent: false };
  }
  const cap = Math.max(0, maxLength);
  const hasEsc = output.includes('\u001B');
  const hasCr = output.includes('\r');
  if (!hasEsc && !hasCr) {
    const text = output.length <= cap ? output : graphemePrefixWithin(output, cap);
    return { text, isTruncated: text.length < output.length, hasContent: /\S/.test(output) };
  }

  // `graphemePrefixWithin` segments a window extending 1024 code units past the
  // cap, so retaining that much normalized output is enough for the cut
  // boundary to match normalizing the complete output first.
  const keepLimit = cap + 1024;
  const builder = createBoundedSink(keepLimit);
  const lineNormalizer = new BoundedLineNormalizer(keepLimit, builder);
  scanStrippedAnsi(output, lineNormalizer);
  if (!lineNormalizer.done) {
    lineNormalizer.finish();
  }
  const normalized = builder.parts.join('');
  const text = graphemePrefixWithin(normalized, cap);
  return {
    text,
    isTruncated: builder.overflow || text.length < builder.length,
    hasContent: builder.hasContent,
  };
}

type BoundedSink = {
  cap: number;
  parts: string[];
  length: number;
  overflow: boolean;
  hasContent: boolean;
};

function createBoundedSink(cap: number): BoundedSink {
  return { cap, parts: [], length: 0, overflow: false, hasContent: false };
}

function appendSinkText(sink: BoundedSink, text: string): void {
  if (text.length === 0) {
    return;
  }
  if (!sink.hasContent && /\S/.test(text)) {
    sink.hasContent = true;
  }
  if (sink.length >= sink.cap) {
    sink.overflow = true;
    return;
  }
  const remaining = sink.cap - sink.length;
  if (text.length <= remaining) {
    sink.parts.push(text);
    sink.length += text.length;
  } else {
    sink.parts.push(text.slice(0, remaining));
    sink.length = sink.cap;
    sink.overflow = true;
  }
}

class BoundedLineNormalizer {
  private readonly sink: BoundedSink;
  private readonly keepLimit: number;
  private current: BoundedSink;
  private saved: BoundedSink | null = null;
  done = false;

  isDone(): boolean {
    return this.done;
  }

  constructor(keepLimit: number, sink: BoundedSink) {
    this.keepLimit = keepLimit;
    this.sink = sink;
    this.current = createBoundedSink(keepLimit);
  }

  private get retaining(): boolean {
    return this.sink.length < this.keepLimit;
  }

  private commit(segment: BoundedSink): void {
    for (const part of segment.parts) {
      appendSinkText(this.sink, part);
    }
    if (segment.hasContent) {
      this.sink.hasContent = true;
    }
    if (segment.overflow) {
      this.sink.overflow = true;
    }
  }

  private finishSegment(): void {
    if (this.current.length > 0 || this.current.overflow) {
      this.saved = this.current;
      this.current = createBoundedSink(this.retaining ? this.keepLimit : 0);
    }
  }

  private finishLine(): void {
    const currentNonEmpty = this.current.length > 0 || this.current.overflow;
    const chosen = currentNonEmpty ? this.current : this.saved;
    if (chosen) {
      this.commit(chosen);
    }
    appendSinkText(this.sink, '\n');
    this.current = createBoundedSink(this.retaining ? this.keepLimit : 0);
    this.saved = null;
    if (this.sink.length >= this.keepLimit && this.sink.hasContent) {
      this.done = true;
    }
  }

  write(text: string): void {
    if (this.isDone() || text.length === 0) {
      return;
    }
    let start = 0;
    let cr = text.indexOf('\r');
    let nl = text.indexOf('\n');
    while (start < text.length) {
      if (this.isDone()) {
        return;
      }
      if (cr === -1 && nl === -1) {
        appendSinkText(this.current, text.slice(start));
        return;
      }
      const next = cr !== -1 && (nl === -1 || cr < nl) ? cr : nl;
      if (next > start) {
        appendSinkText(this.current, text.slice(start, next));
      }
      start = next + 1;
      if (next === cr) {
        this.finishSegment();
        cr = text.indexOf('\r', start);
      } else {
        this.finishLine();
        if (this.isDone()) {
          return;
        }
        nl = text.indexOf('\n', start);
      }
    }
  }

  finish(): void {
    if (this.isDone()) {
      return;
    }
    const currentNonEmpty = this.current.length > 0 || this.current.overflow;
    const chosen = currentNonEmpty ? this.current : this.saved;
    if (chosen) {
      this.commit(chosen);
    }
    this.done = true;
  }
}

function scanStrippedAnsi(output: string, normalizer: BoundedLineNormalizer): void {
  const length = output.length;
  let runStart = 0;
  let search = 0;

  for (;;) {
    if (normalizer.isDone()) {
      return;
    }
    const esc = output.indexOf('\u001B', search);
    if (esc === -1) {
      if (runStart < length) {
        normalizer.write(runStart === 0 ? output : output.slice(runStart));
      }
      return;
    }

    let end = -1;
    if (esc + 1 < length && output.codePointAt(esc + 1) === 91) {
      let j = esc + 2;
      while (j < length) {
        const code = output.codePointAt(j) ?? 0;
        if (code < 48 || code > 63) {
          break;
        }
        j += 1;
      }
      while (j < length) {
        const code = output.codePointAt(j) ?? 0;
        if (code < 32 || code > 47) {
          break;
        }
        j += 1;
      }
      if (j < length) {
        const code = output.codePointAt(j) ?? 0;
        if (code >= 64 && code <= 126) {
          end = j + 1;
        }
      }
    }

    if (end === -1) {
      search = esc + 1;
    } else {
      if (esc > runStart) {
        normalizer.write(output.slice(runStart, esc));
        if (normalizer.isDone()) {
          return;
        }
      }
      runStart = end;
      search = end;
    }
  }
}
