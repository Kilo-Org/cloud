/**
 * CSV Export utility for Code Reviews
 *
 * Handles CSV generation and download with proper escaping
 * and protection against formula injection attacks.
 */

import { csvField } from '@/lib/admin-csv';

type CodeReviewExportRow = {
  id: string;
  owned_by_organization_id: string | null;
  owned_by_user_id: string | null;
  repo_full_name: string | null;
  pr_number: number | null;
  pr_title: string | null;
  pr_author: string | null;
  status: string | null;
  error_message: string | null;
  started_at: Date | string | null;
  completed_at: Date | string | null;
  created_at: Date | string | null;
  session_id: string | null;
  attempt_id?: string | null;
  attempt_number?: number | null;
  retry_of_attempt_id?: string | null;
  retry_reason?: string | null;
  attempt_status?: string | null;
  attempt_error_message?: string | null;
  attempt_terminal_reason?: string | null;
  attempt_session_id?: string | null;
  attempt_cli_session_id?: string | null;
  attempt_started_at?: Date | string | null;
  attempt_completed_at?: Date | string | null;
};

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
  const headers = [
    'id',
    'ownership_type',
    'org_id',
    'user_id',
    'repo',
    'pr_number',
    'pr_title',
    'pr_author',
    'status',
    'error_message',
    'started_at',
    'completed_at',
    'created_at',
    'session_id',
    ...(hasAttemptFields
      ? [
          'attempt_id',
          'attempt_number',
          'retry_of_attempt_id',
          'retry_reason',
          'attempt_status',
          'attempt_error_message',
          'attempt_terminal_reason',
          'attempt_session_id',
          'attempt_cli_session_id',
          'attempt_started_at',
          'attempt_completed_at',
        ]
      : []),
  ];

  const csvRows = [
    headers.join(','),
    ...data.map(row =>
      [
        formatCsvValue(row.id),
        formatCsvValue(row.owned_by_organization_id ? 'organization' : 'personal'),
        formatCsvValue(row.owned_by_organization_id),
        formatCsvValue(row.owned_by_user_id),
        formatCsvValue(row.repo_full_name),
        formatCsvValue(row.pr_number),
        formatCsvValue(row.pr_title),
        formatCsvValue(row.pr_author),
        formatCsvValue(row.status),
        formatCsvValue(row.error_message),
        formatCsvValue(row.started_at ? String(row.started_at) : ''),
        formatCsvValue(row.completed_at ? String(row.completed_at) : ''),
        formatCsvValue(row.created_at ? String(row.created_at) : ''),
        formatCsvValue(row.session_id),
        ...(hasAttemptFields
          ? [
              formatCsvValue(row.attempt_id),
              formatCsvValue(row.attempt_number),
              formatCsvValue(row.retry_of_attempt_id),
              formatCsvValue(row.retry_reason),
              formatCsvValue(row.attempt_status),
              formatCsvValue(row.attempt_error_message),
              formatCsvValue(row.attempt_terminal_reason),
              formatCsvValue(row.attempt_session_id),
              formatCsvValue(row.attempt_cli_session_id),
              formatCsvValue(row.attempt_started_at ? String(row.attempt_started_at) : ''),
              formatCsvValue(row.attempt_completed_at ? String(row.attempt_completed_at) : ''),
            ]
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
