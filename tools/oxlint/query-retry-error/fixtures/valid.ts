import {
  isRetryableQueryError,
  isRetryableQueryError as isRetryableQueryErrorAlias,
  NON_RETRYABLE_QUERY_ERROR_CODES,
} from '@/lib/trpc/query-error';

declare function useQuery(options: Record<string, unknown>): unknown;
declare const flag: boolean;

type QueryError = { data?: { code?: string; httpStatus?: number } };

function getCode(error: QueryError): string | undefined {
  return error.data?.code;
}

useQuery({ retry: false });
useQuery({ retry: true });
useQuery({ retry: 0 });
useQuery({ retry: 3 });
useQuery({ retry: () => true });

useQuery({
  retry: (failureCount: number, error: QueryError) =>
    failureCount < 3 && isRetryableQueryError(error),
});

useQuery({
  retry: (failureCount: number, error: QueryError) => {
    const code = getCode(error);
    return failureCount < 3 && !NON_RETRYABLE_QUERY_ERROR_CODES.has(code ?? '');
  },
});

function isRetryableThroughHelper(error: QueryError): boolean {
  return isRetryableQueryError(error);
}

function shouldRetryWithHelper(failureCount: number, error: QueryError): boolean {
  return failureCount < 3 && isRetryableThroughHelper(error);
}

useQuery({ retry: shouldRetryWithHelper });

function hasCanonicalCodeThroughHelper(error: QueryError): boolean {
  const code = getCode(error);
  return code !== undefined && NON_RETRYABLE_QUERY_ERROR_CODES.has(code);
}

function shouldRetryWithCodeHelper(failureCount: number, error: QueryError): boolean {
  return failureCount < 3 && !hasCanonicalCodeThroughHelper(error);
}

useQuery({ retry: shouldRetryWithCodeHelper });

useQuery({
  retry: (failureCount: number, error: QueryError) => {
    const code = getCode(error);
    return (
      failureCount < 3 &&
      !(
        code === 'BAD_REQUEST' ||
        code === 'FORBIDDEN' ||
        code === 'METHOD_NOT_SUPPORTED' ||
        code === 'NOT_FOUND' ||
        code === 'PAYLOAD_TOO_LARGE' ||
        code === 'UNAUTHORIZED'
      )
    );
  },
});

useQuery({
  retry: (failureCount: number, error: QueryError) => {
    const code = getCode(error);
    const nonRetryable = [
      'BAD_REQUEST',
      'FORBIDDEN',
      'METHOD_NOT_SUPPORTED',
      'NOT_FOUND',
      'PAYLOAD_TOO_LARGE',
      'UNAUTHORIZED',
    ];
    return failureCount < 3 && !nonRetryable.includes(code ?? '');
  },
});

useQuery({
  retry: (failureCount: number, error: QueryError) => {
    const code = getCode(error);
    return (
      failureCount < 3 &&
      !new Set([
        'BAD_REQUEST',
        'FORBIDDEN',
        'METHOD_NOT_SUPPORTED',
        'NOT_FOUND',
        'PAYLOAD_TOO_LARGE',
        'UNAUTHORIZED',
      ]).has(code ?? '')
    );
  },
});

function shouldRetryCompleteSwitch(failureCount: number, error: QueryError): boolean {
  if (failureCount >= 3) return false;
  switch (getCode(error)) {
    case 'BAD_REQUEST':
    case 'FORBIDDEN':
    case 'METHOD_NOT_SUPPORTED':
    case 'NOT_FOUND':
    case 'PAYLOAD_TOO_LARGE':
    case 'UNAUTHORIZED':
      return false;
    default:
      return true;
  }
}

useQuery({ retry: shouldRetryCompleteSwitch });

useQuery({
  retry: (failureCount: number, error: QueryError) =>
    failureCount < 2 && error.data?.code === 'SERVICE_UNAVAILABLE',
});

useQuery({
  retry: (failureCount: number, error: QueryError) =>
    failureCount < 2 && !['CONFLICT', 'TIMEOUT'].includes(error.data?.code ?? ''),
});

useQuery({
  retry: (failureCount: number, error: QueryError) => {
    const status = error.data?.httpStatus;
    return failureCount < 2 && (status === undefined || status >= 500);
  },
});

useQuery({
  retry: (failureCount: number, error: QueryError) => failureCount < 1 && error.data !== undefined,
});

useQuery({
  retry: flag
    ? (failureCount: number, error: QueryError) =>
        failureCount < 2 && error.data?.code === 'SERVICE_UNAVAILABLE'
    : undefined,
});

function isConflict(error: QueryError): boolean {
  return error.data?.code === 'CONFLICT';
}

useQuery({
  retry: (failureCount: number, error: QueryError) => failureCount < 3 && !isConflict(error),
});

useQuery({
  retry: (failureCount: number, error: QueryError) =>
    failureCount < 3 && isRetryableQueryErrorAlias(error),
});

const TRANSIENT_ERROR_CODES = new Set(['SERVICE_UNAVAILABLE', 'TIMEOUT']);

useQuery({
  retry: (failureCount: number, error: QueryError) => {
    const code = error.data?.code;
    if (code === 'UNAUTHORIZED') return false;
    return failureCount < 3 && TRANSIENT_ERROR_CODES.has(code ?? '');
  },
});

useQuery({
  retry: (failureCount: number, error: QueryError) => {
    const code = error.data?.code;
    if (code === 'FORBIDDEN') return false;
    return failureCount < 3 && (code === 'SERVICE_UNAVAILABLE' || code === 'TIMEOUT');
  },
});

const retry = 'computed-key';

useQuery({
  [retry]: (failureCount: number, error: QueryError) =>
    failureCount < 3 && error.data?.code === 'UNAUTHORIZED',
});
