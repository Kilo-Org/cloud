/* eslint-disable max-lines -- the resumable fence walk, its bounded cache, and the shared mount/extension lookups share one state machine */
import { highlightLine, type HighlightToken } from '@/lib/pr-review/diff/highlight';

import { CharacterBoundedCache } from './character-bounded-cache';
import { CODE_FIRST_PAINT_CHUNKS, isFenceContinuation } from './code-block-model';
import { createTailOpenerIndex, type TailOpenerIndex } from './code-block-tail-openers';
import { highlightAppendedTail, type TailReuse, tailReuseWeight } from './code-block-tail-reuse';

/**
 * The resumable walk of one fence's source lines into render chunks, and the
 * bounded cache that keeps those walks across mount batches and streamed
 * appends. `code-block-model.ts` owns the fence's language and its per-line
 * tokenization; this module owns the chunk caps the walk enforces and the
 * walk's own retained-token budget.
 */

/**
 * Source lines per code `RNText`.
 *
 * A code fence's Android cost has two shapes, and they pull in opposite
 * directions: a `Text` is one native `ReactTextView` (a view, a yoga node, and
 * a measure/draw pass), and `SetSpanOperation.execute` runs once per span
 * packed into one `Text` — RN applies the span operations of a whole
 * `SpannableStringBuilder` in one frame, and the insertion cost of that
 * builder grows with the spans it already holds. One `Text` for the whole
 * fence gives all of its spans to a single view; one `Text` per source line
 * gives the fence one native view per line (a 1,300-line read tool card became
 * 1,300 views). A chunk bounds both: every `Text` holds at most this many
 * lines and `CODE_CHUNK_TOKENS` tagged runs, and a fence needs one view per
 * chunk.
 *
 * A selectable fence uses the same cap. Android only selects inside one
 * `ReactTextView`, so a selection spans the chunk the gesture starts in rather
 * than the whole fence — 32 lines, far more than a press-hold-drag selects —
 * and the tool detail sheet's 50,000-character selectable body is bounded to
 * this many lines of spans per `Text` like every other fence (see
 * `code-block.tsx`).
 */
const CODE_CHUNK_LINES = 32;

/**
 * Tagged runs one chunk `Text` may hold.
 *
 * The line cap does not bound a `Text`'s spans on its own: `tokenizeCodeLines`
 * highlights a line at a time, so a single source line can carry thousands of
 * tagged runs — a minified bundle or lockfile pasted as one line — and that
 * whole run set still landed on one `Text` in one frame, the
 * `SetSpanOperation.execute` cost the line cap exists to bound. A line denser
 * than this budget is split at token boundaries into as many segments
 * (see `chunkTokenLines`), so no `Text` ever holds more tags than this.
 * Ordinary code stays far under the budget — a TypeScript `const x = 1;` line
 * carries four tagged runs — so a chunk still holds `CODE_CHUNK_LINES` lines
 * for everything but a run-dense line.
 */
export const CODE_CHUNK_TOKENS = 512;

/**
 * What one placed segment costs: the tagged runs that become Android spans, and
 * the characters its token texts hold, which is what the walk cache retains.
 */
function segmentCost(tokens: readonly HighlightToken[]) {
  let tags = 0;
  let characters = 0;
  for (const token of tokens) {
    if (token.className !== null) {
      tags += 1;
    }
    characters += token.text.length;
  }
  return { tags, characters };
}

/**
 * Split one highlighted line into segments of at most `CODE_CHUNK_TOKENS`
 * tagged runs. A line at or under the budget — every ordinary line — comes
 * back whole, so only a run-dense line is ever broken, and its break falls at
 * a token boundary. The renderer treats each segment as a line of its chunk,
 * so a broken line continues below the segment before it. An empty line keeps
 * one empty segment so its line box survives.
 */
function splitLineTokens(line: readonly HighlightToken[]): HighlightToken[][] {
  if (line.length === 0) {
    return [[]];
  }
  const segments: HighlightToken[][] = [];
  let segment: HighlightToken[] = [];
  let tagged = 0;
  for (const token of line) {
    const cost = token.className === null ? 0 : 1;
    if (segment.length > 0 && tagged + cost > CODE_CHUNK_TOKENS) {
      segments.push(segment);
      segment = [];
      tagged = 0;
    }
    segment.push(token);
    tagged += cost;
  }
  segments.push(segment);
  return segments;
}

/**
 * One page of lazily chunked fence: the chunks computed so far and whether the
 * fence has at least one more chunk past them.
 */
export type CodeChunkPage = {
  chunks: HighlightToken[][][];
  hasMore: boolean;
  /** Identity of the exact source walk; every distinct source gets its own. */
  generation: number;
  /** True when this mount continued the exact walk recorded by the caller. */
  continued: boolean;
};

