/* eslint-disable max-lines -- incremental fence splitting keeps scanner state, prefix continuity, and run materialization together. */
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
const WHITESPACE = /\s/;
const LINE_TERMINATORS = new Set(['\n', '\r', '\u2028', '\u2029']);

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

type TextChunkNode = {
  readonly text: string;
  readonly previous: TextChunkNode | null;
};

/** An immutable, append-only string built from chunks without copying its prefix. */
type TextChunks = {
  readonly head: TextChunkNode | null;
  readonly length: number;
};

const EMPTY_TEXT: TextChunks = { head: null, length: 0 };

function appendText(chunks: TextChunks, text: string): TextChunks {
  if (text.length === 0) {
    return chunks;
  }
  return {
    head: { text, previous: chunks.head },
    length: chunks.length + text.length,
  };
}

function collectTextPieces(chunks: TextChunks, pieces: string[]): void {
  const reversed: string[] = [];
  for (let node = chunks.head; node !== null; node = node.previous) {
    reversed.push(node.text);
  }
  for (let index = reversed.length - 1; index >= 0; index -= 1) {
    const piece = reversed[index];
    if (piece !== undefined && piece.length > 0) {
      pieces.push(piece);
    }
  }
}

/** Joins chunks in order, copying only when it produces the result. */
function joinTextChunks(chunks: TextChunks): string {
  const pieces: string[] = [];
  collectTextPieces(chunks, pieces);
  return pieces.join('');
}

/** Joins two chunked texts around an optional literal separator. */
function joinTwoTextChunks(first: TextChunks, second: TextChunks, separator?: string): string {
  const pieces: string[] = [];
  collectTextPieces(first, pieces);
  if (separator !== undefined && separator.length > 0) {
    pieces.push(separator);
  }
  collectTextPieces(second, pieces);
  return pieces.join('');
}

/** Joins a chunked text and a trailing literal substring when a line completes. */
function joinTextChunksAndLiteral(chunks: TextChunks, literal: string): string {
  const pieces: string[] = [];
  collectTextPieces(chunks, pieces);
  if (literal.length > 0) {
    pieces.push(literal);
  }
  return pieces.join('');
}

/** The scanner state committed through the last newline of a previous value. */
type FenceOpenState = {
  fenceChar: string;
  fenceLength: number;
  language: string | null;
  code: TextChunks;
  hasLines: boolean;
};

type RunNode = {
  readonly runs: readonly MarkdownRun[];
  readonly previous: RunNode | null;
};

type FenceScannerState = {
  runs: RunNode | null;
  runsFlat: readonly MarkdownRun[] | null;
  text: TextChunks;
  openFence: FenceOpenState | null;
};

/**
 * A fixed-size guard for the append boundary. Short values keep their exact
 * text; long values keep a few fixed-size windows spanning the head, the
 * middle, the stable prefix tail and the end of the value. Checking it never
 * reads the whole previous value, so it rejects obvious replacements cheaply
 * while the caller's append contract guarantees the rest of the prefix.
 */
type PrefixWindow = { offset: number; text: string };
type PrefixFingerprint =
  | { kind: 'exact'; text: string }
  | { kind: 'windows'; windows: readonly PrefixWindow[] };

const PREFIX_WINDOW_SIZE = 32;
const PREFIX_EXACT_LIMIT = PREFIX_WINDOW_SIZE * 4;

/**
 * The trailing partial line's opening-fence classification, advanced one
 * appended character at a time so an append never rescans what already arrived.
 */
type OpeningScan = {
  kind: 'opening';
  phase: 'fence' | 'info';
  fenceChar: string;
  fenceCount: number;
  tokenPhase: 'leading' | 'token' | 'done';
  token: TextChunks;
};

/** The trailing partial line's closing-fence classification. */
type ClosingScan = {
  kind: 'closing';
  phase: 'indent' | 'fence' | 'trailing';
  indent: number;
  fenceChar: string;
  fenceCount: number;
};

type LineScan = OpeningScan | ClosingScan;

