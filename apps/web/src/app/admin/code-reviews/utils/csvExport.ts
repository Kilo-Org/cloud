/**
 * CSV Export utility for Code Reviews
 *
 * Handles CSV generation and download with proper escaping
 * and protection against formula injection attacks.
 */

import {
  CODE_REVIEW_EXPORT_ATTEMPT_COLUMNS,
  CODE_REVIEW_EXPORT_BASE_COLUMNS,
  type CodeReviewExportRow,
} from '@/app/admin/api/code-reviews/contracts';

// Keep CSV field semantics local so chunked export keeps the same escaping and
// formula-prefix rules as csvField without paying per-cell dynamic dispatch.
const LITERAL_LEADING_CHARACTER = /^\s*[=+\-@\t\r]/;
const NEEDS_QUOTING = /["\r\n,]/;

function formatCsvValue(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return '';
  const text = typeof value === 'string' ? value : String(value);
  const field = LITERAL_LEADING_CHARACTER.test(text) ? `'${text}` : text;
  if (NEEDS_QUOTING.test(field)) {
    return `"${field.replace(/"/g, '""')}"`;
  }
  return field;
}

function formatCsvDate(value: Date | string | null): string {
  return formatCsvValue(value ? String(value) : '');
}

function formatBaseRow(row: CodeReviewExportRow): string {
  return `${formatCsvValue(row.id)},${formatCsvValue(
    row.owned_by_organization_id ? 'organization' : 'personal'
  )},${formatCsvValue(row.owned_by_organization_id)},${formatCsvValue(
    row.owned_by_user_id
  )},${formatCsvValue(row.repo_full_name)},${formatCsvValue(
    row.pr_number
  )},${formatCsvValue(row.pr_title)},${formatCsvValue(row.pr_author)},${formatCsvValue(
    row.status
  )},${formatCsvValue(row.error_message)},${formatCsvValue(
    row.terminal_reason
  )},${formatCsvDate(row.started_at)},${formatCsvDate(row.completed_at)},${formatCsvDate(
    row.created_at
  )},${formatCsvValue(row.session_id)}`;
}

function formatAttemptRow(row: CodeReviewExportRow): string {
  return `${formatBaseRow(row)},${formatCsvValue(row.attempt_id)},${formatCsvValue(
    row.attempt_number
  )},${formatCsvValue(row.retry_of_attempt_id)},${formatCsvValue(
    row.retry_reason
  )},${formatCsvValue(row.attempt_status)},${formatCsvValue(
    row.attempt_error_message
  )},${formatCsvValue(row.attempt_terminal_reason)},${formatCsvValue(
    row.attempt_session_id
  )},${formatCsvValue(row.attempt_cli_session_id)},${formatCsvDate(
    row.attempt_started_at ?? null
  )},${formatCsvDate(row.attempt_completed_at ?? null)}`;
}

function toDownloadFilenameToken(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]+/g, '-');
}

function hasAttemptFields(rows: CodeReviewExportRow[]): boolean {
  return rows.some(row => row.attempt_id !== undefined);
}

export function formatCodeReviewsCsvHeader(rows: CodeReviewExportRow[]): string {
  const headers = [
    ...CODE_REVIEW_EXPORT_BASE_COLUMNS,
    ...(hasAttemptFields(rows) ? CODE_REVIEW_EXPORT_ATTEMPT_COLUMNS : []),
  ];
  return headers.join(',');
}

export function formatCodeReviewsCsvRows(rows: CodeReviewExportRow[]): string {
  const includeAttemptColumns = hasAttemptFields(rows);
  const lines: string[] = [];
  for (const row of rows) {
    lines.push(includeAttemptColumns ? formatAttemptRow(row) : formatBaseRow(row));
  }
  return lines.join('\n');
}

export function downloadCodeReviewsCsv(
  parts: BlobPart[],
  startDate: string,
  endDate: string
): void {
  // Create and download the file synchronously to avoid orphaned elements
  const blob = new Blob(parts, { type: 'text/csv;charset=utf-8;' });
  const link = document.createElement('a');
  const url = URL.createObjectURL(blob);
  const startDateToken = toDownloadFilenameToken(startDate);
  const endDateToken = toDownloadFilenameToken(endDate);

  link.setAttribute('href', url);
  link.setAttribute('download', `code-reviews-${startDateToken}-to-${endDateToken}.csv`);
  link.style.visibility = 'hidden';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

/**
 * Exports code review data to a CSV file and triggers download.
 *
 * @param data - Array of code review records
 * @param startDate - Start ISO datetime for filename
 * @param endDate - End ISO datetime for filename
 */
export function exportCodeReviewsToCSV(
  data: CodeReviewExportRow[],
  startDate: string,
  endDate: string
): void {
  if (!data || data.length === 0) return;

  const csvContent = `${formatCodeReviewsCsvHeader(data)}\n${formatCodeReviewsCsvRows(data)}`;
  downloadCodeReviewsCsv([csvContent], startDate, endDate);
}