/**
 * One render chunk: the segments (lines, or dense-line pieces) it holds.
 */
type Chunk = HighlightToken[][];

/**
 * An append-only persistent sequence of completed chunks.
 *
 * Completed newline-terminated chunks never change, so extending a walk shares
 * them by reference instead of cloning the walk's chunks array. Blocks encode
 * the binary digits of the sequence length: level `i` holds a block of `2^i`
 * chunks when that bit is set, in oldest-to-newest order from the highest
 * level down. Appending carries a single chunk into the next level, copying
 * only the immutable blocks it merges and the small block table, so a branch
 * that extends an older walk cannot disturb the older walk's sequence.
 */
type ChunkBlock = readonly Chunk[];
type ChunkBuffer = {
  readonly blocks: readonly (ChunkBlock | undefined)[];
  readonly length: number;
};

const EMPTY_CHUNK_BUFFER: ChunkBuffer = { blocks: [], length: 0 };

function appendBufferChunk(buffer: ChunkBuffer, chunk: Chunk): ChunkBuffer {
  const blocks = [...buffer.blocks];
  let carry: ChunkBlock = [chunk];
  let level = 0;
  while (level < blocks.length && blocks[level] !== undefined) {
    const existing = blocks[level];
    if (existing === undefined) {
      break;
    }
    blocks[level] = undefined;
    const merged = [...existing];
    for (const entry of carry) {
      merged.push(entry);
    }
    carry = merged;
    level += 1;
  }
  if (level === blocks.length) {
    blocks.push(carry);
  } else {
    blocks[level] = carry;
  }
  return { blocks, length: buffer.length + 1 };
}

function chunkBufferGet(buffer: ChunkBuffer, index: number): Chunk | undefined {
  if (index < 0 || index >= buffer.length) {
    return undefined;
  }
  let remaining = index;
  for (let level = buffer.blocks.length - 1; level >= 0; level -= 1) {
    const block = buffer.blocks[level];
    if (block !== undefined) {
      if (remaining < block.length) {
        return block[remaining];
      }
      remaining -= block.length;
    }
  }
  return undefined;
}

function chunkBufferPrefix(buffer: ChunkBuffer, limit: number): Chunk[] {
  const chunks: Chunk[] = [];
  if (limit <= 0) {
    return chunks;
  }
  for (let level = buffer.blocks.length - 1; level >= 0 && chunks.length < limit; level -= 1) {
    const block = buffer.blocks[level];
    if (block !== undefined) {
      for (let index = 0; index < block.length && chunks.length < limit; index += 1) {
        const chunk = block[index];
        if (chunk !== undefined) {
          chunks.push(chunk);
        }
      }
    }
  }
  return chunks;
}

/**
 * An in-progress walk of a fence's source lines into render chunks.
 *
 * The walk is stepped rather than run to completion: a caller that mounts one
 * bounded batch at a time resumes where its previous batch stopped instead of
 * re-walking — and re-highlighting — the lines before it. `pullLine` returns
 * the next already-highlighted line, or `undefined` at the end. A run-dense
 * line is split at token boundaries, so the walk keeps the segments it has not
 * placed yet in `pendingSegments`.
 *
 * A fence walk also remembers source and a character `sourceOffset` cursor,
 * so a streamed append can extend it instead of starting over:
 * `findExtendableFenceWalk` finds the cached walk whose source is the longest
 * prefix of the new text and clones it at `pullSnapshot` — the walk state
 * right before the last line it pulled. An append can change the tokens of
 * that one line (its text grew past the pull, or it was the blank phantom a
 * trailing newline produced), so rewinding exactly that line keeps the resumed
 * output identical to a fresh walk of the extended source while every earlier
 * line keeps its highlight.
 *
 * Completed chunks made only of newline-terminated lines live in the shared
 * append-only `sealed` buffer. Chunks that include the provisional last line
 * live in `tailChunks`, isolated per walk so extending one walk never mutates
 * another.
 */
