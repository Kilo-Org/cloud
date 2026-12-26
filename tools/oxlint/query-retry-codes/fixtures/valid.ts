type E = { data?: { code?: string; httpStatus?: number }; shape?: { data?: { code?: string } } };

import {
  NON_RETRYABLE_QUERY_ERROR_CODES,
  getQueryErrorCode,
  isRetryableQueryError,
} from '@/lib/trpc/query-error';

declare const RETRYABLE_ONLY: ReadonlySet<string>;
declare const UNKNOWN_CODES: readonly string[];
declare function stepUpRequirementFromError(error: unknown): string | null;

const ALL_NON_RETRYABLE = [
  'BAD_REQUEST',
  'FORBIDDEN',
  'METHOD_NOT_SUPPORTED',
  'NOT_FOUND',
  'PAYLOAD_TOO_LARGE',
  'UNAUTHORIZED',
];

const OTHER_FIVE = [
  'FORBIDDEN',
  'METHOD_NOT_SUPPORTED',
  'NOT_FOUND',
  'PAYLOAD_TOO_LARGE',
  'UNAUTHORIZED',
];

const SPREAD_ALL = ['BAD_REQUEST', ...OTHER_FIVE];

function isAccessError(error: E): boolean {
  return error.data?.code === 'UNAUTHORIZED' || error.data?.code === 'FORBIDDEN';
}

function buildOptions(
  retryFn: (n: number, error: E) => boolean,
  error: { data?: { code?: string } }
) {
  if (error.data?.code === 'UNAUTHORIZED') return {};
  return { retry: retryFn };
}

function shouldRetryCanonicalHelper(n: number, error: unknown): boolean {
  return n < 3 && isRetryableQueryError(error);
}

function shouldRetryCanonicalSet(n: number, error: unknown): boolean {
  const code = getQueryErrorCode(error);
  return n < 3 && (code === undefined || !NON_RETRYABLE_QUERY_ERROR_CODES.has(code));
}

function checksEveryCanonicalCode(error: E): boolean {
  return ALL_NON_RETRYABLE.includes(error.data?.code ?? '');
}

function checksAllSixLiterals(error: E): boolean {
  return (
    error.data?.code === 'BAD_REQUEST' ||
    error.data?.code === 'FORBIDDEN' ||
    error.data?.code === 'METHOD_NOT_SUPPORTED' ||
    error.data?.code === 'NOT_FOUND' ||
    error.data?.code === 'PAYLOAD_TOO_LARGE' ||
    error.data?.code === 'UNAUTHORIZED'
  );
}

export const canonicalHelperInline = {
  retry: (n: number, error: unknown) => n < 3 && isRetryableQueryError(error),
};

export const canonicalSetInline = {
  retry: (n: number, error: E) => {
    const code = getQueryErrorCode(error);
    return n < 3 && (code === undefined || !NON_RETRYABLE_QUERY_ERROR_CODES.has(code));
  },
};

export const canonicalHelperReference = {
  retry: shouldRetryCanonicalHelper,
};

export const canonicalSetReference = {
  retry: shouldRetryCanonicalSet,
};

export const canonicalHelperWithLiteral = {
  retry: (n: number, error: E) =>
    n < 3 && isRetryableQueryError(error) && error.data?.code !== 'UNAUTHORIZED',
};

export const canonicalSetWithLiteral = {
  retry: (n: number, error: E) => {
    const code = getQueryErrorCode(error);
    return n < 3 && !NON_RETRYABLE_QUERY_ERROR_CODES.has(code ?? '') && code !== 'FORBIDDEN';
  },
};

export const retryableOnlyCode = {
  retry: (n: number, error: E) => n < 2 && error.data?.code === 'SERVICE_UNAVAILABLE',
};

export const retryableOnlySet = {
  retry: (n: number, error: E) => n < 2 && RETRYABLE_ONLY.has(error.data?.code ?? ''),
};

export const httpStatusCheck = {
  retry: (n: number, error: E) => {
    const status = error.data?.httpStatus;
    return n < 2 && (status === undefined || status >= 500);
  },
};

export const stepUpCheck = {
  retry: (n: number, error: unknown) => stepUpRequirementFromError(error) === null && n < 1,
};

export const nonRetryableUiHelper = {
  refetchInterval: (query: { state: { error: E } }) =>
    isAccessError(query.state.error) ? false : 2000,
};

export const fullCanonicalSetHelper = {
  retry: (_n: number, error: E) => !checksAllSixLiterals(error),
};

export const fullCanonicalSetArray = {
  retry: (n: number, error: E) => n < 3 && !checksEveryCanonicalCode(error),
};

export const fullSpreadSet = {
  retry: (n: number, error: E) => n < 3 && !SPREAD_ALL.includes(error.data?.code ?? ''),
};

export const unknownSpreadSet = {
  retry: (n: number, error: E) =>
    n < 3 && !['BAD_REQUEST', ...UNKNOWN_CODES].includes(error.data?.code ?? ''),
};

export const fullLocalSet = {
  retry: (n: number, error: E) =>
    n < 3 && !new Set(ALL_NON_RETRYABLE).has(getQueryErrorCode(error) ?? ''),
};

export const nonCanonicalCodeCheck = {
  retry: (n: number, error: E) => n < 3 && error.data?.code === 'CONFLICT',
};

export const messageCheck = {
  retry: (n: number, error: { message?: string }) => n < 3 && error.message !== 'FORBIDDEN',
};

export const messageMembershipCheck = {
  retry: (n: number, error: { message?: string }) =>
    n < 3 && ['UNAUTHORIZED', 'FORBIDDEN'].includes(error.message ?? ''),
};

export const statusSetCheck = {
  retry: (n: number, error: E) => n < 3 && new Set(['NOT_FOUND']).has(error.data?.httpStatus),
};

export const nonFunctionRetryFalse = {
  retry: false,
};

export const nonFunctionRetryNumber = {
  retry: 3,
};

export const nonFunctionRetryUndefined = {
  retry: undefined,
};
