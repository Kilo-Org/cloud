/**
 * CSV Export utility for Code Reviews
 *
 * Handles CSV generation and download with proper escaping
 * and protection against formula injection attacks.
 */

import { csvField } from '@/lib/admin-csv';
import {
  CODE_REVIEW_EXPORT_ATTEMPT_COLUMNS,
  CODE_REVIEW_EXPORT_BASE_COLUMNS,
  type CodeReviewExportAttemptColumn,
  type CodeReviewExportBaseColumn,
  type CodeReviewExportRow,
} from '@/app/admin/api/code-reviews/contracts';

function formatCsvValue(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return '';
  return csvField(String(value));
}

function formatCsvDate(value: Date | string | null): string {
  return formatCsvValue(value ? String(value) : '');
}

const BASE_COLUMN_VALUES: Record<CodeReviewExportBaseColumn, (row: CodeReviewExportRow) => string> =
  {
    id: row => formatCsvValue(row.id),
    ownership_type: row =>
      formatCsvValue(row.owned_by_organization_id ? 'organization' : 'personal'),
    org_id: row => formatCsvValue(row.owned_by_organization_id),
    user_id: row => formatCsvValue(row.owned_by_user_id),
    repo: row => formatCsvValue(row.repo_full_name),
    pr_number: row => formatCsvValue(row.pr_number),
    pr_title: row => formatCsvValue(row.pr_title),
    pr_author: row => formatCsvValue(row.pr_author),
    status: row => formatCsvValue(row.status),
    error_message: row => formatCsvValue(row.error_message),
    terminal_reason: row => formatCsvValue(row.terminal_reason),
    started_at: row => formatCsvDate(row.started_at),
    completed_at: row => formatCsvDate(row.completed_at),
    created_at: row => formatCsvDate(row.created_at),
    session_id: row => formatCsvValue(row.session_id),
  };

const ATTEMPT_COLUMN_VALUES: Record<
  CodeReviewExportAttemptColumn,
  (row: CodeReviewExportRow) => string
> = {
  attempt_id: row => formatCsvValue(row.attempt_id),
  attempt_number: row => formatCsvValue(row.attempt_number),
  retry_of_attempt_id: row => formatCsvValue(row.retry_of_attempt_id),
  retry_reason: row => formatCsvValue(row.retry_reason),
  attempt_status: row => formatCsvValue(row.attempt_status),
  attempt_error_message: row => formatCsvValue(row.attempt_error_message),
  attempt_terminal_reason: row => formatCsvValue(row.attempt_terminal_reason),
  attempt_session_id: row => formatCsvValue(row.attempt_session_id),
  attempt_cli_session_id: row => formatCsvValue(row.attempt_cli_session_id),
  attempt_started_at: row => formatCsvDate(row.attempt_started_at ?? null),
  attempt_completed_at: row => formatCsvDate(row.attempt_completed_at ?? null),
};

function toDownloadFilenameToken(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]+/g, '-');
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

  const hasAttemptFields = data.some(row => row.attempt_id !== undefined);
  const headers = [
    ...CODE_REVIEW_EXPORT_BASE_COLUMNS,
    ...(hasAttemptFields ? CODE_REVIEW_EXPORT_ATTEMPT_COLUMNS : []),
  ];

  const csvRows = [
    headers.join(','),
    ...data.map(row =>
      [
        ...CODE_REVIEW_EXPORT_BASE_COLUMNS.map(column => BASE_COLUMN_VALUES[column](row)),
        ...(hasAttemptFields
          ? CODE_REVIEW_EXPORT_ATTEMPT_COLUMNS.map(column => ATTEMPT_COLUMN_VALUES[column](row))
          : []),
      ].join(',')
    ),
  ];

  // Create and download the file synchronously to avoid orphaned elements
  const csvContent = csvRows.join('\n');
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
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
