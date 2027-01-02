import {
  appendToPartialLine,
  emptyPartialLine,
  type FenceOpenState,
  joinChunks,
  joinChunkSegments,
  partialClosesFence,
  type PartialLineState,
  partialLineText,
  partialOpeningFence,
  pushChunk,
  rawLineOfPartial,
  type TextChunk,
} from './markdown-fence-line';

/**
 * A fenced code block's source, taken out of a markdown run.
 */
type MarkdownCodeRun = {
  type: 'code';
  code: string;
  /** The first token of the fence's info string, as written; null when empty. */
  language: string | null;
  /** False while a streaming append has not delivered the closing fence yet. */
  closed: boolean;
};

type MarkdownTextRun = { type: 'text'; raw: string };

export type MarkdownRun = MarkdownCodeRun | MarkdownTextRun;

/** A persistent, shared list of committed runs; appends push one immutable node. */
type RunChain = { run: MarkdownRun; prev: RunChain | null };

type FenceScannerState = {
  runs: RunChain | null;
  textChunks: TextChunk | null;
  openFence: FenceOpenState | null;
};

const ANCHOR_LENGTH = 64;

/**
 * The prefix state `splitMarkdownFencesIncremental` reuses on a streaming
 * append. `stableLength` is the offset just past the last newline in `raw`:
 * everything before it is final, while the trailing partial line is tracked by
 * `partial`. The caller's append-only contract makes the unverified interior
 * fixed, so continuation only needs bounded head/tail anchors instead of
 * retaining the full previous raw string.
 */
export type MarkdownFencesSnapshot = {
  rawLength: number;
  headAnchor: string;
  tailAnchor: string;
  stableLength: number;
  state: FenceScannerState;
  partial: PartialLineState | null;
};

/** A streaming fence split plus the snapshot the next append reuses. */
type MarkdownFencesIncrementalResult = MarkdownRun[] & {
  readonly runs: MarkdownRun[];
  readonly snapshot: MarkdownFencesSnapshot;
};

type ScanOptions = {
  state: FenceScannerState;
  partial: PartialLineState | null;
  from: number;
  stable: number;
};

function emptyScannerState(): FenceScannerState {
  return { runs: null, textChunks: null, openFence: null };
}

function cloneScannerStateForWrite(state: FenceScannerState): FenceScannerState {
  return {
    runs: state.runs,
    textChunks: state.textChunks,
    openFence: state.openFence === null ? null : { ...state.openFence },
  };
}

function pushRun(state: FenceScannerState, run: MarkdownRun): void {
  state.runs = { run, prev: state.runs };
}

function deferredTextRun(computeRaw: () => string): MarkdownTextRun {
  let cached: string | undefined = undefined;
  return {
    type: 'text',
    get raw(): string {
      cached ??= computeRaw();
      return cached;
    },
  };
}

function deferredCodeRun(
  language: string | null,
  closed: boolean,
  computeCode: () => string
): MarkdownCodeRun {
  let cached: string | undefined = undefined;
  return {
    type: 'code',
    language,
    closed,
    get code(): string {
      cached ??= computeCode();
      return cached;
    },
  };
}

function pushText(state: FenceScannerState): void {
  if (state.textChunks === null) {
    return;
  }
  const chunks = state.textChunks;
  pushRun(
    state,
    deferredTextRun(() => joinChunks(chunks))
  );
  state.textChunks = null;
}

/** Applies one completed line whose classification was tracked incrementally. */
function applyCompletedLine(state: FenceScannerState, partial: PartialLineState): void {
  const open = state.openFence;
  if (open !== null) {
    if (partialClosesFence(partial, open)) {
      const chunks = open.codeChunks;
      pushRun(
        state,
        deferredCodeRun(open.language, true, () => joinChunks(chunks))
      );
      state.openFence = null;
    } else {
      if (open.hasLines) {
        open.codeChunks = pushChunk(open.codeChunks, '\n');
      }
      open.codeChunks = pushChunk(open.codeChunks, partialLineText(partial));
      open.hasLines = true;
    }
    return;
  }
  const opening = partialOpeningFence(partial);
  if (opening !== null) {
    pushText(state);
    state.openFence = { ...opening, codeChunks: null, hasLines: false };
    return;
  }
  state.textChunks = pushChunk(state.textChunks, rawLineOfPartial(partial));
  state.textChunks = pushChunk(state.textChunks, '\n');
}

function materializeRuns(
  state: FenceScannerState,
  partial: PartialLineState | null
): MarkdownRun[] {
  const runs: MarkdownRun[] = [];
  for (let node = state.runs; node !== null; node = node.prev) {
    runs.push(node.run);
  }
  runs.reverse();
  const open = state.openFence;
  if (open !== null) {
    const closes = partial !== null && partialClosesFence(partial, open);
    if (closes || partial === null) {
      const chunks = open.codeChunks;
      runs.push(deferredCodeRun(open.language, closes, () => joinChunks(chunks)));
      return runs;
    }
    const chunks = open.codeChunks;
    const hasLines = open.hasLines;
    const tail = partial.textChunks;
    runs.push(
      deferredCodeRun(open.language, false, () =>
        joinChunkSegments(chunks, hasLines ? '\n' : '', tail)
      )
    );
    return runs;
  }
  if (partial === null) {
    if (state.textChunks !== null) {
      const chunks = state.textChunks;
      runs.push(deferredTextRun(() => joinChunks(chunks)));
    }
    return runs;
  }
  const opening = partialOpeningFence(partial);
  if (opening !== null) {
    if (state.textChunks !== null) {
      const chunks = state.textChunks;
      runs.push(deferredTextRun(() => joinChunks(chunks)));
    }
    runs.push({ type: 'code', code: '', language: opening.language, closed: false });
    return runs;
  }
  const head = state.textChunks;
  const tail = partial.pendingCR ? pushChunk(partial.textChunks, '\r') : partial.textChunks;
  if (head !== null || tail !== null) {
    runs.push(deferredTextRun(() => joinChunkSegments(head, '', tail)));
  }
  return runs;
}

