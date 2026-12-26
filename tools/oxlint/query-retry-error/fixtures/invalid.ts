type QueryError = { data?: { code?: string } };

function isAuditReportPermissionError(error: unknown): boolean {
  const code = (error as QueryError).data?.code;
  return code === 'UNAUTHORIZED' || code === 'FORBIDDEN';
}

function isAccessError(error: unknown): boolean {
  return ['UNAUTHORIZED', 'FORBIDDEN', 'NOT_FOUND'].includes(
    (error as QueryError).data?.code as string
  );
}

function isAccessDeniedError(error: unknown): boolean {
  return (
    (error as QueryError).data?.code === 'UNAUTHORIZED' ||
    (error as QueryError).data?.code === 'FORBIDDEN' ||
    (error as QueryError).data?.code === 'NOT_FOUND'
  );
}

// reported
export function shouldRetryAuditReportQuery(failureCount: number, error: unknown): boolean {
  return !isAuditReportPermissionError(error) && failureCount < 3;
}

export const incompleteHelperRetry = {
  // reported
  retry: (failureCount: number, error: unknown) => !isAccessError(error) && failureCount < 3,
};

export const partialDirectDenylist = {
  // reported
  retry: (failureCount: number, error: unknown) => {
    const code = (error as QueryError).data?.code;
    return code !== 'UNAUTHORIZED' && code !== 'NOT_FOUND' && failureCount < 3;
  },
};

export const negatedEquality = {
  // reported
  retry: (failureCount: number, error: unknown) => {
    const code = (error as QueryError).data?.code;
    return !(code === 'BAD_REQUEST' || code === 'FORBIDDEN') && failureCount < 3;
  },
};

export const negatedIncludes = {
  // reported
  retry: (failureCount: number, error: unknown) => {
    const code = (error as QueryError).data?.code ?? '';
    return !['UNAUTHORIZED', 'FORBIDDEN'].includes(code) && failureCount < 3;
  },
};

export const earlyReturnDenylist = {
  // reported
  retry: (failureCount: number, error: unknown) => {
    const code = (error as QueryError).data?.code;
    if (code === 'FORBIDDEN' || code === 'UNAUTHORIZED') return false;
    return failureCount < 3;
  },
};

// reported
const shouldRetryInlineDenylist = (failureCount: number, error: unknown): boolean =>
  !isAccessDeniedError(error) && failureCount < 3;

export const referencedPredicate = {
  retry: shouldRetryInlineDenylist,
};