type ChunkWalk = {
  pullLine: () => HighlightToken[] | undefined;
  pendingSegments: HighlightToken[][];
  pendingIndex: number;
  sealed: ChunkBuffer;
  tailChunks: Chunk[];
  chunk: Chunk;
  tagged: number;
  chunkTerminated: boolean;
  currentLineTerminated: boolean;
  lastLineTerminated: boolean;
  // What the placed chunks retain: the cache budget is charged by these, so a
  // walk is weighed by the highlighted tokens it holds and not only by its
  // source.
  retainedTokens: number;
  retainedCharacters: number;
  done: boolean;
  // The fence source the walk walks (null for an in-memory `chunkTokenLines`
  // walk, which is never resumed or extended), its character cursor into the
  // line being pulled, and the count of lines already pulled.
  source: string | null;
  language: string | null;
  // Identity of this exact source walk; 0 for in-memory walks. An extension
  // gets its own generation, so sibling extensions of one prefix never share
  // it.
  generation: number;
  sourceOffset: number;
  lineIndex: number;
  // The walk state right before the last successful pull: the restore point an
  // extension rewinds to. `null` while nothing has been pulled yet.
  pullSnapshot: WalkSnapshot | null;
  // The prior tail line whose stable token prefix a resumed walk can reuse on
  // its first pull. Cleared as soon as that pull runs.
  tailReuse: TailReuse | null;
  // Opener positions of the unterminated line last pulled, carried into an
  // extension's `tailReuse` so a closer older than the bounded lookback still
  // finds its opener without rescanning the line.
  tailOpeners: TailOpenerIndex | null;
};

/**
 * The walk state before one pull: what the extension rewind restores. The
 * pending segments are empty at this point — a pull happens only after the
 * previous line's segments were all placed — so they need no field.
 */
type WalkSnapshot = {
  lineIndex: number;
  sourceOffset: number;
  sealed: ChunkBuffer;
  chunkSegments: number;
  tagged: number;
  retainedTokens: number;
  retainedCharacters: number;
};

function createChunkWalk(pullLine: () => HighlightToken[] | undefined): ChunkWalk {
  return {
    pullLine,
    pendingSegments: [],
    pendingIndex: 0,
    sealed: EMPTY_CHUNK_BUFFER,
    tailChunks: [],
    chunk: [],
    tagged: 0,
    chunkTerminated: true,
    currentLineTerminated: true,
    lastLineTerminated: true,
    retainedTokens: 0,
    retainedCharacters: 0,
    done: false,
    source: null,
    language: null,
    generation: 0,
    sourceOffset: 0,
    lineIndex: 0,
    pullSnapshot: null,
    tailReuse: null,
    tailOpeners: null,
  };
}

function totalChunkCount(walk: ChunkWalk): number {
  return walk.sealed.length + walk.tailChunks.length;
}

function completedChunkAt(walk: ChunkWalk, index: number): Chunk | undefined {
  return index < walk.sealed.length
    ? chunkBufferGet(walk.sealed, index)
    : walk.tailChunks[index - walk.sealed.length];
}

function visibleChunks(walk: ChunkWalk, limit: number): Chunk[] {
  if (walk.tailChunks.length === 0) {
    return chunkBufferPrefix(walk.sealed, limit);
  }
  const sealedCount = Math.min(walk.sealed.length, limit);
  const chunks = chunkBufferPrefix(walk.sealed, sealedCount);
  if (sealedCount < limit) {
    const take = Math.min(walk.tailChunks.length, limit - sealedCount);
    for (let index = 0; index < take; index += 1) {
      const chunk = walk.tailChunks[index];
      if (chunk !== undefined) {
        chunks.push(chunk);
      }
    }
  }
  return chunks;
}

function flushChunk(walk: ChunkWalk): void {
  const chunk = walk.chunk;
  walk.chunk = [];
  walk.tagged = 0;
  if (walk.source !== null && walk.chunkTerminated) {
    walk.sealed = appendBufferChunk(walk.sealed, chunk);
  } else {
    walk.tailChunks.push(chunk);
  }
  walk.chunkTerminated = true;
}

/**
 * Advance `walk` until it holds `maxChunks` complete chunks or the source is
 * exhausted, keeping the partial chunk and any unplaced segment of a split line
 * in the walk. The line and run caps and the dense-line split match the
 * whole-file walk, so the chunk boundaries are unchanged; only the point at
 * which the walk stops moves.
 */
