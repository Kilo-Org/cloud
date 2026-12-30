import type { SelectedLineRange } from '@pierre/diffs';
import {
  getSelectionError,
  MAX_WORKTREE_REVIEW_SELECTION_LINES,
  type WorktreeReviewResult,
} from './worktree-review';

const rowSelector =
  '[data-code][data-unified] > [data-content] > [data-line], [data-code][data-deletions] > [data-content] > [data-line], [data-code][data-additions] > [data-content] > [data-line]';

type SelectionResult = WorktreeReviewResult<SelectedLineRange | null>;

function codeRows(root: ShadowRoot): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(rowSelector));
}

export type WorktreeReviewRenderedIndex = {
  rows: HTMLElement[];
  endpoints: Map<string, number>;
};

function endpointKey(side: string | undefined, line: number) {
  return `${side}:${line}`;
}

export function buildWorktreeReviewRenderedIndex(root: ShadowRoot): WorktreeReviewRenderedIndex {
  const rows = codeRows(root);
  const endpoints = new Map<string, number>();
  rows.forEach((row, index) => {
    const key = endpointKey(rowSide(row), Number(row.getAttribute('data-line')));
    if (!endpoints.has(key)) endpoints.set(key, index);
  });
  return { rows, endpoints };
}

function rowSide(row: HTMLElement) {
  const lineType = row.getAttribute('data-line-type');
  if (lineType === 'change-deletion') return 'deletions';
  if (lineType === 'change-addition') return 'additions';
  return row.closest('[data-code]')?.getAttribute('data-deletions') != null
    ? 'deletions'
    : 'additions';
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
    const unifiedIndexValue = row.getAttribute('data-line-index');
    const unifiedIndexPart = unifiedIndexValue?.split(',')[0]?.trim();
    const unifiedIndex = unifiedIndexPart ? Number(unifiedIndexPart) : Number.NaN;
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

export function validateWorktreeReviewRenderedRange(
  root: ShadowRoot,
  selection: SelectedLineRange,
  renderedIndex?: WorktreeReviewRenderedIndex
): SelectionResult {
  const selectionError = getSelectionError(selection);
  if (selectionError) return { ok: false, error: selectionError };
  const index = renderedIndex ?? buildWorktreeReviewRenderedIndex(root);
  const start = index.endpoints.get(endpointKey(selection.side, selection.start)) ?? -1;
  const endSide = selection.endSide ?? selection.side;
  const end = index.endpoints.get(endpointKey(endSide, selection.end)) ?? -1;
  if (start < 0 || end < 0) {
    return { ok: false, error: 'Select lines in the displayed saved diff.' };
  }
  return rangeForRows(index.rows, start, end);
}
