import { isSecretUnavailableReason, SecretUnavailableError } from '@kilocode/secrets-client';
import { sanitizedExceptionName } from '@kilocode/worker-utils/scheduled-job-observability';
import { WorkersLogger } from 'workers-tagged-logger';

export { sanitizedExceptionName };

export type DispatcherStage =
  | 'stale_analysis_queue_reconciliation'
  | 'stale_command_reconciliation'
  | 'stale_remediation_launch_reconciliation'
  | 'retained_command_deletion'
  | 'due_owner_discovery'
  | 'owner_queue_sends'
  | 'remediation_attempt_discovery'
  | 'remediation_queue_sends';

export type SecurityAutoAnalysisLogTags = {
  event_name: string;
  dispatcher_stage?: DispatcherStage;
  dispatch_id?: string;
  outcome?: 'attempted' | 'succeeded' | 'failed' | 'skipped' | 'timeout';
  heartbeat_kind?: 'success' | 'failure';
  exception_name?: string;
  error_code?: string;
  error_message?: string;
  elapsed_ms?: number;
  worker_environment?: string;
  worker_version?: string;
  response_status?: number;
  response_status_class?: string;
  requeued_pending_count?: number;
  failed_running_count?: number;
  stale_accepted_command_count?: number;
  stale_running_command_count?: number;
  requeued_stale_remediation_launch_count?: number;
  failed_stale_remediation_launch_count?: number;
  cancelled_stale_remediation_launch_count?: number;
  deleted_terminal_command_count?: number;
  discovered_owner_count?: number;
  enqueued_owner_message_count?: number;
  discovered_remediation_attempt_count?: number;
  enqueued_remediation_message_count?: number;
  command_id?: string;
  command_type?: string;
  owner_type?: 'org' | 'user';
  owner_id?: string;
  previous_status?: string;
  result_code?: string | null;
  started_at?: string | null;
  accepted_at?: string | null;
  age_ms?: number | null;
  repo_full_name?: string | null;
};

export const SQLSTATE_PATTERN = /^[0-9A-Z]{5}$/;
const BOUNDED_ERROR_CODE_PATTERN = /^[A-Z][A-Z0-9_]{1,31}$/;

function boundedErrorCode(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  if (isSecretUnavailableReason(value)) return value;
  if (SQLSTATE_PATTERN.test(value) || BOUNDED_ERROR_CODE_PATTERN.test(value)) return value;
  return undefined;
}

export function errorChain(error: unknown): Array<Record<string, unknown>> {
  const chain: Array<Record<string, unknown>> = [];
  let current: unknown = error;
  for (let depth = 0; depth < 5; depth += 1) {
    if (current === null || typeof current !== 'object') break;
    const record = current as Record<string, unknown>;
    chain.push(record);
    current = record.cause;
  }
  return chain;
}

export function firstBoundedErrorCode(chain: Array<Record<string, unknown>>): string | undefined {
  for (const entry of chain) {
    if (entry instanceof SecretUnavailableError && isSecretUnavailableReason(entry.reason)) {
      return entry.reason;
    }
    const code = boundedErrorCode(entry.code);
    if (code) return code;
  }
  return undefined;
}

function httpStatusFromEntry(entry: Record<string, unknown>): number | undefined {
  const response = entry.response;
  const candidates = [
    entry.httpStatus,
    entry.status,
    entry.statusCode,
    response && typeof response === 'object'
      ? (response as Record<string, unknown>).status
      : undefined,
  ];
  return candidates.find(
    (value): value is number =>
      typeof value === 'number' && Number.isInteger(value) && value >= 400 && value <= 599
  );
}

export function firstBoundedHttpStatus(chain: Array<Record<string, unknown>>): number | undefined {
  for (const entry of chain) {
    const status = httpStatusFromEntry(entry);
    if (status !== undefined) return status;
  }
  return undefined;
}

function getLogLevel(): 'debug' | 'info' | 'warn' | 'error' {
  if (typeof process !== 'undefined' && process.env?.VITEST) {
    return 'error';
  }

  return 'info';
}

export const logger = new WorkersLogger<SecurityAutoAnalysisLogTags>({
  minimumLogLevel: getLogLevel(),
});
