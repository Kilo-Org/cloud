import { isTRPCClientError, TRPCClientError } from '@trpc/client';
import { getQueryErrorCode, isRetryableQueryError } from '@/lib/trpc/query-error';
import {
  isTerminalCloudAgentAccessError,
  readCloudAgentErrorFields,
} from '@kilocode/app-shared/cloud-agent-error';
import {
  readTrpcErrorEnvelopeData,
  readTrpcErrorEnvelopeField,
} from '@kilocode/app-shared/control-plane';
import { readCloudAgentErrorCode } from '@/lib/cloud-agent-next/cloud-agent-error';

declare const query: {
  state: { error?: { data?: { code?: string }; shape?: { data?: { code?: string } } } };
};
declare const record: { data: { code: string } };
declare const schema: { safeParse: (value: unknown) => { data?: { code?: string } } };

function isAccessError(error: unknown): boolean {
  return (
    error instanceof TRPCClientError &&
    ['UNAUTHORIZED', 'FORBIDDEN', 'NOT_FOUND'].includes(getQueryErrorCode(error) ?? '')
  );
}

function isEnvelopeAwareError(error: unknown): boolean {
  return (
    error instanceof TRPCClientError &&
    (error.data?.code === 'NOT_FOUND' || error.shape?.data?.code === 'NOT_FOUND')
  );
}

function isGuardedSafeError(error: unknown): boolean {
  if (!isTRPCClientError(error)) return false;
  return getQueryErrorCode(error) === 'FORBIDDEN';
}

function isTypedEnvelopeError(error: TRPCClientError): boolean {
  return error.data?.code === 'NOT_FOUND' || error.shape?.data?.code === 'NOT_FOUND';
}

const isShapedError = (error: unknown): boolean =>
  error instanceof TRPCClientError && error.shape?.data?.code === 'UNAUTHORIZED';

function isAliasedError(error: unknown): boolean {
  if (!(error instanceof TRPCClientError)) return false;
  const code = getQueryErrorCode(error);
  return code === 'CONFLICT' || error.data?.code === 'CONFLICT';
}

function isPlainObjectError(error: { data?: { code?: string } }): boolean {
  return error.data?.code === 'CONFLICT';
}

function isWritableError(error: { data?: { code?: string } }): boolean {
  error.data!.code = 'CONFLICT';
  return error instanceof TRPCClientError;
}

const retryOptions = {
  retry: (failureCount: number, error: unknown) =>
    failureCount < 3 && getQueryErrorCode(error) !== 'CONFLICT',
};

const pollingOptions = {
  refetchInterval: (current: typeof query) =>
    (current.state.error?.data?.code ?? current.state.error?.shape?.data?.code) === 'FORBIDDEN'
      ? false
      : 3000,
};

const errorHandlers = {
  onError: (error: unknown) => {
    if (error instanceof TRPCClientError && error.data?.code === 'CONFLICT') {
      return 'conflict';
    }
    return 'other';
  },
};

function isReflectEnvelopeAware(error: unknown): boolean {
  if (!(error instanceof TRPCClientError)) return false;
  const data = Reflect.get(error, 'data');
  if (typeof data === 'object' && data !== null && 'code' in data && data.code === 'CONFLICT') {
    return true;
  }
  const shape = Reflect.get(error, 'shape');
  if (typeof shape === 'object' && shape !== null) {
    const shapeData = Reflect.get(shape, 'data');
    if (
      typeof shapeData === 'object' &&
      shapeData !== null &&
      'code' in shapeData &&
      shapeData.code === 'CONFLICT'
    ) {
      return true;
    }
  }
  return false;
}

function trpcErrorCodeHelper(error: Error): string | undefined {
  if (error.name !== 'TRPCClientError') return undefined;
  return getQueryErrorCode(error);
}

function isReflectSafeParseError(error: unknown): boolean {
  if (!(error instanceof TRPCClientError)) return false;
  const parsedError = schema.safeParse({});
  return Reflect.get(parsedError, 'data') !== undefined;
}

function readPlainErrorData(error: { data?: { code?: string } }): string | undefined {
  return Reflect.get(error, 'data')?.code;
}

const parsedError = schema.safeParse({});
const safeParseCode = parsedError.data?.code;
const nonErrorCode = record.data.code;
const shapedRead = query.state.error?.shape?.data?.code;

export {
  errorHandlers,
  isReflectEnvelopeAware,
  readPlainErrorData,
  trpcErrorCodeHelper,
  isAccessError,
  isAliasedError,
  isEnvelopeAwareError,
  isGuardedSafeError,
  isPlainObjectError,
  isShapedError,
  isTypedEnvelopeError,
  isWritableError,
  nonErrorCode,
  pollingOptions,
  retryOptions,
  safeParseCode,
  shapedRead,
};

function isShapedHttpStatusError(error: unknown): boolean {
  return error.data?.httpStatus === 401 || error.shape?.data?.httpStatus === 401;
}

function isHelperStatusError(error: unknown): boolean {
  return readCloudAgentErrorFields(error).httpStatus === 401;
}

function isRetryableHelperError(error: unknown): boolean {
  return isRetryableQueryError(error);
}

function isTerminalHelperError(error: unknown): boolean {
  return isTerminalCloudAgentAccessError(error);
}

function isEnvelopeDataError(error: unknown): boolean {
  return readTrpcErrorEnvelopeData(error)?.code === 'CONFLICT';
}

function isEnvelopeFieldError(error: unknown): boolean {
  return readTrpcErrorEnvelopeField(error, 'httpStatus') === 401;
}

function isCloudAgentCodeError(error: unknown): boolean {
  return readCloudAgentErrorCode(error, new Set(['CONFLICT'])) === 'CONFLICT';
}

function isExtractedEnvelopeError(error: unknown): boolean {
  const flat = error.data;
  const shaped = error.shape?.data;
  return flat !== undefined || shaped !== undefined;
}

function isPlainObjectStatusError(error: { data?: { httpStatus?: number } }): boolean {
  return error.data?.httpStatus === 500;
}

type SlackMissingScopeError = { data: { error: 'missing_scope' } };

function isSlackMissingScopeError(error: unknown): error is SlackMissingScopeError {
  return (error as SlackMissingScopeError).data.error === 'missing_scope';
}