function advanceChunkWalk(walk: ChunkWalk, maxChunks: number): void {
  while (!walk.done && totalChunkCount(walk) < maxChunks) {
    let segment: HighlightToken[] = [];
    if (walk.pendingIndex < walk.pendingSegments.length) {
      segment = walk.pendingSegments[walk.pendingIndex] ?? [];
      walk.pendingIndex += 1;
    } else {
      const snapshot = walk.source === null ? null : snapshotOf(walk);
      const line = walk.pullLine();
      if (line === undefined) {
        if (walk.chunk.length > 0) {
          flushChunk(walk);
        }
        walk.done = true;
        break;
      }
      // The pull placed something: the snapshot becomes the restore point the
      // next extension rewinds to. A pull that found nothing changes nothing
      // except `done`, so its snapshot is not committed.
      if (snapshot !== null) {
        walk.pullSnapshot = snapshot;
      }
      const segments = splitLineTokens(line);
      walk.pendingSegments = segments;
      walk.pendingIndex = 1;
      segment = segments[0] ?? [];
    }
    const { tags, characters } = segmentCost(segment);
    if (walk.chunk.length > 0 && walk.tagged + tags > CODE_CHUNK_TOKENS) {
      flushChunk(walk);
    }
    walk.chunk.push(segment);
    if (walk.source !== null) {
      walk.chunkTerminated = walk.chunkTerminated && walk.currentLineTerminated;
    }
    walk.tagged += tags;
    walk.retainedTokens += segment.length;
    walk.retainedCharacters += characters;
    if (walk.chunk.length >= CODE_CHUNK_LINES) {
      flushChunk(walk);
    }
  }
  // A stop exactly on a chunk cap can leave the source fully consumed: the
  // loop exits before the next pull would find `undefined` and set `done`.
  // Mark it then so `hasMore` does not promise a chunk that does not exist.
  if (
    !walk.done &&
    walk.source !== null &&
    walk.chunk.length === 0 &&
    walk.pendingIndex >= walk.pendingSegments.length &&
    walk.sourceOffset > walk.source.length
  ) {
    walk.done = true;
  }
}

/**
 * Group highlighted lines into render chunks of at most `CODE_CHUNK_LINES`
 * lines and `CODE_CHUNK_TOKENS` tagged runs. A line denser than the run budget
 * is split at token boundaries first, and each segment then counts as a line
 * of the chunk it lands in, so one `Text` never holds the whole run set of a
 * single-line fence. The last chunk holds the remainder.
 */
export function chunkTokenLines(lines: readonly HighlightToken[][]): HighlightToken[][][] {
  let index = 0;
  const walk = createChunkWalk(() => {
    const line = lines[index];
    index += 1;
    return line;
  });
  advanceChunkWalk(walk, Number.POSITIVE_INFINITY);
  return walk.tailChunks;
}

// Bound the resumable fence walks by total source characters, the same budget
// the markdown parse caches use. One entry per fence value is what lets a mount
// batch continue the previous walk instead of re-highlighting its prefix.
const CODE_FENCE_WALK_CACHE_CHARACTERS = 2_000_000;

// Characters charged per retained highlight token on top of its own text: a
// token is a two-property object (its text and its class), about 32 bytes, so
// sixteen source characters stand in for its own overhead. The budget then
// bounds the highlighted copies of message text a walk keeps, which the fence
// source alone does not account for.
const FENCE_WALK_TOKEN_CHARGE = 16;

// Length of the source head a walk is bucketed by for prefix lookup. A fence
// shorter than this is kept in a dedicated short list instead, because its
// whole source is its head.
const FENCE_WALK_HEAD_LENGTH = 32;

/**
 * One fence's resumable walk, in the one place it can be.
 *
 * `held` while a mounted block renders that fence: the cache's pinned predicate
 * protects it, because the block's next mount batch continues from this walk.
 * `cached` once no block holds it: it is kept only to make a remount cheap, and
 * the weight budget may evict it. A separate holder map could name a key the
 * cache had already dropped; one entry cannot.
 */
type FenceWalkEntry =
  | { readonly kind: 'held'; readonly walk: ChunkWalk; readonly holders: number }
  | { readonly kind: 'cached'; readonly walk: ChunkWalk };

/**
 * Secondary lookup indexes over the fence walk cache, per language. They store
 * compact walk IDs (the cache keys), never walk objects, so an evicted walk is
 * not kept alive by an index entry.
 *
 * - `byLength` finds an exact fence value without hashing the full source into
 *   a cache key: its fence length narrows to a handful of ids whose source is
 *   then compared directly.
 * - `byHead` groups walks whose source is at least `FENCE_WALK_HEAD_LENGTH`
 *   characters by their first `FENCE_WALK_HEAD_LENGTH` characters, ordered
 *   shortest-to-longest, so an extension probe only checks fences with the
 *   same head and, probing from the end, checks the longest candidates first.
 * - `shortWalks` holds walks shorter than the head length, ordered
 *   shortest-to-longest, so probing from the end checks the longest candidates
 *   first.
 */
type LanguageFenceIndex = {
  byLength: Map<number, Set<string>>;
  byHead: Map<string, string[]>;
  shortWalks: string[];
};

const fenceWalkIndexes = new Map<string | null, LanguageFenceIndex>();
let nextFenceWalkId = 0;
let nextFenceGeneration = 0;

function allocateFenceWalkId(): string {
  nextFenceWalkId += 1;
  return String(nextFenceWalkId);
}

