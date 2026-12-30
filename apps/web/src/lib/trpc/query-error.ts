export const TRANSIENT_TRPC_CODES = new Set([
  'TIMEOUT',
  'TOO_MANY_REQUESTS',
  'INTERNAL_SERVER_ERROR',
  'BAD_GATEWAY',
  'SERVICE_UNAVAILABLE',
  'GATEWAY_TIMEOUT',
]);

export const NON_RETRYABLE_QUERY_ERROR_CODES = new Set([
  'BAD_REQUEST',
  'FORBIDDEN',
  'METHOD_NOT_SUPPORTED',
  'NOT_FOUND',
  'PAYLOAD_TOO_LARGE',
  'UNAUTHORIZED',
]);

export function getQueryErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const candidate = error as {
    data?: { code?: unknown };
    shape?: { data?: { code?: unknown } };
  };
  const code = candidate.data?.code ?? candidate.shape?.data?.code;
  return typeof code === 'string' ? code : undefined;
}

export function isRetryableQueryError(error: unknown): boolean {
  const code = getQueryErrorCode(error);
  return code === undefined || !NON_RETRYABLE_QUERY_ERROR_CODES.has(code);
}
