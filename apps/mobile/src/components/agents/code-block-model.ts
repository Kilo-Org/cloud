import { highlightLine, type HighlightToken } from '@/lib/pr-review/diff/highlight';

/**
 * Resolve a markdown fence info string to the language name used by the
 * highlighter, or `null` for no language. Only the first word counts
 * (`'TS extra'` → `'ts'`); alias resolution is left to lowlight, and unknown
 * names fall back to plain text inside `highlightLine`. `undefined`, empty,
 * and whitespace-only info strings all return `null`.
 */
export function normalizeFenceLanguage(raw: string | undefined): string | null {
  if (!raw) {
    return null;
  }
  const first = raw.trim().split(/\s+/)[0];
  return first ? first.toLowerCase() : null;
}

/**
 * Chunks a fence mounts in its first render.
 *
 * The chunk cap bounds the spans one `Text` holds, but RN still applies every
 * mounted `Text`'s spans in the frame that mounts them: the tool detail sheet's
 * 50,000-character read body is ~1,500 lines, and mounting all of its chunks in
 * one commit held the UI thread for seconds while the sheet showed nothing but
 * its backdrop. The first render mounts this many chunks — 128 lines, about a
 * screen at the mono leading — so the sheet paints its header and the front of
 * the code at once, and `nextChunkMountCount` adds the rest in bounded batches
 * (see `code-block.tsx`). A fence whose text only grows keeps its mounts;
 * only a replaced fence starts over from this first paint.
 */
export const CODE_FIRST_PAINT_CHUNKS = 4;

/** Chunks added per bounded batch after the first paint. */
export const CODE_CHUNK_MOUNT_BATCH = 4;

/**
 * The mount count after one more bounded batch: `mounted + CODE_CHUNK_MOUNT_BATCH`,
 * never past the fence's own chunk count.
 */
export function nextChunkMountCount(mounted: number, totalChunks: number): number {
  return Math.min(mounted + CODE_CHUNK_MOUNT_BATCH, totalChunks);
}

/**
 * The maximum number of UTF-16 code units a fence prefix fingerprint retains
 * or inspects. Streamed appends check continuity on every render; keeping the
 * fingerprint at a fixed size makes both creating it and matching it O(1)
 * regardless of how long the fence has grown.
 */
export const FENCE_PREFIX_FINGERPRINT_MAX_CHARS = 160;

const FENCE_PREFIX_ANCHOR_COUNT = 5;
const FENCE_PREFIX_ANCHOR_CHARS = FENCE_PREFIX_FINGERPRINT_MAX_CHARS / FENCE_PREFIX_ANCHOR_COUNT;

/** One fixed-length window of a fence's prefix at its source offset. */
export type FencePrefixAnchor = {
  readonly offset: number;
  readonly slice: string;
};

/**
 * A bounded snapshot of the fence text a mount count was recorded for. `length`
 * is the recorded text's length; `anchors` hold at most
 * `FENCE_PREFIX_FINGERPRINT_MAX_CHARS` code units in total.
 */
export type FencePrefixFingerprint = {
  readonly length: number;
  readonly anchors: readonly FencePrefixAnchor[];
};

/**
 * Snapshot a fence's prefix for streamed-append continuity checks. Short fences
 * keep their exact text (at most the fingerprint budget); longer fences keep
 * five non-overlapping windows spanning head, 25%, 50%, 75%, and tail.
 */
export function createFencePrefixFingerprint(text: string): FencePrefixFingerprint {
  if (text.length <= FENCE_PREFIX_FINGERPRINT_MAX_CHARS) {
    return {
      length: text.length,
      anchors: [{ offset: 0, slice: text.slice(0, FENCE_PREFIX_FINGERPRINT_MAX_CHARS) }],
    };
  }
  const span = text.length - FENCE_PREFIX_ANCHOR_CHARS;
  const step = Math.floor(span / (FENCE_PREFIX_ANCHOR_COUNT - 1));
  const anchors = Array.from({ length: FENCE_PREFIX_ANCHOR_COUNT }, (_, index) => {
    const offset = index === FENCE_PREFIX_ANCHOR_COUNT - 1 ? span : index * step;
    return { offset, slice: text.slice(offset, offset + FENCE_PREFIX_ANCHOR_CHARS) };
  });
  return { length: text.length, anchors };
}

/**
 * True when `text` still extends the fingerprinted fence: it is at least as
 * long and every retained anchor still matches. Matching uses `startsWith`
 * with an explicit offset, so it inspects at most the fingerprint budget with
 * no substring allocation.
 */
export function matchesFencePrefixFingerprint(
  text: string,
  fingerprint: FencePrefixFingerprint
): boolean {
  if (text.length < fingerprint.length) {
    return false;
  }
  for (const anchor of fingerprint.anchors) {
    if (!text.startsWith(anchor.slice, anchor.offset)) {
      return false;
    }
  }
  return true;
}

/**
 * Tokenize source line by line for the CodeBlock renderer. One token list per
 * line, each line highlighted independently (the per-line ceiling documented
 * in `highlight.ts` — multi-line tokens may mis-color on continuation lines).
 */
export function tokenizeCodeLines(code: string, language: string | null): HighlightToken[][] {
  return code.split('\n').map(line => highlightLine(line, language));
}