function insertSortedWalkId(ids: string[], id: string, length: number): void {
  let low = 0;
  let high = ids.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    const middleId = ids[middle];
    const middleLength =
      middleId === undefined ? 0 : (fenceWalkCache.peek(middleId)?.walk.source?.length ?? 0);
    if (middleLength <= length) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  ids.splice(low, 0, id);
}

function removeWalkId(ids: string[], id: string): void {
  const index = ids.indexOf(id);
  if (index !== -1) {
    ids.splice(index, 1);
  }
}

function indexFenceWalk(id: string, walk: ChunkWalk): void {
  const language = walk.language;
  let index = fenceWalkIndexes.get(language);
  if (index === undefined) {
    index = { byLength: new Map(), byHead: new Map(), shortWalks: [] };
    fenceWalkIndexes.set(language, index);
  }
  const source = walk.source ?? '';
  const length = source.length;
  const lengthSet = index.byLength.get(length) ?? new Set<string>();
  lengthSet.add(id);
  index.byLength.set(length, lengthSet);
  if (length < FENCE_WALK_HEAD_LENGTH) {
    insertSortedWalkId(index.shortWalks, id, length);
  } else {
    const head = source.slice(0, FENCE_WALK_HEAD_LENGTH);
    const bucket = index.byHead.get(head) ?? [];
    index.byHead.set(head, bucket);
    insertSortedWalkId(bucket, id, length);
  }
}

function unindexFenceWalk(id: string, entry: FenceWalkEntry): void {
  const walk = entry.walk;
  const language = walk.language;
  const index = fenceWalkIndexes.get(language);
  if (index === undefined) {
    return;
  }
  const source = walk.source ?? '';
  const length = source.length;
  const lengthSet = index.byLength.get(length);
  if (lengthSet !== undefined) {
    lengthSet.delete(id);
    if (lengthSet.size === 0) {
      index.byLength.delete(length);
    }
  }
  if (length < FENCE_WALK_HEAD_LENGTH) {
    removeWalkId(index.shortWalks, id);
  } else {
    const head = source.slice(0, FENCE_WALK_HEAD_LENGTH);
    const bucket = index.byHead.get(head);
    if (bucket !== undefined) {
      removeWalkId(bucket, id);
      if (bucket.length === 0) {
        index.byHead.delete(head);
      }
    }
  }
  if (index.byLength.size === 0 && index.byHead.size === 0 && index.shortWalks.length === 0) {
    fenceWalkIndexes.delete(language);
  }
}

const fenceWalkCache = new CharacterBoundedCache<FenceWalkEntry>(
  CODE_FENCE_WALK_CACHE_CHARACTERS,
  entry => entry.kind === 'held',
  unindexFenceWalk
);

/**
 * What one cached walk retains: its source and language, which the compact
 * cache key does not hold, plus the highlighted token text and token objects
 * the walk has placed and any prior tail tokens kept for reuse.
 */
function fenceWalkWeight(walk: ChunkWalk): number {
  return (
    (walk.source?.length ?? 0) +
    (walk.language?.length ?? 0) +
    walk.retainedCharacters +
    walk.retainedTokens * FENCE_WALK_TOKEN_CHARGE +
    tailReuseWeight(walk.tailReuse, FENCE_WALK_TOKEN_CHARGE)
  );
}

function setFencePullLine(walk: ChunkWalk): void {
  walk.pullLine = () => {
    const source = walk.source;
    if (source === null) {
      return undefined;
    }
    const start = walk.sourceOffset;
    if (start > source.length) {
      return undefined;
    }
    const newline = source.indexOf('\n', start);
    let line = '';
    let terminated = false;
    if (newline === -1) {
      line = source.slice(start);
      walk.sourceOffset = source.length + 1;
      terminated = false;
    } else {
      line = source.slice(start, newline);
      walk.sourceOffset = newline + 1;
      terminated = true;
    }
    walk.lineIndex += 1;
    walk.lastLineTerminated = terminated;
    walk.currentLineTerminated = terminated;
    const previous = walk.tailReuse;
    walk.tailReuse = null;
    if (terminated) {
      // A line that just terminated gets its final, cached highlight once.
      walk.tailOpeners = null;
      return highlightLine(line, walk.language);
    }
    if (previous !== null) {
      const highlighted = highlightAppendedTail(previous, line, walk.language);
      walk.tailOpeners = highlighted.openers;
      return highlighted.tokens;
    }
    // A provisional unterminated tail is highlighted uncached so each
    // streamed prefix does not churn the shared line cache.
    walk.tailOpeners = createTailOpenerIndex(line);
    return highlightLine(line, walk.language, { cache: false });
  };
}

