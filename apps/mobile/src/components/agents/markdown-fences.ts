/** A fenced code block's source, taken out of a markdown run. */
type MarkdownCodeRun = {
  type: 'code';
  code: string;
  language: string | null;
  closed: boolean;
};

type MarkdownTextRun = { type: 'text'; raw: string };

export type MarkdownRun = MarkdownCodeRun | MarkdownTextRun;

const WHITESPACE = /\s/;
const ANCHOR_WIDTH = 8;
const ANCHOR_SAMPLES = 8;

type OpenFence = { char: string; len: number; lang: string | null; code: string; has: boolean };

type ScannerState = { runs: MarkdownRun[]; text: string; open: OpenFence | null };

type Phase = 'start' | 'fence' | 'i0' | 'i1' | 'i2' | 'lead' | 'close' | 'trail' | 'dead';

/** Trailing-line state; `raw` omits a provisional `\r` held in `cr`. */
type TLine = { raw: string; cr: boolean; ph: Phase; ch: string; n: number; lang: string | null };

type RawAnchor = { at: number; value: string };

/** Prefix state reused by `splitMarkdownFencesIncremental`. */
export type MarkdownFencesSnapshot = {
  raw: string;
  stableLength: number;
  state: ScannerState;
  /** Committed run count in `state.runs`; later entries are output-only. */
  committedRuns?: number;
  /** Incremental state of the partial line after `stableLength`. */
  trailing?: TLine | null;
  /**
   * Bounded samples of `raw` used to validate append continuity. This is a
   * heuristic fingerprint, not an exact check of the whole prefix.
   */
  anchors?: readonly RawAnchor[];
};

type IncrementalResult = MarkdownRun[] & {
  readonly runs: MarkdownRun[];
  readonly snapshot: MarkdownFencesSnapshot;
};

function emptyState(): ScannerState {
  return { runs: [], text: '', open: null };
}

function copyCommittedState(previous: MarkdownFencesSnapshot): ScannerState {
  const committed = previous.committedRuns ?? previous.state.runs.length;
  const open = previous.state.open;
  const runs = previous.state.runs.slice(0, committed);
  return { runs, text: previous.state.text, open: open === null ? null : { ...open } };
}

function pushText(state: ScannerState): void {
  if (state.text.length === 0) {
    return;
  }
  state.runs.push({ type: 'text', raw: state.text });
  state.text = '';
}

function createTrailingLine(state: ScannerState): TLine {
  return { raw: '', cr: false, ph: state.open ? 'lead' : 'start', ch: '', n: 0, lang: null };
}

function stepInfo(line: TLine, ch: string): void {
  line.ph = line.ph === 'fence' ? 'i0' : line.ph;
  if (line.ch === '`' && ch === '`') {
    line.ph = 'dead';
    return;
  }
  // The opening-fence regex's `.*` does not cross a line terminator.
  if ('\r\n\u2028\u2029'.includes(ch)) {
    line.ph = 'dead';
    return;
  }
  if (line.ph === 'i0' && !WHITESPACE.test(ch)) {
    line.ph = 'i1';
    line.lang = ch;
  } else if (line.ph === 'i1') {
    const done = WHITESPACE.test(ch);
    line.ph = done ? 'i2' : 'i1';
    line.lang = done ? line.lang : (line.lang ?? '') + ch;
  }
}

