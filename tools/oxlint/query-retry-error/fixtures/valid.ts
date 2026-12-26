import { NON_RETRYABLE_QUERY_ERROR_CODES, isRetryableQueryError } from '@/lib/trpc/query-error';

type QueryError = { data?: { code?: string }; httpStatus?: number };

declare function isTerminalAccessError(error: unknown): boolean;
declare function stepUpRequirementFromError(error: unknown): boolean | null;

function isCompleteAccessError(error: unknown): boolean {
  const code = (error as QueryError).data?.code;
  return (
    code === 'BAD_REQUEST' ||
    code === 'FORBIDDEN' ||
    code === 'METHOD_NOT_SUPPORTED' ||
    code === 'NOT_FOUND' ||
    code === 'PAYLOAD_TOO_LARGE' ||
    code === 'UNAUTHORIZED'
  );
}

function isThrottledError(error: unknown): boolean {
  return (error as QueryError).data?.code === 'TOO_MANY_REQUESTS';
}

function shouldRetrySharedQuery(failureCount: number, error: unknown): boolean {
  return !isRetryableQueryError(error) && failureCount < 3;
}

export function shouldRetryCanonicalQuery(failureCount: number, error: unknown): boolean {
  return !isCompleteAccessError(error) && failureCount < 3;
}

export function shouldRetrySetQuery(failureCount: number, error: unknown): boolean {
  const code = (error as QueryError).data?.code;
  if (code !== undefined && NON_RETRYABLE_QUERY_ERROR_CODES.has(code)) return false;
  return failureCount < 3;
}

export function shouldRetryFailureQuery(failureCount: number, error: unknown): boolean {
  if (failureCount >= 2 || isTerminalAccessError(error)) return false;
  const status = (error as QueryError).httpStatus;
  return status === undefined || status >= 500;
}

export function shouldRetryStepUpQuery(failureCount: number, error: unknown): boolean {
  if (stepUpRequirementFromError(error) !== null) return false;
  return failureCount < 3;
}

export const positiveAllowlist = {
  retry: (failureCount: number, error: unknown) =>
    (error as QueryError).data?.code === 'SERVICE_UNAVAILABLE' || failureCount < 3,
};

export const positiveThrottleAllowlist = {
  retry: (failureCount: number, error: unknown) => !isThrottledError(error) && failureCount < 3,
};

export const positiveHttpStatusAllowlist = {
  retry: (failureCount: number, error: unknown) => {
    const status = (error as QueryError).httpStatus;
    return (
      failureCount < 3 &&
      (status === undefined || status === 408 || status === 429 || status >= 500)
    );
  },
};

export const inlineCompleteDenylist = {
  retry: (failureCount: number, error: unknown) => {
    const code = (error as QueryError).data?.code;
    return (
      code !== 'BAD_REQUEST' &&
      code !== 'FORBIDDEN' &&
      code !== 'METHOD_NOT_SUPPORTED' &&
      code !== 'NOT_FOUND' &&
      code !== 'PAYLOAD_TOO_LARGE' &&
      code !== 'UNAUTHORIZED' &&
      failureCount < 3
    );
  },
};

export const negatedCompleteHelper = {
  retry: (failureCount: number, error: unknown) =>
    !isCompleteAccessError(error) && failureCount < 3,
};

export const retryBoolean = {
  retry: false,
};

export const retryNumber = {
  retry: 2,
};

export const retryUiHandler = {
  retry: () => undefined,
};

export const retrySharedHelper = {
  retry: (failureCount: number, error: unknown) => failureCount < 3 && isRetryableQueryError(error),
};
