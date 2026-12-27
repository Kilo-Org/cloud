import { TRPCClientError } from '@trpc/client';
import { getQueryErrorCode } from '@/lib/trpc/query-error';

type QueryState = { error?: { data?: { code?: string }; shape?: { data?: { code?: string } } } };

declare const query: QueryState;
declare const refetch: () => void;

function isAccessError(error: unknown): boolean {
  if (!(error instanceof TRPCClientError)) return false;
  const code = getQueryErrorCode(error);
  return code === 'UNAUTHORIZED' || code === 'FORBIDDEN';
}

function isUploadTooLarge(error: unknown): boolean {
  return getQueryErrorCode(error) === 'PAYLOAD_TOO_LARGE';
}

// expect diagnostic
export function shouldRetryReport(n: number, e: unknown): boolean {
  return !isAccessError(e) && n < 3;
}

// expect diagnostic
const shouldRetryAlias = (n: number, e: unknown): boolean => {
  const code = getQueryErrorCode(e);
  return code !== 'NOT_FOUND' && n < 3;
};

// expect diagnostic
export function shouldRetryUpload(n: number, e: unknown): boolean {
  return !isUploadTooLarge(e) && n < 2;
}

const logsOptions = {
  // expect diagnostic
  retry: (failureCount: number, queryError: unknown) =>
    !isAccessError(queryError) && failureCount < 3,
};

const includeOptions = {
  // expect diagnostic
  retry: (failureCount: number, error: unknown) => {
    const code = getQueryErrorCode(error);
    return !['UNAUTHORIZED', 'FORBIDDEN', 'NOT_FOUND'].includes(code ?? '') && failureCount < 3;
  },
};

const directOptions = {
  // expect diagnostic
  retry: (failureCount: number, error: unknown) =>
    failureCount < 3 && getQueryErrorCode(error) !== 'BAD_REQUEST',
};

void query;
void logsOptions;
void includeOptions;
void directOptions;
