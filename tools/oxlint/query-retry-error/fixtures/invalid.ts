import { NON_RETRYABLE_QUERY_ERROR_CODES } from '@/lib/trpc/query-error';
import { isRetryableQueryError as retryThroughOtherModule } from '@/lib/other';

declare function useQuery(options: Record<string, unknown>): unknown;
declare const flag: boolean;

type QueryError = { data?: { code?: string; httpStatus?: number } };

useQuery({
  retry: (failureCount: number, error: QueryError) =>
    // reported missing: BAD_REQUEST, METHOD_NOT_SUPPORTED, NOT_FOUND, PAYLOAD_TOO_LARGE
    failureCount < 3 && (error.data?.code === 'UNAUTHORIZED' || error.data?.code === 'FORBIDDEN'),
});

useQuery({
  retry: function (failureCount: number, error: QueryError) {
    // reported missing: BAD_REQUEST, METHOD_NOT_SUPPORTED, PAYLOAD_TOO_LARGE
    const code = error.data?.code;
    return failureCount < 3 && ['UNAUTHORIZED', 'FORBIDDEN', 'NOT_FOUND'].includes(code ?? '');
  },
});

useQuery({
  retry: (failureCount: number, error: QueryError) => {
    // reported missing: FORBIDDEN, NOT_FOUND, UNAUTHORIZED
    const code = error.data?.code;
    return (
      failureCount < 3 &&
      new Set(['BAD_REQUEST', 'METHOD_NOT_SUPPORTED', 'PAYLOAD_TOO_LARGE']).has(code ?? '')
    );
  },
});

function isPermissionError(error: QueryError): boolean {
  const code = error.data?.code;
  return code === 'UNAUTHORIZED' || code === 'FORBIDDEN';
}

function shouldRetryAuditQuery(failureCount: number, error: QueryError): boolean {
  return failureCount < 3 && !isPermissionError(error);
}

useQuery({
  retry: shouldRetryAuditQuery, // reported missing: BAD_REQUEST, METHOD_NOT_SUPPORTED, NOT_FOUND, PAYLOAD_TOO_LARGE
});

function isForbiddenFailure(error: QueryError): boolean {
  return error.data?.code === 'FORBIDDEN' || isUnauthorizedFailure(error);
}

function isUnauthorizedFailure(error: QueryError): boolean {
  return error.data?.code === 'UNAUTHORIZED' || isForbiddenFailure(error);
}

function shouldRetryCyclic(failureCount: number, error: QueryError): boolean {
  return failureCount < 2 && !isForbiddenFailure(error);
}

useQuery({
  retry: shouldRetryCyclic, // reported missing: BAD_REQUEST, METHOD_NOT_SUPPORTED, NOT_FOUND, PAYLOAD_TOO_LARGE
});

useQuery({
  retry: (failureCount: number, error: QueryError) => {
    // reported missing: UNAUTHORIZED
    const code = error.data?.code;
    return (
      failureCount < 3 &&
      !(
        code === 'BAD_REQUEST' ||
        code === 'FORBIDDEN' ||
        code === 'METHOD_NOT_SUPPORTED' ||
        code === 'NOT_FOUND' ||
        code === 'PAYLOAD_TOO_LARGE'
      )
    );
  },
});

const ALMOST_ALL_CODES = [
  'BAD_REQUEST',
  'METHOD_NOT_SUPPORTED',
  'NOT_FOUND',
  'PAYLOAD_TOO_LARGE',
  'UNAUTHORIZED',
];

useQuery({
  retry: (failureCount: number, error: QueryError) =>
    // reported missing: FORBIDDEN
    failureCount < 3 && !ALMOST_ALL_CODES.includes(error.data?.code ?? ''),
});

function shouldRetrySwitch(failureCount: number, error: QueryError): boolean {
  if (failureCount >= 3) return false;
  switch (error.data?.code) {
    case 'BAD_REQUEST':
    case 'FORBIDDEN':
    case 'METHOD_NOT_SUPPORTED':
    case 'NOT_FOUND':
    case 'UNAUTHORIZED':
      return false;
    default:
      return true;
  }
}