type TrailingLine = {
  /** Exact partial line text, including any trailing `\r`. */
  raw: TextChunks;
  /** `raw` with a single trailing `\r` removed, as `applyLine` sees it. */
  body: TextChunks;
  hadCr: boolean;
  /** Null once the line can no longer be an opening or closing fence line. */
  scan: LineScan | null;
};

type ScannedFences = {
  state: FenceScannerState;
  trailing: TrailingLine | null;
  stableLength: number;
};

/**
 * The prefix state `splitMarkdownFencesIncremental` reuses on a streaming
 * append. `stableLength` is the offset just past the last newline in `raw`:
 * everything before it is final, while the partial last line is tracked
 * incrementally in `trailing`.
 */
export type MarkdownFencesSnapshot = {
  raw: string;
  stableLength: number;
  state: FenceScannerState;
  trailing: TrailingLine | null;
  fingerprint: PrefixFingerprint;
};

/** A streaming fence split plus the snapshot the next append reuses. */
type MarkdownFencesIncrementalResult = MarkdownRun[] & {
  readonly runs: MarkdownRun[];
  readonly snapshot: MarkdownFencesSnapshot;
};

function emptyScannerState(): FenceScannerState {
  return { runs: null, runsFlat: null, text: EMPTY_TEXT, openFence: null };
}

function cloneScannerState(state: FenceScannerState): FenceScannerState {
  return {
    runs: state.runs,
    runsFlat: state.runsFlat,
    text: state.text,
    openFence: state.openFence === null ? null : { ...state.openFence },
  };
}

function commitRuns(state: FenceScannerState, added: MarkdownRun[]): FenceScannerState {
  if (added.length > 0) {
    state.runs = { runs: added, previous: state.runs };
    state.runsFlat = null;
  }
  return state;
}

function pushText(state: FenceScannerState, added: MarkdownRun[]): void {
  if (state.text.length === 0) {
    return;
  }
  added.push({ type: 'text', raw: joinTextChunks(state.text) });
  state.text = EMPTY_TEXT;
}

/** Processes one source line, with `lineText` already stripped of a trailing `\r`. */
function applyLine(state: FenceScannerState, added: MarkdownRun[], rawLine: string): void {
  const lineText = lineTextOfCompletedLine(rawLine);
  if (state.openFence !== null) {
    const open = state.openFence;
    if (closesFence(lineText, open.fenceChar, open.fenceLength)) {
      added.push({
        type: 'code',
        code: joinTextChunks(open.code),
        language: open.language,
        closed: true,
      });
      state.openFence = null;
    } else {
      if (open.hasLines) {
        open.code = appendText(open.code, '\n');
      }
      open.code = appendText(open.code, lineText);
      open.hasLines = true;
    }
    return;
  }

  const opening = openingFence(lineText);
  if (opening !== null) {
    pushText(state, added);
    state.openFence = {
      fenceChar: opening.fenceChar,
      fenceLength: opening.fenceLength,
      language: languageOf(opening.info),
      code: EMPTY_TEXT,
      hasLines: false,
    };
    return;
  }

  state.text = appendText(state.text, rawLine);
}

function isWhitespace(character: string): boolean {
  return WHITESPACE.test(character);
}

function initialLineScan(openFence: FenceOpenState | null): LineScan {
  if (openFence !== null) {
    return {
      kind: 'closing',
      phase: 'indent',
      indent: 0,
      fenceChar: '',
      fenceCount: 0,
    };
  }
  return {
    kind: 'opening',
    phase: 'fence',
    fenceChar: '',
    fenceCount: 0,
    tokenPhase: 'leading',
    token: EMPTY_TEXT,
  };
}

function cloneLineScan(scan: LineScan): LineScan {
  return { ...scan };
}