/** A fresh walk from line zero of one fence, highlighting a line as it is pulled. */
function createFenceChunkWalk(code: string, language: string | null): ChunkWalk {
  const walk = createChunkWalk(() => undefined);
  walk.source = code;
  walk.language = language;
  walk.generation = nextFenceGeneration += 1;
  setFencePullLine(walk);
  return walk;
}

/**
 * The walk state right before the last line a successful pull started: the
 * restore point an extension rebuilds from.
 */
function snapshotOf(walk: ChunkWalk): WalkSnapshot {
  return {
    lineIndex: walk.lineIndex,
    sourceOffset: walk.sourceOffset,
    sealed: walk.sealed,
    chunkSegments: walk.chunk.length,
    tagged: walk.tagged,
    retainedTokens: walk.retainedTokens,
    retainedCharacters: walk.retainedCharacters,
  };
}

/**
 * Clone `walk` for the extended source `code` (a strict extension of
 * `walk.source` with the same language): restore the boundary state, point the
 * character cursor at the appended tail, and return a fresh walk. The source
 * walk is untouched — another block can still be rendering the shorter text —
 * and the clone shares the completed sealed chunks, so already-mounted chunks
 * keep their token identities and their render work without copying a chunks
 * or lines array.
 */
function extendFenceChunkWalk(walk: ChunkWalk, code: string): ChunkWalk {
  const snapshot = walk.pullSnapshot;
  // An append changes the tokens of exactly one already-pulled line: the
  // source's last line, when the walk pulled it — its text grew past the
  // pull, or it was the blank phantom a trailing newline produced. Rewind to
  // right before that pull. A walk that stopped at a mount front before the
  // source's end placed only final lines — the appended text goes after the
  // whole old source — so it carries its state unchanged and only its source
  // and cursor grow.
  let sealed: ChunkBuffer = walk.sealed;
  let chunk: Chunk = [];
  let pendingSegments: HighlightToken[][] = [];
  let pendingIndex = 0;
  let tagged = 0;
  let retainedTokens = 0;
  let retainedCharacters = 0;
  let lineIndex = 0;
  let sourceOffset = 0;
  let tailChunks: Chunk[] = [];
  let chunkTerminated = true;
  let currentLineTerminated = true;
  let lastLineTerminated = true;
  let tailReuse: TailReuse | null = walk.tailReuse;
  if (snapshot !== null && !walk.lastLineTerminated) {
    sealed = snapshot.sealed;
    const previousTailText = walk.source?.slice(snapshot.sourceOffset) ?? '';
    tailReuse = {
      text: previousTailText,
      tokens: walk.pendingSegments.flat(),
      openers: walk.tailOpeners ?? createTailOpenerIndex(previousTailText),
    };
    const completedBefore = snapshot.sealed.length;
    const flushed =
      completedBefore < totalChunkCount(walk) ? completedChunkAt(walk, completedBefore) : undefined;
    chunk = (flushed ?? walk.chunk).slice(0, snapshot.chunkSegments);
    pendingSegments = [];
    pendingIndex = 0;
    tagged = snapshot.tagged;
    retainedTokens = snapshot.retainedTokens;
    retainedCharacters = snapshot.retainedCharacters;
    lineIndex = snapshot.lineIndex;
    sourceOffset = snapshot.sourceOffset;
    tailChunks = [];
    chunkTerminated = true;
    currentLineTerminated = true;
    lastLineTerminated = true;
  } else {
    sealed = walk.sealed;
    chunk = [...walk.chunk];
    pendingSegments = [...walk.pendingSegments];
    pendingIndex = walk.pendingIndex;
    tagged = walk.tagged;
    retainedTokens = walk.retainedTokens;
    retainedCharacters = walk.retainedCharacters;
    lineIndex = walk.lineIndex;
    sourceOffset = walk.sourceOffset;
    tailChunks = [...walk.tailChunks];
    chunkTerminated = walk.chunkTerminated;
    currentLineTerminated = walk.currentLineTerminated;
    lastLineTerminated = walk.lastLineTerminated;
  }
  const clone: ChunkWalk = {
    pullLine: () => undefined,
    pendingSegments,
    pendingIndex,
    sealed,
    tailChunks,
    chunk,
    tagged,
    chunkTerminated,
    currentLineTerminated,
    lastLineTerminated,
    retainedTokens,
    retainedCharacters,
    done: false,
    source: code,
    language: walk.language,
    generation: (nextFenceGeneration += 1),
    sourceOffset,
    lineIndex,
    pullSnapshot: null,
    tailReuse,
    tailOpeners: walk.tailOpeners,
  };
  setFencePullLine(clone);
  return clone;
}