useQuery({
  retry: shouldRetrySwitch, // reported missing: PAYLOAD_TOO_LARGE
});

const PARTIAL_CODES = ['UNAUTHORIZED', 'FORBIDDEN'];

useQuery({
  retry: (failureCount: number, error: QueryError) =>
    // reported missing: BAD_REQUEST, METHOD_NOT_SUPPORTED, NOT_FOUND, PAYLOAD_TOO_LARGE
    failureCount < 3 && !PARTIAL_CODES.includes(error.data?.code ?? ''),
});

useQuery({
  retry: flag // reported missing: BAD_REQUEST, FORBIDDEN, METHOD_NOT_SUPPORTED, NOT_FOUND, PAYLOAD_TOO_LARGE
    ? (failureCount: number, error: QueryError) =>
        failureCount < 3 && error.data?.code !== 'UNAUTHORIZED'
    : undefined,
});

function isRetryableQueryError(error: QueryError): boolean {
  return error.data?.code === 'UNAUTHORIZED' || error.data?.code === 'FORBIDDEN';
}

useQuery({
  retry: (failureCount: number, error: QueryError) =>
    // reported missing: BAD_REQUEST, METHOD_NOT_SUPPORTED, NOT_FOUND, PAYLOAD_TOO_LARGE
    failureCount < 3 && !isRetryableQueryError(error),
});

useQuery({
  retry: (failureCount: number, error: QueryError) =>
    // reported missing: BAD_REQUEST, FORBIDDEN, METHOD_NOT_SUPPORTED, NOT_FOUND, PAYLOAD_TOO_LARGE
    failureCount < 3 && retryThroughOtherModule(error) && error.data?.code !== 'UNAUTHORIZED',
});

declare const featureFlags: { NON_RETRYABLE_QUERY_ERROR_CODES: boolean };

useQuery({
  retry: (failureCount: number, error: QueryError) =>
    // reported missing: BAD_REQUEST, FORBIDDEN, METHOD_NOT_SUPPORTED, NOT_FOUND, PAYLOAD_TOO_LARGE
    failureCount < 3 &&
    featureFlags.NON_RETRYABLE_QUERY_ERROR_CODES &&
    error.data?.code !== 'UNAUTHORIZED',
});

useQuery({
  retry: (failureCount: number, error: QueryError) => {
    // reported missing: BAD_REQUEST, FORBIDDEN, METHOD_NOT_SUPPORTED, NOT_FOUND, PAYLOAD_TOO_LARGE
    function ignoresPredicateLimit(code: string | undefined): boolean {
      return (
        code === 'BAD_REQUEST' ||
        code === 'FORBIDDEN' ||
        code === 'METHOD_NOT_SUPPORTED' ||
        code === 'NOT_FOUND' ||
        code === 'PAYLOAD_TOO_LARGE' ||
        code === 'UNAUTHORIZED'
      );
    }
    return failureCount < 3 && error.data?.code !== 'UNAUTHORIZED';
  },
});

useQuery({
  retry: flag // reported missing: BAD_REQUEST, FORBIDDEN, METHOD_NOT_SUPPORTED, NOT_FOUND, PAYLOAD_TOO_LARGE, UNAUTHORIZED
    ? (failureCount: number, error: QueryError) =>
        failureCount < 3 &&
        (error.data?.code === 'BAD_REQUEST' ||
          error.data?.code === 'FORBIDDEN' ||
          error.data?.code === 'METHOD_NOT_SUPPORTED')
    : (failureCount: number, error: QueryError) =>
        failureCount < 3 &&
        (error.data?.code === 'NOT_FOUND' ||
          error.data?.code === 'PAYLOAD_TOO_LARGE' ||
          error.data?.code === 'UNAUTHORIZED'),
});
