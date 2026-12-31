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

export function stripAnsi(raw: string): string {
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
