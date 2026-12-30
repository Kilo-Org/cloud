import type { SelectedLineRange } from '@pierre/diffs';
import {
  getSelectionError,
  MAX_WORKTREE_REVIEW_SELECTION_LINES,
  type WorktreeReviewResult,
} from './worktree-review';

const rowSelector =
  '[data-code][data-unified] > [data-content] > [data-line], [data-code][data-deletions] > [data-content] > [data-line], [data-code][data-additions] > [data-content] > [data-line]';

const observedAttributes = [
  'data-line',
  'data-line-type',
  'data-line-index',
  'data-code',
  'data-deletions',
  'data-additions',
];

const MAX_CACHED_ROOTS = 16;
const ROOT_CACHE_TTL_MS = 5_000;

type SelectionSide = 'additions' | 'deletions';
type SelectionResult = WorktreeReviewResult<SelectedLineRange | null>;

type IndexedRow = {
  side: SelectionSide;
  line: number;
  unifiedIndex: number;
};

type RowIndex = {
  rows: IndexedRow[];
  bySide: Record<SelectionSide, Map<number, number>>;
  observer: MutationObserver;
  createdAt: number;
};

const rowIndexCache = new Map<ShadowRoot, RowIndex>();

function codeRows(root: ShadowRoot): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(rowSelector));
}

function rowSide(row: HTMLElement): SelectionSide {
  const lineType = row.getAttribute('data-line-type');
  if (lineType === 'change-deletion') return 'deletions';
  if (lineType === 'change-addition') return 'additions';
  return row.closest('[data-code]')?.getAttribute('data-deletions') != null
    ? 'deletions'
    : 'additions';
}

function rowUnifiedIndex(row: HTMLElement): number {
  const unifiedIndexValue = row.getAttribute('data-line-index');
  const unifiedIndexPart = unifiedIndexValue?.split(',')[0]?.trim();
  return unifiedIndexPart ? Number(unifiedIndexPart) : Number.NaN;
}

function indexRow(row: HTMLElement): IndexedRow {
  return {
    side: rowSide(row),
    line: Number(row.getAttribute('data-line')),
    unifiedIndex: rowUnifiedIndex(row),
  };
}

function rangeForRows(rows: HTMLElement[], start: number, end: number): SelectionResult {
  const selected = rows.slice(Math.min(start, end), Math.max(start, end) + 1);
  const first = selected[0];
  const last = selected.at(-1);
  if (start < 0 || end < 0 || !first || !last) return { ok: true, value: null };
  if (selected.length > MAX_WORKTREE_REVIEW_SELECTION_LINES) {
    return {
      ok: false,
      error: `Select no more than ${MAX_WORKTREE_REVIEW_SELECTION_LINES} lines per comment.`,
    };
  }
  const lineNumbers: number[] = [];
  const unifiedIndexes: number[] = [];
  for (const row of selected) {
    const lineNumber = Number(row.getAttribute('data-line'));
    const unifiedIndex = rowUnifiedIndex(row);
    if (!Number.isSafeInteger(lineNumber) || lineNumber <= 0) {
      return { ok: false, error: 'Select lines in the displayed saved diff.' };
    }
    if (!Number.isSafeInteger(unifiedIndex)) {
      return {
        ok: false,
        error: 'The selection crosses hidden lines. Expand them before commenting.',
      };
    }
    lineNumbers.push(lineNumber);
    unifiedIndexes.push(unifiedIndex);
  }
  for (let index = 1; index < unifiedIndexes.length; index += 1) {
    if (unifiedIndexes[index] !== unifiedIndexes[index - 1] + 1) {
      return {
        ok: false,
        error: 'The selection crosses hidden lines. Expand them before commenting.',
      };
    }
  }
  const side = rowSide(first);
  const startLine = lineNumbers[0];
  const endLine = lineNumbers.at(-1);
  if (startLine === undefined || endLine === undefined) {
    return { ok: true, value: null };
  }
  const value: SelectedLineRange = {
    side,
    start: startLine,
    end: endLine,
    ...(rowSide(last) === side ? {} : { endSide: rowSide(last) }),
  };
  return { ok: true, value };
}

