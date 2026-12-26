import { isTRPCClientError, TRPCClientError } from '@trpc/client';

declare const query: {
  state: { error?: { data?: { code?: string }; shape?: { data?: { code?: string } } } };
};

function isAccessError(error: unknown): boolean {
  return (
    error instanceof TRPCClientError &&
    ['UNAUTHORIZED', 'FORBIDDEN', 'NOT_FOUND'].includes(error.data?.code) // expect diagnostic
  );
}

function isGuardedAccessError(error: unknown): boolean {
  if (!isTRPCClientError(error)) return false;
  return error.data?.code === 'UNAUTHORIZED'; // expect diagnostic
}

function isTypedConflictError(error: TRPCClientError): boolean {
  return error.data?.code === 'CONFLICT'; // expect diagnostic
}

function isConflictError(error: unknown): boolean {
  if (!(error instanceof TRPCClientError)) return false;
  const code = error.data?.code; // expect diagnostic
  return code === 'CONFLICT';
}

const isNotFoundError = (error: unknown): boolean =>
  error instanceof TRPCClientError && error.data?.code === 'NOT_FOUND'; // expect diagnostic

const isComputedError = (error: unknown) =>
  error instanceof TRPCClientError && error.data?.['code'] === 'BAD_REQUEST'; // expect diagnostic

function isOptionalError(error: unknown): boolean {
  return (
    error instanceof TRPCClientError &&
    (error.data?.code === 'UNAUTHORIZED' || // expect diagnostic
      error.data?.code === 'FORBIDDEN') // expect diagnostic
  );
}

const retryOptions = {
  retry: (failureCount: number, error: unknown) =>
    failureCount < 3 && (error as { data?: { code?: string } }).data?.code !== 'CONFLICT', // expect diagnostic
};

const pollingOptions = {
  refetchInterval: (current: typeof query) =>
    current.state.error?.data?.code === 'FORBIDDEN' ? false : 3000, // expect diagnostic
};

function isTypedServerError(error: TRPCClientError): boolean {
  return error.data?.httpStatus === 500; // expect diagnostic
}

function isPreviewRetryable(error: unknown): boolean {
  const data = error.data; // expect diagnostic
  return data?.code === 'SERVICE_UNAVAILABLE';
}

function isTicketUnauthorized(error: unknown): boolean {
  return error.data?.httpStatus === 401; // expect diagnostic
}

function isTicketRefused(error: unknown): boolean {
  return error['data']?.httpStatus === 403; // expect diagnostic
}

function isShapeMutatingError(error: TRPCClientError): boolean {
  error.shape!.data!.code = 'CONFLICT';
  return error.data?.code === 'CONFLICT'; // expect diagnostic
}

function isShapeDeletingError(error: TRPCClientError): boolean {
  delete error.shape?.data?.code;
  return error.data?.code === 'CONFLICT'; // expect diagnostic
}

const queryRetryWithStatus = {
  retry: (failureCount: number, error: unknown) => {
    const data = 'data' in error ? error.data : undefined; // expect diagnostic
    return failureCount < 3 && (data as { httpStatus?: number } | undefined)?.httpStatus === 503;
  },
};

function isReflectError(error: unknown): boolean {
  if (!(error instanceof TRPCClientError)) return false;
  const data: unknown = Reflect.get(error, 'data'); // expect diagnostic
  return typeof data === 'object' && data !== null && 'code' in data && data.code === 'CONFLICT';
}

function trpcErrorCode(error: Error): string | undefined {
  if (error.name !== 'TRPCClientError') return undefined;
  const data: unknown = Reflect.get(error, 'data'); // expect diagnostic
  if (typeof data !== 'object' || data === null || !('code' in data)) return undefined;
  return typeof data.code === 'string' ? data.code : undefined;
}

function isNamedReflectError(error: Error): boolean {
  return (
    error.name === 'TRPCClientError' && Reflect.get(error, 'data') !== undefined // expect diagnostic
  );
}

function isNamedFlatError(error: Error): boolean {
  return (
    error.name === 'TRPCClientError' &&
    (error as { data?: { code?: string } }).data?.code === 'NOT_FOUND' // expect diagnostic
  );
}

const reflectRetryOptions = {
  retry: (failureCount: number, error: unknown) =>
    failureCount < 3 && Reflect.get(error, 'data') !== undefined, // expect diagnostic
};

function isUnrelatedShapeError(error: unknown): boolean {
  if (!(error instanceof TRPCClientError)) return false;
  const shape = { data: { code: 'CONFLICT' } };
  const reflected = Reflect.get(shape, 'data');
  return error.data?.code === 'CONFLICT' || reflected !== undefined; // expect diagnostic
}