function findExactFenceWalkId(code: string, language: string | null): string | undefined {
  const index = fenceWalkIndexes.get(language);
  if (index === undefined) {
    return undefined;
  }
  const ids = index.byLength.get(code.length);
  if (ids === undefined) {
    return undefined;
  }
  for (const id of ids) {
    if (fenceWalkCache.peek(id)?.walk.source === code) {
      return id;
    }
  }
  return undefined;
}

/**
 * Find the cached fence walk the source extends: a walk of the same language
 * whose source is a strict prefix of `code`. The longest such source wins, so
 * the resumed walk highlights only the appended lines past it (plus its one
 * provisional tail line). A source of at least `FENCE_WALK_HEAD_LENGTH`
 * characters can only match a walk in its head bucket; shorter sources are in
 * the short list. Both lists are ordered shortest-to-longest, so probing from
 * the end checks the longest candidates first. The probe must not refresh
 * recency, or the fences the user scrolled past would be pinned by a fence
 * that happens to extend one of them.
 */
function findExtendableFenceWalk(
  code: string,
  language: string | null,
  known?: { readonly source: string; readonly continued: boolean }
): ChunkWalk | undefined {
  const index = fenceWalkIndexes.get(language);
  if (index === undefined) {
    return undefined;
  }
  const continues = (source: string) =>
    known?.source === source ? known.continued : isFenceContinuation(source, code);
  if (code.length >= FENCE_WALK_HEAD_LENGTH) {
    const bucket = index.byHead.get(code.slice(0, FENCE_WALK_HEAD_LENGTH));
    if (bucket !== undefined) {
      for (let position = bucket.length - 1; position >= 0; position -= 1) {
        const id = bucket[position];
        const source = id === undefined ? null : (fenceWalkCache.peek(id)?.walk.source ?? null);
        if (source !== null && source.length < code.length && continues(source)) {
          return fenceWalkCache.peek(id ?? '')?.walk;
        }
      }
    }
  }
  for (let position = index.shortWalks.length - 1; position >= 0; position -= 1) {
    const id = index.shortWalks[position];
    const source = id === undefined ? null : (fenceWalkCache.peek(id)?.walk.source ?? null);
    if (source !== null && source.length < code.length && continues(source)) {
      return fenceWalkCache.peek(id ?? '')?.walk;
    }
  }
  return undefined;
}

/**
 * Store a walk in the cache under its compact id and keep the secondary lookup
 * indexes in sync. The cache's `set` may evict older entries (whose removal
 * callbacks unindex them), and replacing an existing id unindexes its old
 * metadata before the new metadata is added.
 */
function storeFenceWalk(id: string, entry: FenceWalkEntry): void {
  fenceWalkCache.set(id, entry, fenceWalkWeight(entry.walk));
  indexFenceWalk(id, entry.walk);
}

/**
 * Chunk a fence without highlighting the lines below the mounted front.
 *
 * `chunkTokenLines(tokenizeCodeLines(code, language))` highlights every line of
 * the fence before the first commit renders a chunk of it. A 200 KB fenced
 * block is thousands of `highlightLine` runs — paid again on a remount, when a
 * FlashList row re-enters the window — even though the first commit mounts only
 * `CODE_FIRST_PAINT_CHUNKS` chunks. This walks the source lines in order,
 * highlighting each line only as it is placed into a chunk, and stops once
 * `maxChunks` chunks are complete.
 *
 * The walk is kept per fence value, so a later mount batch continues where the
 * previous one stopped: a fence costs one `highlightLine` per source line
 * across all batches, never the quadratic prefix re-walk a fresh, index-zero
 * walk per batch produced. The walk is resumed per fence value across mount
 * batches AND across streamed appends of the same fence: a fence whose source
 * extends the walked prefix continues that walk — only the appended lines and
 * the one provisional tail line are highlighted again — while a genuinely
 * replaced source starts a new walk.
 *
 * The chunk boundaries are exactly those of `chunkTokenLines` — the same line
 * and run caps, and the same dense-line split — so the split fence renders
 * identically. Only the time the highlighting happens changes.
 */
export function chunkCodeLines(
  code: string,
  language: string | null,
  maxChunks: number
): CodeChunkPage {
  return chunkCodeLinesForMount(code, language, { chunks: maxChunks });
}

