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
  type CodeReviewExportRow,
} from '@/lib/code-reviews/admin-contracts';

function formatCsvValue(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return '';
  return csvField(String(value));
}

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
  const columns = hasAttemptFields
    ? [...CODE_REVIEW_EXPORT_BASE_COLUMNS, ...CODE_REVIEW_EXPORT_ATTEMPT_COLUMNS]
    : CODE_REVIEW_EXPORT_BASE_COLUMNS;
  const headers = columns.map(column => column.header);

  const csvRows = [
    headers.join(','),
    ...data.map(row => columns.map(column => formatCsvValue(column.accessor(row))).join(',')),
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
