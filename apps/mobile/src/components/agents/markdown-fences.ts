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

type OpeningFence = { fenceChar: string; fenceLength: number; info: string };

/** Three or more backticks or tildes at column 0, then the info string. */
const OPENING_FENCE = /^(`{3,}|~{3,})(.*)$/;
/** The same run of fence characters alone on a line, indented by up to three spaces. */
const CLOSING_FENCE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;

function openingFence(line: string): OpeningFence | null {
  const [, fence = '', info = ''] = OPENING_FENCE.exec(line) ?? [];
  if (fence.length < 3) {
    return null;
  }
  // CommonMark: a backtick fence's info string cannot itself contain a
  // backtick, which keeps a line like ``` `x` ``` an inline code span.
  if (fence.startsWith('`') && info.includes('`')) {
    return null;
  }
  return {
    fenceChar: fence.startsWith('`') ? '`' : '~',
    fenceLength: fence.length,
    info: info.trim(),
  };
}

/** A closing fence repeats the opening character at least as many times. */
function closesFence(line: string, fenceChar: string, fenceLength: number): boolean {
  const [, fence = ''] = CLOSING_FENCE.exec(line) ?? [];
  return fence.length >= fenceLength && fence.startsWith(fenceChar);
}

function languageOf(info: string): string | null {
  const [token = ''] = info.split(/\s+/);
  return token.length === 0 ? null : token;
}

/** The scanner state committed through the last newline of a previous value. */
export type FenceOpenState = {
  fenceChar: string;
  fenceLength: number;
  language: string | null;
  code: string;
  hasLines: boolean;
};

export type FenceScannerState = {
  runs: MarkdownRun[];
  text: string;
  openFence: FenceOpenState | null;
};

/**
 * The prefix state `splitMarkdownFencesIncremental` reuses on a streaming
 * append. `stableLength` is the offset just past the last newline in `raw`:
 * everything before it is final, while the partial last line is rescanned
 * because an append can still change it (for example `` ``` `` becoming the
 * non-closing `` ```x ``).
 */
export type MarkdownFencesSnapshot = {
  raw: string;
  stableLength: number;
  state: FenceScannerState;
};

/** A streaming fence split plus the snapshot the next append reuses. */
export type MarkdownFencesIncrementalResult = MarkdownRun[] & {
  readonly runs: MarkdownRun[];
  readonly snapshot: MarkdownFencesSnapshot;
};

function emptyScannerState(): FenceScannerState {
  return { runs: [], text: '', openFence: null };
}

function cloneScannerState(state: FenceScannerState): FenceScannerState {
  return {
    runs: [...state.runs],
    text: state.text,
    openFence: state.openFence === null ? null : { ...state.openFence },
  };
}

function pushText(state: FenceScannerState): void {
  if (state.text.length === 0) {
    return;
  }
  state.runs.push({ type: 'text', raw: state.text });
  state.text = '';
}

/** Processes one source line, with `lineText` already stripped of a trailing `\r`. */
function applyLine(state: FenceScannerState, lineText: string, rawLine: string): void {
  if (state.openFence !== null) {
    const open = state.openFence;
    if (closesFence(lineText, open.fenceChar, open.fenceLength)) {
      state.runs.push({
        type: 'code',
        code: open.code,
        language: open.language,
        closed: true,
      });
      state.openFence = null;
    } else {
      open.code = open.hasLines ? `${open.code}\n${lineText}` : lineText;
      open.hasLines = true;
    }
    return;
  }

  const opening = openingFence(lineText);
  if (opening !== null) {
    pushText(state);
    state.openFence = {
      fenceChar: opening.fenceChar,
      fenceLength: opening.fenceLength,
      language: languageOf(opening.info),
      code: '',
      hasLines: false,
    };
    return;
  }

  state.text += rawLine;
}

function scanFencesFrom(raw: string, initial: FenceScannerState, from: number) {
  const state = cloneScannerState(initial);
  let cursor = from;

  while (cursor < raw.length) {
    const newline = raw.indexOf('\n', cursor);
    if (newline === -1) {
      // The trailing partial line is still mutable: simulate it for the
      // output without committing it to the snapshot.
      const outputState = cloneScannerState(state);
      const partial = raw.slice(cursor);
      applyLine(outputState, partial.replace(/\r$/, ''), partial);
      return { state, runs: finishRuns(outputState), stableLength: cursor };
    }
    const end = newline + 1;
    const rawLine = raw.slice(cursor, end);
    const lineText = rawLine.slice(0, -1).replace(/\r$/, '');
    applyLine(state, lineText, rawLine);
    cursor = end;
  }

  return { state, runs: finishRuns(state), stableLength: cursor };
}

function finishRuns(state: FenceScannerState): MarkdownRun[] {
  const runs = [...state.runs];
  if (state.openFence !== null) {
    runs.push({
      type: 'code',
      code: state.openFence.code,
      language: state.openFence.language,
      closed: false,
    });
  } else if (state.text.length > 0) {
    runs.push({ type: 'text', raw: state.text });
  }
  return runs;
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
  return scanFencesFrom(raw, emptyScannerState(), 0).runs;
}

/**
 * The streaming form of `splitMarkdownFences`: when `raw` extends the previous
 * snapshot's value, only the text from the previous newline boundary is
 * scanned, and the completed runs and open-fence state are reused. The output
 * is byte-for-byte identical to `splitMarkdownFences(raw)`; a non-append
 * replacement starts over from an empty state.
 */
export function splitMarkdownFencesIncremental(
  raw: string,
  previous?: MarkdownFencesSnapshot
): MarkdownFencesIncrementalResult {
  const canAppend =
    previous !== undefined &&
    raw.length >= previous.raw.length &&
    raw.startsWith(previous.raw) &&
    previous.stableLength <= previous.raw.length;

  const initial = canAppend ? previous.state : emptyScannerState();
  const from = canAppend ? previous.stableLength : 0;
  const scanned = scanFencesFrom(raw, initial, from);
  const snapshot: MarkdownFencesSnapshot = {
    raw,
    stableLength: scanned.stableLength,
    state: scanned.state,
  };
  return withSnapshot(scanned.runs, snapshot);
}