export function chunkCodeLinesForMount(
  code: string,
  language: string | null,
  mount: {
    readonly chunks: number;
    readonly mountedSource?: string;
    readonly mountedLanguage?: string | null;
  }
): CodeChunkPage {
  const { chunks: maxChunks, mountedSource, mountedLanguage } = mount;
  // A mount continues only when its last source is a prefix of the new source
  // in the same language; the extendable-walk lookup reuses that single probe.
  const sameLanguage = mountedSource !== undefined && mountedLanguage === language;
  const continued =
    sameLanguage && (mountedSource === code || isFenceContinuation(mountedSource, code));
  const existingId = findExactFenceWalkId(code, language);
  const existing = existingId === undefined ? undefined : fenceWalkCache.get(existingId);
  const found =
    existing === undefined
      ? findExtendableFenceWalk(
          code,
          language,
          sameLanguage ? { source: mountedSource, continued } : undefined
        )
      : undefined;
  const walk =
    existing?.walk ??
    (found !== undefined
      ? extendFenceChunkWalk(found, code)
      : createFenceChunkWalk(code, language));
  const cap = mountedSource === undefined || continued ? maxChunks : CODE_FIRST_PAINT_CHUNKS;
  advanceChunkWalk(walk, cap);
  // Charge the cache for what the walk now retains, keeping its ownership: a
  // held walk stays pinned, a cached one stays evictable. `set` also moves the
  // entry to the most-recent end, which is what keeps the fence being mounted
  // ahead of the walks of the fences the user scrolled past.
  const entry: FenceWalkEntry =
    existing?.kind === 'held'
      ? { kind: 'held', walk, holders: existing.holders }
      : { kind: 'cached', walk };
  const id =
    existing !== undefined && existingId !== undefined ? existingId : allocateFenceWalkId();
  storeFenceWalk(id, entry);
  // Return a snapshot capped at `cap`: the walk's array grows on the next
  // batch (and may already hold more if another instance sharing the same
  // source advanced it first), and a caller memoized on the array's identity
  // must see a new value when it does.
  const limit = Number.isFinite(cap) ? Math.max(0, Math.floor(cap)) : totalChunkCount(walk);
  const chunks = visibleChunks(walk, limit);
  return {
    chunks,
    hasMore: !walk.done || totalChunkCount(walk) > chunks.length,
    generation: walk.generation,
    continued,
  };
}

/**
 * Record that a mounted fence is using its walk. Paired with
 * `releaseFenceChunkWalk` for the same language and source; the walk survives
 * one holder leaving while another still renders the same fence.
 */
export function retainFenceChunkWalk(code: string, language: string | null): void {
  const existingId = findExactFenceWalkId(code, language);
  const entry = existingId === undefined ? undefined : fenceWalkCache.get(existingId);
  const walk = entry?.walk ?? createFenceChunkWalk(code, language);
  const next: FenceWalkEntry = {
    kind: 'held',
    walk,
    holders: entry?.kind === 'held' ? entry.holders + 1 : 1,
  };
  const id = entry !== undefined && existingId !== undefined ? existingId : allocateFenceWalkId();
  storeFenceWalk(id, next);
}

/**
 * Release the walk of one fence. `CodeBlock` calls this when the fence it
 * rendered is gone or its text was replaced, so a transcript the user scrolled
 * past keeps no highlighted copy of its code. The walk is dropped only once no
 * mounted block holds it: a fence still on screen keeps its walk (a FlashList
 * remount then mounts without re-highlighting its lines), and its retained
 * tokens are what the cache budget is charged for.
 */
export function releaseFenceChunkWalk(code: string, language: string | null): void {
  const id = findExactFenceWalkId(code, language);
  if (id === undefined) {
    return;
  }
  const entry = fenceWalkCache.peek(id);
  if (entry === undefined) {
    return;
  }
  if (entry.kind === 'held' && entry.holders > 1) {
    const walk = entry.walk;
    fenceWalkCache.update(
      id,
      { kind: 'held', walk, holders: entry.holders - 1 },
      fenceWalkWeight(walk)
    );
    return;
  }
  // In place, so the released walk keeps its place in the eviction order: it is
  // dropped on the next task, and making it the newest would push out a walk
  // another fence still resumes from.
  fenceWalkCache.update(id, { kind: 'cached', walk: entry.walk }, fenceWalkWeight(entry.walk));
  // A block that renders the same fence can mount in the same commit as this
  // release, and React runs a commit's effect cleanups before its effect
  // creates: that new block's retain has not landed yet. Drop the entry on the
  // next task instead, once the commit's creates have run, and keep it if one
  // of them retained it.
  queueMicrotask(() => {
    if (fenceWalkCache.peek(id)?.kind === 'cached') {
      fenceWalkCache.delete(id);
    }
  });
}

/** For tests: drop the resumable fence walks so a suite starts cold. */
export function clearFenceWalkCacheForTests(): void {
  fenceWalkCache.clear();
  fenceWalkIndexes.clear();
}

/** For tests: the walks currently cached, the total weight they are charged, and how many are held. */
export function fenceWalkCacheStatsForTests() {
  return {
    entries: fenceWalkCache.size,
    weight: fenceWalkCache.weight,
    held: fenceWalkCache.pinnedCount,
  };
}