function feedClosingScan(scan: ClosingScan, character: string): ClosingScan | null {
  if (scan.phase === 'indent') {
    if (character === ' ') {
      scan.indent += 1;
      return scan.indent > 3 ? null : scan;
    }
    if (character === '`' || character === '~') {
      scan.phase = 'fence';
      scan.fenceChar = character;
      scan.fenceCount = 1;
      return scan;
    }
    return null;
  }
  if (scan.phase === 'fence') {
    if (character === scan.fenceChar) {
      scan.fenceCount += 1;
      return scan;
    }
    if (character === ' ' || character === '\t') {
      if (scan.fenceCount < 3) {
        return null;
      }
      scan.phase = 'trailing';
      return scan;
    }
    return null;
  }
  return character === ' ' || character === '\t' ? scan : null;
}

function feedOpeningInfo(scan: OpeningScan, character: string): OpeningScan | null {
  // The completed-line regex uses `.`, so a line terminator ends the possible
  // match and leaves the line as text; mirror that for the trailing line.
  if (LINE_TERMINATORS.has(character)) {
    return null;
  }
  if (scan.fenceChar === '`' && character === '`') {
    return null;
  }
  if (scan.tokenPhase === 'leading') {
    if (!isWhitespace(character)) {
      scan.tokenPhase = 'token';
      scan.token = appendText(EMPTY_TEXT, character);
    }
  } else if (scan.tokenPhase === 'token') {
    if (isWhitespace(character)) {
      scan.tokenPhase = 'done';
    } else {
      scan.token = appendText(scan.token, character);
    }
  }
  return scan;
}

function feedOpeningScan(scan: OpeningScan, character: string): OpeningScan | null {
  if (scan.phase === 'info') {
    return feedOpeningInfo(scan, character);
  }
  if (scan.fenceCount === 0) {
    if (character !== '`' && character !== '~') {
      return null;
    }
    scan.fenceChar = character;
    scan.fenceCount = 1;
    return scan;
  }
  if (character === scan.fenceChar) {
    scan.fenceCount += 1;
    return scan;
  }
  if (scan.fenceCount < 3) {
    return null;
  }
  scan.phase = 'info';
  return feedOpeningInfo(scan, character);
}

function feedLineScan(scan: LineScan, character: string): LineScan | null {
  return scan.kind === 'closing'
    ? feedClosingScan(scan, character)
    : feedOpeningScan(scan, character);
}

/**
 * Advances the trailing partial line with only the appended suffix. A leading
 * carriage return that was stripped before becomes a body character once more
 * text follows it, so it is fed to the line classifier at that point.
 */
function advanceTrailing(
  previous: TrailingLine | null,
  chunk: string,
  openFence: FenceOpenState | null
): TrailingLine | null {
  if (chunk.length === 0) {
    return previous;
  }
  const hadCr = chunk.endsWith('\r');
  const chunkBody = hadCr ? chunk.slice(0, -1) : chunk;
  const oldHadCr = previous?.hadCr ?? false;
  const oldRaw = previous?.raw ?? EMPTY_TEXT;
  let body = previous?.body ?? EMPTY_TEXT;
  let scan: LineScan | null = null;
  if (previous === null) {
    scan = initialLineScan(openFence);
  } else if (previous.scan === null) {
    scan = null;
  } else {
    scan = cloneLineScan(previous.scan);
  }

  if (scan !== null && oldHadCr) {
    scan = feedLineScan(scan, '\r');
  }
  if (scan !== null) {
    for (let index = 0; index < chunkBody.length && scan !== null; index += 1) {
      scan = feedLineScan(scan, chunkBody.charAt(index));
    }
  }

  if (oldHadCr) {
    body = appendText(body, '\r');
  }
  body = appendText(body, chunkBody);
  return {
    raw: appendText(oldRaw, chunk),
    body,
    hadCr,
    scan,
  };
}

function trailingClosesFence(scan: LineScan | null, open: FenceOpenState): boolean {
  if (scan?.kind !== 'closing' || scan.phase === 'indent') {
    return false;
  }
  return (
    scan.fenceChar === open.fenceChar && scan.fenceCount >= open.fenceLength && scan.fenceCount >= 3
  );
}