function stepTrailing(line: TLine, ch: string, open: OpenFence | null): void {
  if (line.ph === 'dead') {
    return;
  }
  if (line.ph === 'start') {
    const opens = ch === '`' || ch === '~';
    line.ph = opens ? 'fence' : 'dead';
    line.ch = opens ? ch : line.ch;
    line.n = opens ? 1 : line.n;
    return;
  }
  if (line.ph === 'fence') {
    if (ch === line.ch) {
      line.n += 1;
      return;
    }
    if (line.n < 3) {
      line.ph = 'dead';
      return;
    }
    stepInfo(line, ch);
    return;
  }
  if (line.ph === 'i0' || line.ph === 'i1' || line.ph === 'i2') {
    stepInfo(line, ch);
    return;
  }
  if (line.ph === 'lead') {
    if (ch === ' ') {
      line.n += 1;
      line.ph = line.n > 3 ? 'dead' : 'lead';
    } else {
      line.ph = ch === open?.char ? 'close' : 'dead';
      line.n = line.ph === 'close' ? 1 : line.n;
    }
    return;
  }
  if (line.ph === 'close') {
    if (open === null) {
      line.ph = 'dead';
    } else if (ch === open.char) {
      line.n += 1;
    } else if ((ch === ' ' || ch === '\t') && line.n >= open.len) {
      line.ph = 'trail';
    } else {
      line.ph = 'dead';
    }
    return;
  }
  if (ch !== ' ' && ch !== '\t') {
    line.ph = 'dead';
  }
}

function feedTrailingSegment(line: TLine, segment: string, open: OpenFence | null): void {
  let cr = line.cr;
  for (const ch of segment) {
    if (cr) {
      line.raw += '\r';
      stepTrailing(line, '\r', open);
      cr = false;
    }
    if (ch === '\r') {
      cr = true;
    } else {
      line.raw += ch;
      stepTrailing(line, ch, open);
    }
  }
  line.cr = cr;
}

function opensFence(line: TLine): boolean {
  return (
    line.ph === 'i0' || line.ph === 'i1' || line.ph === 'i2' || (line.ph === 'fence' && line.n >= 3)
  );
}

function closesFence(line: TLine, open: OpenFence): boolean {
  return (line.ph === 'close' || line.ph === 'trail') && line.n >= open.len;
}

function closingRun(open: OpenFence, closed: boolean): MarkdownCodeRun {
  return { type: 'code', code: open.code, language: open.lang, closed };
}

function commitTrailingLine(state: ScannerState, line: TLine): void {
  if (state.open !== null) {
    const open = state.open;
    if (closesFence(line, open)) {
      state.runs.push(closingRun(open, true));
      state.open = null;
    } else {
      open.code = open.has ? `${open.code}\n${line.raw}` : line.raw;
      open.has = true;
    }
    return;
  }
  if (opensFence(line)) {
    pushText(state);
    state.open = { char: line.ch, len: line.n, lang: line.lang, code: '', has: false };
    return;
  }
  state.text += line.cr ? `${line.raw}\r\n` : `${line.raw}\n`;
}

type ScanResult = { state: ScannerState; trailing: TLine | null; stableLength: number };

type ScanInput = {
  raw: string;
  from: number;
  state: ScannerState;
  trailing: TLine | null;
  stableLength: number;
};

function scanFences({ raw, from, state, trailing, stableLength }: ScanInput): ScanResult {
  let cursor = from;
  let line = trailing;
  let stable = stableLength;
  while (cursor < raw.length) {
    const newline = raw.indexOf('\n', cursor);
    if (newline === -1) {
      line ??= createTrailingLine(state);
      feedTrailingSegment(line, raw.slice(cursor), state.open);
      break;
    }
    line ??= createTrailingLine(state);
    if (newline > cursor) {
      feedTrailingSegment(line, raw.slice(cursor, newline), state.open);
    }
    commitTrailingLine(state, line);
    line = null;
    cursor = newline + 1;
    stable = cursor;
  }
  return { state, trailing: line, stableLength: stable };
}

type FinishedRuns = { runs: MarkdownRun[]; committedRuns: number };

function finishRuns(state: ScannerState, trailing: TLine | null): FinishedRuns {
  const runs = state.runs;
  const committedRuns = runs.length;
  const open = state.open;
  if (open !== null) {
    if (trailing === null) {
      runs.push(closingRun(open, false));
    } else if (closesFence(trailing, open)) {
      runs.push(closingRun(open, true));
    } else {
      const code = open.has ? `${open.code}\n${trailing.raw}` : trailing.raw;
      runs.push({ type: 'code', code, language: open.lang, closed: false });
    }
    return { runs, committedRuns };
  }
  if (trailing !== null && opensFence(trailing)) {
    if (state.text.length > 0) {
      runs.push({ type: 'text', raw: state.text });
    }
    runs.push({ type: 'code', code: '', language: trailing.lang, closed: false });
    return { runs, committedRuns };
  }
  let tail = '';
  if (trailing !== null) {
    tail = trailing.cr ? `${trailing.raw}\r` : trailing.raw;
  }
  const text = state.text + tail;
  if (text.length > 0) {
    runs.push({ type: 'text', raw: text });
  }
  return { runs, committedRuns };
}