function rangeForIndexedRows(index: RowIndex, start: number, end: number): SelectionResult {
  const from = Math.min(start, end);
  const to = Math.max(start, end);
  const first = index.rows[from];
  const last = index.rows[to];
  if (start < 0 || end < 0 || !first || !last) return { ok: true, value: null };
  if (to - from + 1 > MAX_WORKTREE_REVIEW_SELECTION_LINES) {
    return {
      ok: false,
      error: `Select no more than ${MAX_WORKTREE_REVIEW_SELECTION_LINES} lines per comment.`,
    };
  }
  for (let position = from; position <= to; position += 1) {
    const row = index.rows[position];
    if (!row || !Number.isSafeInteger(row.line) || row.line <= 0) {
      return { ok: false, error: 'Select lines in the displayed saved diff.' };
    }
    if (!Number.isSafeInteger(row.unifiedIndex)) {
      return {
        ok: false,
        error: 'The selection crosses hidden lines. Expand them before commenting.',
      };
    }
  }
  for (let position = from + 1; position <= to; position += 1) {
    const current = index.rows[position];
    const previous = index.rows[position - 1];
    if (!current || !previous || current.unifiedIndex !== previous.unifiedIndex + 1) {
      return {
        ok: false,
        error: 'The selection crosses hidden lines. Expand them before commenting.',
      };
    }
  }
  const side = first.side;
  const value: SelectedLineRange = {
    side,
    start: first.line,
    end: last.line,
    ...(last.side === side ? {} : { endSide: last.side }),
  };
  return { ok: true, value };
}

function mutationObserverFor(root: ShadowRoot): typeof MutationObserver | undefined {
  const view = root.ownerDocument?.defaultView;
  if (view) {
    return (view as Window & typeof globalThis).MutationObserver;
  }
  return typeof MutationObserver === 'undefined' ? undefined : MutationObserver;
}

function invalidateRoot(root: ShadowRoot, entry: RowIndex) {
  if (rowIndexCache.get(root) !== entry) return;
  rowIndexCache.delete(root);
  entry.observer.disconnect();
}

function buildRowIndex(root: ShadowRoot, Observer: typeof MutationObserver): RowIndex {
  const rows = codeRows(root).map(indexRow);
  const bySide: Record<SelectionSide, Map<number, number>> = {
    additions: new Map(),
    deletions: new Map(),
  };
  rows.forEach((row, position) => {
    const sideMap = bySide[row.side];
    if (!sideMap.has(row.line)) sideMap.set(row.line, position);
  });
  const entry: RowIndex = {
    rows,
    bySide,
    observer: undefined as unknown as MutationObserver,
    createdAt: Date.now(),
  };
  const observer = new Observer(() => {
    invalidateRoot(root, entry);
  });
  entry.observer = observer;
  observer.observe(root as unknown as Node, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: observedAttributes,
  });
  return entry;
}

function storeRowIndex(root: ShadowRoot, entry: RowIndex) {
  while (rowIndexCache.size >= MAX_CACHED_ROOTS) {
    const oldestRoot = rowIndexCache.keys().next().value;
    if (oldestRoot === undefined) break;
    const oldestEntry = rowIndexCache.get(oldestRoot);
    rowIndexCache.delete(oldestRoot);
    oldestEntry?.observer.disconnect();
  }
  rowIndexCache.set(root, entry);
}

function cachedRowIndex(root: ShadowRoot): RowIndex | null {
  const Observer = mutationObserverFor(root);
  if (!Observer) return null;
  const now = Date.now();
  const existing = rowIndexCache.get(root);
  if (existing) {
    if (now - existing.createdAt > ROOT_CACHE_TTL_MS) {
      invalidateRoot(root, existing);
    } else if (existing.observer.takeRecords().length > 0) {
      invalidateRoot(root, existing);
    } else {
      rowIndexCache.delete(root);
      rowIndexCache.set(root, existing);
      return existing;
    }
  }
  const entry = buildRowIndex(root, Observer);
  storeRowIndex(root, entry);
  return entry;
}

export function validateWorktreeReviewRenderedRange(
  root: ShadowRoot,
  selection: SelectedLineRange
): SelectionResult {
  const selectionError = getSelectionError(selection);
  if (selectionError) return { ok: false, error: selectionError };
  const index = cachedRowIndex(root);
  if (index) {
    const side = selection.side as SelectionSide;
    const endSide = selection.endSide ?? side;
    const start = index.bySide[side].get(selection.start);
    const end = index.bySide[endSide].get(selection.end);
    if (start === undefined || end === undefined) {
      return { ok: false, error: 'Select lines in the displayed saved diff.' };
    }
    return rangeForIndexedRows(index, start, end);
  }
  const rows = codeRows(root);
  const start = rows.findIndex(
    row =>
      rowSide(row) === selection.side && Number(row.getAttribute('data-line')) === selection.start
  );
  const endSide = selection.endSide ?? selection.side;
  const end = rows.findIndex(
    row => rowSide(row) === endSide && Number(row.getAttribute('data-line')) === selection.end
  );
  if (start < 0 || end < 0) {
    return { ok: false, error: 'Select lines in the displayed saved diff.' };
  }
  return rangeForRows(rows, start, end);
}