function trailingOpening(scan: LineScan | null): { language: string | null } | undefined {
  if (scan?.kind !== 'opening') {
    return undefined;
  }
  if (scan.phase === 'fence') {
    return scan.fenceCount >= 3 ? { language: null } : undefined;
  }
  return { language: scan.tokenPhase === 'leading' ? null : joinTextChunks(scan.token) };
}

function lineTextOfCompletedLine(rawLine: string): string {
  return rawLine.endsWith('\r\n') ? rawLine.slice(0, -2) : rawLine.slice(0, -1);
}

function scanFrom(raw: string, state: FenceScannerState, cursor: number): ScannedFences {
  const added: MarkdownRun[] = [];
  let position = cursor;
  while (position < raw.length) {
    const newline = raw.indexOf('\n', position);
    if (newline === -1) {
      const partial = raw.slice(position);
      return {
        state: commitRuns(state, added),
        trailing: advanceTrailing(null, partial, state.openFence),
        stableLength: position,
      };
    }
    const end = newline + 1;
    const rawLine = raw.slice(position, end);
    applyLine(state, added, rawLine);
    position = end;
  }
  return { state: commitRuns(state, added), trailing: null, stableLength: position };
}

function scanAppend(raw: string, previous: MarkdownFencesSnapshot): ScannedFences {
  const appendFrom = previous.raw.length;
  const suffix = raw.slice(appendFrom);
  const firstNewline = suffix.indexOf('\n');
  if (firstNewline === -1) {
    return {
      state: previous.state,
      trailing: advanceTrailing(previous.trailing, suffix, previous.state.openFence),
      stableLength: previous.stableLength,
    };
  }

  const state = cloneScannerState(previous.state);
  const added: MarkdownRun[] = [];
  const firstLineRaw =
    previous.trailing === null
      ? suffix.slice(0, firstNewline + 1)
      : joinTextChunksAndLiteral(previous.trailing.raw, suffix.slice(0, firstNewline + 1));
  applyLine(state, added, firstLineRaw);
  let cursor = firstNewline + 1;

  while (cursor < suffix.length) {
    const newline = suffix.indexOf('\n', cursor);
    if (newline === -1) {
      const remainder = suffix.slice(cursor);
      return {
        state: commitRuns(state, added),
        trailing: advanceTrailing(null, remainder, state.openFence),
        stableLength: appendFrom + cursor,
      };
    }
    const rawLine = suffix.slice(cursor, newline + 1);
    applyLine(state, added, rawLine);
    cursor = newline + 1;
  }
  return { state: commitRuns(state, added), trailing: null, stableLength: raw.length };
}

function createPrefixFingerprint(raw: string, stableLength: number): PrefixFingerprint {
  if (raw.length <= PREFIX_EXACT_LIMIT) {
    return { kind: 'exact', text: raw };
  }
  const offsets = new Set<number>([
    0,
    raw.length - PREFIX_WINDOW_SIZE,
    stableLength > PREFIX_WINDOW_SIZE ? stableLength - PREFIX_WINDOW_SIZE : 0,
    Math.floor((raw.length - PREFIX_WINDOW_SIZE) / 2),
  ]);
  const windows: PrefixWindow[] = [];
  for (const offset of offsets) {
    windows.push({ offset, text: raw.slice(offset, offset + PREFIX_WINDOW_SIZE) });
  }
  return { kind: 'windows', windows };
}

function matchesPrefix(raw: string, previous: MarkdownFencesSnapshot): boolean {
  // This is a bounded rejection guard, not a proof that a long value extends
  // the previous one; `splitMarkdownFencesIncremental` documents that append
  // contract for callers.
  if (
    raw.length < previous.raw.length ||
    previous.stableLength > previous.raw.length ||
    previous.stableLength < 0
  ) {
    return false;
  }
  if (raw.length === previous.raw.length) {
    // Equal-length values are either identical or a replacement within the
    // same prefix; a full comparison here keeps same-length edits exact.
    if (raw !== previous.raw) {
      return false;
    }
    return true;
  }
  const fingerprint = previous.fingerprint;
  if (fingerprint.kind === 'exact') {
    return raw.startsWith(fingerprint.text);
  }
  for (const window of fingerprint.windows) {
    if (!raw.startsWith(window.text, window.offset)) {
      return false;
    }
  }
  return true;
}

