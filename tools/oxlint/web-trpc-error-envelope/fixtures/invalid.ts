import { isTRPCClientError, TRPCClientError } from '@trpc/client';

declare const query: {
  state: { error?: { data?: { code?: string }; shape?: { data?: { code?: string } } } };
};

function isAccessError(error: unknown): boolean {
  return (
    error instanceof TRPCClientError &&
    ['UNAUTHORIZED', 'FORBIDDEN', 'NOT_FOUND'].includes(error.data?.code) // reported
  );
}

function isGuardedAccessError(error: unknown): boolean {
  if (!isTRPCClientError(error)) return false;
  return error.data?.code === 'UNAUTHORIZED'; // reported
}

function isTypedConflictError(error: TRPCClientError): boolean {
  return error.data?.code === 'CONFLICT'; // reported
}

function isConflictError(error: unknown): boolean {
  if (!(error instanceof TRPCClientError)) return false;
  const code = error.data?.code; // reported
  return code === 'CONFLICT';
}

const isNotFoundError = (error: unknown): boolean =>
  error instanceof TRPCClientError && error.data?.code === 'NOT_FOUND'; // reported

const isComputedError = (error: unknown) =>
  error instanceof TRPCClientError && error.data?.['code'] === 'BAD_REQUEST'; // reported

function isOptionalError(error: unknown): boolean {
  return (
    error instanceof TRPCClientError &&
    (error.data?.code === 'UNAUTHORIZED' || // reported
      error.data?.code === 'FORBIDDEN') // reported
  );
}

const retryOptions = {
  retry: (failureCount: number, error: unknown) =>
    failureCount < 3 && (error as { data?: { code?: string } }).data?.code !== 'CONFLICT', // reported
};

const pollingOptions = {
  refetchInterval: (current: typeof query) =>
    current.state.error?.data?.code === 'FORBIDDEN' ? false : 3000, // reported
};

function isTypedServerError(error: TRPCClientError): boolean {
  return error.data?.httpStatus === 500; // reported
}

function isPreviewRetryable(error: unknown): boolean {
  const data = error.data; // reported
  return data?.code === 'SERVICE_UNAVAILABLE';
}

function isTicketUnauthorized(error: unknown): boolean {
  return error.data?.httpStatus === 401; // reported
}

function isTicketRefused(error: unknown): boolean {
  return error['data']?.httpStatus === 403; // reported
}

function isShapeMutatingError(error: TRPCClientError): boolean {
  error.shape!.data!.code = 'CONFLICT';
  return error.data?.code === 'CONFLICT'; // reported
}

function isShapeDeletingError(error: TRPCClientError): boolean {
  delete error.shape?.data?.code;
  return error.data?.code === 'CONFLICT'; // reported
}

const queryRetryWithStatus = {
  retry: (failureCount: number, error: unknown) => {
    const data = 'data' in error ? error.data : undefined; // reported
    return failureCount < 3 && (data as { httpStatus?: number } | undefined)?.httpStatus === 503;
  },
};
