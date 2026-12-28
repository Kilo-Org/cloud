import { TRPCClientError } from '@trpc/client';
import {
  getQueryErrorCode,
  isRetryableQueryError,
  NON_RETRYABLE_QUERY_ERROR_CODES,
} from '@/lib/trpc/query-error';

type QueryState = { error?: { data?: { code?: string }; shape?: { data?: { code?: string } } } };

declare const query: QueryState;
declare const refetch: () => void;
declare const stepUpRequirementFromError: (error: unknown) => unknown;
declare const readCloudAgentErrorFields: (error: unknown) => { httpStatus?: number };

function isAuditReportPermissionError(error: unknown): boolean {
  if (!(error instanceof TRPCClientError)) return false;
  const code = getQueryErrorCode(error);
  return code === 'UNAUTHORIZED' || code === 'FORBIDDEN';
}

function isAccessError(error: unknown): boolean {
  if (!(error instanceof TRPCClientError)) return false;
  const code = getQueryErrorCode(error);
  return code === 'UNAUTHORIZED' || code === 'FORBIDDEN' || code === 'NOT_FOUND';
}

function isNonRetryableSecurityAgentError(error: unknown): boolean {
  const code = getQueryErrorCode(error);
  return code !== undefined && NON_RETRYABLE_QUERY_ERROR_CODES.has(code);
}

function isConflictError(error: unknown): boolean {
  return getQueryErrorCode(error) === 'CONFLICT';
}

export function shouldRetryAuditReportQuery(failureCount: number, error: unknown): boolean {
  return isRetryableQueryError(error) && failureCount < 3;
}

export function shouldRetryUsageQuery(failureCount: number, error: unknown): boolean {
  const code = getQueryErrorCode(error);
  if (code !== undefined && NON_RETRYABLE_QUERY_ERROR_CODES.has(code)) return false;
  return failureCount < 2;
}

export function shouldRetrySecurityAgentQuery(failureCount: number, error: unknown): boolean {
  return failureCount < 1 && !isNonRetryableSecurityAgentError(error);
}

export function shouldRetryConflictOnly(failureCount: number, error: unknown): boolean {
  return !isConflictError(error) && failureCount < 3;
}

const resumeOptions = {
  retry: (failureCount: number, error: unknown) =>
    !isAuditReportPermissionError(error) && isRetryableQueryError(error) && failureCount < 3,
};

const serviceUnavailableOptions = {
  retry: (failureCount: number, error: unknown) =>
    failureCount < 2 && getQueryErrorCode(error) === 'SERVICE_UNAVAILABLE',
};

const throttledOptions = {
  retry: (failureCount: number, error: unknown) =>
    failureCount < 2 &&
    ['TOO_MANY_REQUESTS', 'INTERNAL_SERVER_ERROR'].includes(getQueryErrorCode(error) ?? ''),
};

const statusOptions = {
  retry: (failureCount: number, error: unknown) => {
    const status = readCloudAgentErrorFields(error).httpStatus;
    return failureCount < 2 && (status === undefined || status >= 500);
  },
};

const stepUpOptions = {
  retry: (failureCount: number, error: unknown) =>
    stepUpRequirementFromError(error) === null && failureCount < 1,
};

const conflictOptions = {
  retry: (failureCount: number, error: unknown) =>
    failureCount < 3 && getQueryErrorCode(error) !== 'CONFLICT',
};

const disabledOptions = { retry: false };
const numericOptions = { retry: 2 };
const refetchOptions = { retry: () => refetch() };

const uiAccessState = isAccessError(query.state.error);

export {
  uiAccessState,
  resumeOptions,
  serviceUnavailableOptions,
  throttledOptions,
  statusOptions,
  stepUpOptions,
  conflictOptions,
  disabledOptions,
  numericOptions,
  refetchOptions,
};
