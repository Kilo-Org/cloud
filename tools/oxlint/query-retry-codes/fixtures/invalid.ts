type E = { data?: { code?: string }; shape?: { data?: { code?: string } } };

import {
  getQueryErrorCode,
  isRetryableQueryError as canonicalIsRetryableQueryError,
} from '@/lib/trpc/query-error';

declare const TRPCClientError: new (...args: never[]) => E;
declare const scopedRetry: boolean;

const PARTIAL = ['UNAUTHORIZED', 'FORBIDDEN'];
const FOUR_CODES = ['UNAUTHORIZED', 'FORBIDDEN', 'NOT_FOUND', 'BAD_REQUEST'];
const MISSING_ONE = ['UNAUTHORIZED', 'FORBIDDEN', 'NOT_FOUND', 'BAD_REQUEST', 'PAYLOAD_TOO_LARGE'];

function isAccessError(error: unknown): boolean {
  return (
    error instanceof TRPCClientError &&
    (error.data?.code === 'UNAUTHORIZED' || error.data?.code === 'FORBIDDEN')
  );
}

function isTokenError(error: E): boolean {
  return error.data?.code === 'UNAUTHORIZED' || error.data?.code === 'FORBIDDEN';
}

function isRetryableQueryError(error: E): boolean {
  return error.data?.code === 'UNAUTHORIZED' || error.data?.code === 'FORBIDDEN';
}

function shouldRetryAuditReportQuery(n: number, error: E): boolean {
  return !isTokenError(error) && n < 3;
}

function checksPartialCode(error: E): boolean {
  return error.data?.code === 'UNAUTHORIZED';
}

const retryChatPage = (n: number, error: E): boolean => n < 3 && error.data?.code !== 'NOT_FOUND';

const retryWithHelperAlias = (n: number, e: unknown): boolean => !isAccessError(e) && n < 3;

export const inlineEquality = {
  retry: (n: number, e: E) => n < 3 && e.data?.code === 'UNAUTHORIZED', // reported
};

export const inlineNegatedEquality = {
  retry: (n: number, e: E) => n < 3 && e.data?.code !== 'BAD_REQUEST', // reported
};

export const inlineIncludes = {
  retry: (n: number, e: E) => n < 3 && PARTIAL.includes(e.data?.code ?? ''), // reported
};

export const inlineMostCodes = {
  retry: (n: number, e: E) => n < 3 && MISSING_ONE.includes(e.data?.code ?? ''), // reported
};

export const inlineCallsHelper = {
  retry: (n: number, error: unknown) => !isAccessError(error) && n < 3, // reported
};

export const directHelperReference = {
  retry: shouldRetryAuditReportQuery, // reported
};

export const directArrowReference = {
  retry: retryChatPage, // reported
};

export const transitiveHelperReference = {
  retry: retryWithHelperAlias, // reported
};

const shorthandRetry = (n: number, e: E): boolean =>
  n < 2 && e.data?.code === 'METHOD_NOT_SUPPORTED';

export const shorthandProperty = {
  retry: shorthandRetry, // reported
};

export const spreadPartial = {
  retry: (n: number, e: E) => n < 3 && [...PARTIAL].includes(e.data?.code ?? ''), // reported
};

export const spreadResolvedSubset = {
  retry: (n: number, e: E) =>
    // reported
    n < 3 && ['PAYLOAD_TOO_LARGE', ...FOUR_CODES].includes(e.data?.code ?? ''),
};

export const accessorEquality = {
  retry: (n: number, error: E) =>
    // reported
    n < 3 && getQueryErrorCode(error) === 'UNAUTHORIZED',
};

export const coalescedEquality = {
  retry: (n: number, error: E) =>
    // reported
    n < 3 && (error.data?.code ?? '') === 'NOT_FOUND',
};

export const localCanonicalNamedHelper = {
  retry: (n: number, error: E) => n < 3 && !isRetryableQueryError(error), // reported
};

export const memberNamedCanonical = {
  retry: (n: number, error: E & { isRetryableQueryError?: boolean }) =>
    // reported
    n < 3 && error.isRetryableQueryError === true && error.data?.code === 'UNAUTHORIZED',
};

export const propertyKeyNamedCanonical = {
  retry: (n: number, error: E) =>
    // reported
    n < 3 &&
    Object.hasOwn({ isRetryableQueryError: true }, 'x') &&
    error.data?.code === 'UNAUTHORIZED',
};

export const conditionalPartial = {
  retry: scopedRetry // reported
    ? (n: number, e: E) => n < 3 && e.data?.code !== 'UNAUTHORIZED'
    : undefined,
};

export const conditionalBranchIsolation = {
  retry: scopedRetry // reported
    ? (n: number, error: E) =>
        n < 3 && canonicalIsRetryableQueryError(error) && checksPartialCode(error)
    : (n: number, error: E) => n < 3 && checksPartialCode(error),
};

export const logicalPartial = {
  retry: scopedRetry && ((n: number, e: E) => n < 3 && e.data?.code !== 'FORBIDDEN'), // reported
};

export const localSetHas = {
  retry: (n: number, e: E) =>
    // reported
    n < 3 && new Set(['UNAUTHORIZED', 'FORBIDDEN']).has(e.data?.code ?? ''),
};

export const localArrayIndexOf = {
  retry: (n: number, e: E) =>
    // reported
    n < 3 && ['UNAUTHORIZED', 'FORBIDDEN'].indexOf(e.data?.code ?? '') >= 0,
};
