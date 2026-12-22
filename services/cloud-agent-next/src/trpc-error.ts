import { PublicErrorCodeSchema, type ClientError } from '@kilocode/worker-utils/client-error';
import { TRPC_ERROR_CODES_BY_KEY } from '@trpc/server/rpc';
import { customerBillingFailureSchema } from '@kilocode/session-ingest-contracts';
import {
  CLOUD_AGENT_HTTP_STATUS_TO_TRPC_CODE,
  type CloudAgentTrpcErrorCode,
} from '@kilocode/app-shared/cloud-agent-error';

const NON_RETRYABLE_CODES = new Set([
  'PARSE_ERROR',
  'BAD_REQUEST',
  'UNAUTHORIZED',
  'PAYMENT_REQUIRED',
  'FORBIDDEN',
  'NOT_FOUND',
  'METHOD_NOT_SUPPORTED',
  'NOT_IMPLEMENTED',
  'CONFLICT',
  'PRECONDITION_FAILED',
  'PAYLOAD_TOO_LARGE',
  'UNSUPPORTED_MEDIA_TYPE',
  'UNPROCESSABLE_CONTENT',
]);

const STATUS_TO_TRPC_CODE: Partial<Record<number, CloudAgentTrpcErrorCode>> =
  CLOUD_AGENT_HTTP_STATUS_TO_TRPC_CODE;

type TrpcErrorData = {
  code: string;
  httpStatus: number;
  path?: string;
  [key: string]: unknown;
};

type ExplicitLegacyCause = {
  error: string;
  retryable: boolean;
};

function parseExplicitLegacyCause(cause: unknown): ExplicitLegacyCause | undefined {
  if (!cause || typeof cause !== 'object') return undefined;
  if (!('error' in cause) || !('retryable' in cause)) return undefined;
  const parsedError = PublicErrorCodeSchema.safeParse(cause.error);
  if (!parsedError.success || typeof cause.retryable !== 'boolean') {
    return undefined;
  }
  if ('message' in cause && cause.message !== undefined && typeof cause.message !== 'string') {
    return undefined;
  }
  return { error: parsedError.data, retryable: cause.retryable };
}

function parseBillingFailure(cause: unknown) {
  if (!cause || typeof cause !== 'object' || !('billingFailure' in cause)) return undefined;
  const parsed = customerBillingFailureSchema.safeParse(cause.billingFailure);
  return parsed.success ? parsed.data : undefined;
}

export function createClientError(code: string, message: string, retryable?: boolean): ClientError {
  return {
    code,
    message,
    retryable: NON_RETRYABLE_CODES.has(code) ? false : (retryable ?? true),
  };
}

export function projectTrpcErrorData(
  data: TrpcErrorData,
  message: string,
  cause?: unknown
): TrpcErrorData & { clientError: ClientError } {
  const explicitCause = parseExplicitLegacyCause(cause);
  const billingFailure = parseBillingFailure(cause);
  if (explicitCause) {
    const clientError = createClientError(explicitCause.error, message, explicitCause.retryable);
    return {
      ...data,
      error: explicitCause.error,
      retryable: clientError.retryable,
      clientError,
      ...(billingFailure ? { billingFailure } : {}),
    };
  }
  return {
    ...data,
    clientError: createClientError(data.code, message),
    ...(billingFailure ? { billingFailure } : {}),
  };
}

type BuildTrpcErrorResponseOptions = { retryable?: boolean };

export function buildTrpcErrorResponse(
  status: number,
  message: string,
  path?: string,
  options: BuildTrpcErrorResponseOptions = {}
): Response {
  const code = STATUS_TO_TRPC_CODE[status] ?? 'INTERNAL_SERVER_ERROR';
  const data = projectTrpcErrorData({ code, httpStatus: status, path }, message);
  const clientError =
    options.retryable === undefined
      ? data.clientError
      : { ...data.clientError, retryable: options.retryable };

  return new Response(
    JSON.stringify({
      error: {
        message,
        code: TRPC_ERROR_CODES_BY_KEY[code],
        data: { ...data, clientError },
      },
    }),
    {
      status,
      headers: { 'Content-Type': 'application/json' },
    }
  );
}