function scanFences(raw: string, options: ScanOptions) {
  let state = options.state;
  let partial = options.partial;
  let cursor = options.from;
  let stableLength = options.stable;
  let working: FenceScannerState | null = null;

  while (cursor < raw.length) {
    const newline = raw.indexOf('\n', cursor);
    if (newline === -1) {
      partial = partial === null ? emptyPartialLine() : { ...partial };
      appendToPartialLine(partial, raw.slice(cursor));
      break;
    }
    const linePartial = partial === null ? emptyPartialLine() : { ...partial };
    const segment = raw.slice(cursor, newline);
    if (segment.length > 0) {
      appendToPartialLine(linePartial, segment);
    }
    working ??= cloneScannerStateForWrite(state);
    applyCompletedLine(working, linePartial);
    state = working;
    stableLength = newline + 1;
    cursor = newline + 1;
    partial = null;
  }

  return { state, partial, stableLength, runs: materializeRuns(state, partial) };
}

function isAppendOnlyExtension(raw: string, previous: MarkdownFencesSnapshot): boolean {
  if (raw.length <= previous.rawLength || previous.stableLength > previous.rawLength) {
    return false;
  }
  if (!raw.startsWith(previous.headAnchor)) {
    return false;
  }
  const tailPosition = previous.rawLength - previous.tailAnchor.length;
  return tailPosition >= 0 && raw.startsWith(previous.tailAnchor, tailPosition);
}

function withSnapshot(
  runs: MarkdownRun[],
  snapshot: MarkdownFencesSnapshot
): MarkdownFencesIncrementalResult {
  Object.defineProperty(runs, 'runs', { value: runs, enumerable: false });
  Object.defineProperty(runs, 'snapshot', { value: snapshot, enumerable: false });
  return runs as MarkdownFencesIncrementalResult;
}

/**
 * Split a markdown run into its text runs and its top-level fenced code blocks.
 *
 * The markdown renderer draws a fence as a horizontally scrolling,
 * never-wrapping pane, and that pane's pan gesture never reaches it inside the
 * conversation list (see `mono-scroll-block.tsx`), so a long line is clipped
 * with no way to read it. Taking the fence out of the run lets the caller draw
 * it with the wrapping `CodeBlock` instead.
 *
 * Only a fence starting at column 0 is taken: that is what makes it a
 * block-level fence rather than content of a list item, a blockquote (`> ````)
 * or an indented code block. A fence indented into any of those stays in the
 * text run and keeps the renderer's own behavior.
 *
 * An unclosed fence runs to the end of the run and reports `closed: false`, so a
 * streamed append keeps drawing the growing block until its closing fence
 * arrives instead of flashing its source as a paragraph.
 */
export function splitMarkdownFences(raw: string): MarkdownRun[] {
  const options: ScanOptions = {
    state: emptyScannerState(),
    partial: null,
    from: 0,
    stable: 0,
  };
  return scanFences(raw, options).runs;
}

/**
 * The streaming form of `splitMarkdownFences`: when `raw` is an append-only
 * extension of the previous snapshot's value, only the appended text is
 * scanned, and the completed runs, open-fence state and trailing-line state
 * are reused. The output is byte-for-byte identical to
 * `splitMarkdownFences(raw)` for such values.
 *
 * This is an append-only fast path, not a general change detector. The caller
 * must only extend the previous value: continuation is confirmed with bounded
 * head/tail anchors and the scan assumes the unanchored middle is unchanged. A
 * same-length value, a shorter value, or a value with a changed anchor starts
 * over from empty state; a longer replacement that preserves both anchors while
 * rewriting the unverified interior is outside this contract and not detected.
 * Consumers that may replace content wholesale must pass no snapshot.
 */
export function splitMarkdownFencesIncremental(
  raw: string,
  previous?: MarkdownFencesSnapshot
): MarkdownFencesIncrementalResult {
  const canAppend = previous !== undefined && isAppendOnlyExtension(raw, previous);
  let options: ScanOptions = { state: emptyScannerState(), partial: null, from: 0, stable: 0 };
  if (canAppend) {
    options = {
      state: previous.state,
      partial: previous.partial,
      from: previous.rawLength,
      stable: previous.stableLength,
    };
  }
  const scanned = scanFences(raw, options);
  const headAnchor =
    canAppend && previous.headAnchor.length === ANCHOR_LENGTH
      ? previous.headAnchor
      : raw.slice(0, ANCHOR_LENGTH);
  const snapshot: MarkdownFencesSnapshot = {
    rawLength: raw.length,
    headAnchor,
    tailAnchor: raw.slice(-ANCHOR_LENGTH),
    stableLength: scanned.stableLength,
    state: scanned.state,
    partial: scanned.partial,
  };
  return withSnapshot(scanned.runs, snapshot);
}