/** Samples a bounded fingerprint of `raw`; see `splitMarkdownFencesIncremental`. */
function anchorsOf(raw: string): readonly RawAnchor[] {
  const width = Math.min(ANCHOR_WIDTH, raw.length);
  if (width === 0) {
    return [{ at: 0, value: '' }];
  }
  const lastStart = raw.length - width;
  const anchors: RawAnchor[] = [];
  let previousAt = -1;
  for (let index = 0; index < ANCHOR_SAMPLES; index += 1) {
    const at = Math.round((lastStart * index) / (ANCHOR_SAMPLES - 1));
    if (at !== previousAt) {
      anchors.push({ at, value: raw.slice(at, at + width) });
      previousAt = at;
    }
  }
  return anchors;
}

function canContinue(raw: string, previous: MarkdownFencesSnapshot): boolean {
  if (
    previous.anchors === undefined ||
    previous.trailing === undefined ||
    previous.committedRuns === undefined
  ) {
    return false;
  }
  const previousLength = previous.raw.length;
  if (raw.length <= previousLength || previous.stableLength > previousLength) {
    return false;
  }
  return previous.anchors.every(anchor => raw.startsWith(anchor.value, anchor.at));
}

function withSnapshot(runs: MarkdownRun[], snapshot: MarkdownFencesSnapshot): IncrementalResult {
  Object.defineProperty(runs, 'runs', { value: runs, enumerable: false });
  Object.defineProperty(runs, 'snapshot', { value: snapshot, enumerable: false });
  return runs as IncrementalResult;
}

/**
 * Split a markdown run into its text runs and its top-level fenced code blocks.
 * Only a fence starting at column 0 is taken; an unclosed fence runs to the end
 * and reports `closed: false`.
 */
export function splitMarkdownFences(raw: string): MarkdownRun[] {
  const state = emptyState();
  const scanned = scanFences({ raw, from: 0, state, trailing: null, stableLength: 0 });
  return finishRuns(scanned.state, scanned.trailing).runs;
}

/**
 * The streaming form of `splitMarkdownFences`: when `raw` extends the previous
 * snapshot's value, only the appended suffix is scanned while committed runs,
 * the open-fence state and the trailing partial line are reused.
 *
 * Continuation is validated with a bounded anchor budget: up to
 * `ANCHOR_SAMPLES` samples of `ANCHOR_WIDTH` characters. A replacement that
 * changes any sampled anchor starts over from an empty state. The output
 * matches `splitMarkdownFences(raw)` for appends and for replacements that
 * change a sampled anchor; because the check is bounded, a longer replacement
 * that leaves every sampled anchor intact is treated as an append and its
 * changed interior is not rescanned.
 */
export function splitMarkdownFencesIncremental(
  raw: string,
  previous?: MarkdownFencesSnapshot
): IncrementalResult {
  const canAppend = previous !== undefined && canContinue(raw, previous);
  let state = emptyState();
  let trailing: TLine | null = null;
  let from = 0;
  let stableLength = 0;
  if (canAppend) {
    state = copyCommittedState(previous);
    trailing = previous.trailing ? { ...previous.trailing } : null;
    from = previous.raw.length;
    stableLength = previous.stableLength;
  }
  const scanned = scanFences({ raw, from, state, trailing, stableLength });
  const finished = finishRuns(scanned.state, scanned.trailing);
  const snapshot: MarkdownFencesSnapshot = {
    raw,
    stableLength: scanned.stableLength,
    state: scanned.state,
    committedRuns: finished.committedRuns,
    trailing: scanned.trailing,
    anchors: anchorsOf(raw),
  };
  return withSnapshot(finished.runs, snapshot);
}