function flattenRuns(state: FenceScannerState): readonly MarkdownRun[] {
  if (state.runsFlat !== null) {
    return state.runsFlat;
  }
  const chunks: RunNode[] = [];
  for (let node = state.runs; node !== null; node = node.previous) {
    chunks.push(node);
  }
  const runs: MarkdownRun[] = [];
  for (let index = chunks.length - 1; index >= 0; index -= 1) {
    const chunk = chunks[index];
    if (chunk !== undefined) {
      for (const run of chunk.runs) {
        runs.push(run);
      }
    }
  }
  state.runsFlat = runs;
  return runs;
}

function materializeRuns(state: FenceScannerState, trailing: TrailingLine | null): MarkdownRun[] {
  const committed = flattenRuns(state);
  const runs: MarkdownRun[] = committed.length === 0 ? [] : [...committed];
  if (trailing === null) {
    if (state.openFence !== null) {
      runs.push({
        type: 'code',
        code: joinTextChunks(state.openFence.code),
        language: state.openFence.language,
        closed: false,
      });
    } else if (state.text.length > 0) {
      runs.push({ type: 'text', raw: joinTextChunks(state.text) });
    }
    return runs;
  }

  if (state.openFence !== null) {
    const open = state.openFence;
    if (trailingClosesFence(trailing.scan, open)) {
      runs.push({
        type: 'code',
        code: joinTextChunks(open.code),
        language: open.language,
        closed: true,
      });
    } else {
      runs.push({
        type: 'code',
        code: open.hasLines
          ? joinTwoTextChunks(open.code, trailing.body, '\n')
          : joinTextChunks(trailing.body),
        language: open.language,
        closed: false,
      });
    }
    return runs;
  }

  const opening = trailingOpening(trailing.scan);
  if (opening === undefined) {
    const raw = joinTwoTextChunks(state.text, trailing.raw);
    if (raw.length > 0) {
      runs.push({ type: 'text', raw });
    }
    return runs;
  }
  if (state.text.length > 0) {
    runs.push({ type: 'text', raw: joinTextChunks(state.text) });
  }
  runs.push({ type: 'code', code: '', language: opening.language, closed: false });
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
  const state = emptyScannerState();
  const scanned = scanFrom(raw, state, 0);
  return materializeRuns(scanned.state, scanned.trailing);
}

/**
 * The streaming form of `splitMarkdownFences`: when `raw` extends the previous
 * snapshot's value, only the text from the previous newline boundary is
 * scanned, and the completed runs and open-fence state are reused. The output
 * is byte-for-byte identical to `splitMarkdownFences(raw)`.
 *
 * Append contract: callers must pass `previous` only when `raw` extends
 * `previous.raw` byte for byte (`raw.startsWith(previous.raw)`). When that
 * precondition holds the result is identical to `splitMarkdownFences(raw)`.
 * Short values, same-length edits and changes inside the sampled continuity
 * windows restart from an empty state as a best-effort guard, but detecting an
 * arbitrary mid-prefix edit of a long value would require reading the whole
 * previous value on every publish. A caller that may observe a replacement must
 * verify the prefix itself (or call `splitMarkdownFences`) instead of passing a
 * stale snapshot; behavior for an undetected mid-prefix edit is unspecified.
 */
export function splitMarkdownFencesIncremental(
  raw: string,
  previous?: MarkdownFencesSnapshot
): MarkdownFencesIncrementalResult {
  const scanned =
    previous !== undefined && matchesPrefix(raw, previous)
      ? scanAppend(raw, previous)
      : scanFrom(raw, emptyScannerState(), 0);
  const { state, trailing, stableLength } = scanned;
  const snapshot: MarkdownFencesSnapshot = {
    raw,
    stableLength,
    state,
    trailing,
    fingerprint: createPrefixFingerprint(raw, stableLength),
  };
  return withSnapshot(materializeRuns(state, trailing), snapshot);
}
