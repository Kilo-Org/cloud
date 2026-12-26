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
