type E = { data?: { code?: string }; shape?: { data?: { code?: string } } };

declare const TRPCClientError: new (...args: never[]) => E;

const PARTIAL = ['UNAUTHORIZED', 'FORBIDDEN'];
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

function shouldRetryAuditReportQuery(n: number, error: E): boolean {
  return !isTokenError(error) && n < 3;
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
