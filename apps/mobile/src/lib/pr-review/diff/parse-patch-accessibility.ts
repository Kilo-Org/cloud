// Localized screen-reader copy for parsed diff lines.
//
// Kept apart from `parse-patch.ts` so the parser itself stays pure (no React
// or i18n module initialization) for plain-Node callers and pure contracts.

import { i18n } from '@/i18n';

import { diffLineNumber, type DiffLineType, type ParsedDiffLine } from './parse-patch';

/**
 * The status word for a diff line. Used in accessibility labels and any
 * future surface that needs to describe the line type in prose.
 */
export function diffLineStatusWord(type: DiffLineType): string {
  if (type === 'add') {
    return i18n.t('common.added');
  }
  if (type === 'del') {
    return i18n.t('common.deleted');
  }
  return i18n.t('prReview.diff.statusContext');
}

/**
 * Build a screen-reader label for a diff line. Always includes BOTH the
 * status word ("Added" / "Deleted" / "Context") AND the line text — the
 * status word is the non-color signal, the line text is what the line
 * actually contains.
 *
 * The line number is included when known (helps orient the listener in
 * a long diff) but is omitted for synthetic lines without a number.
 *
 * Empty / whitespace-only text is rendered as `(empty)` so the listener
 * hears a meaningful token instead of a silent label.
 */
export function buildDiffLineAccessibilityLabel(line: ParsedDiffLine): string {
  const status = diffLineStatusWord(line.type);
  const lineNumber = diffLineNumber(line);
  const trimmed = line.text.trim();
  const text = trimmed === '' ? i18n.t('prReview.diff.emptyLine') : line.text;
  if (lineNumber === undefined) {
    return i18n.t('prReview.diff.lineLabelNoNumber', { status, text });
  }
  return i18n.t('prReview.diff.lineLabel', { status, line: lineNumber, text });
}
