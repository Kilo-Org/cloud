import {
  UTS_ACCESS_TOKEN_TYPE_URN,
  UTS_ENDPOINTS,
  UTS_GRANT_TYPES,
  UTS_TOKEN_DEFAULT_RETRY_AFTER_SECONDS,
  UTS_TOKEN_EXCHANGE_TARGET_PARAM,
  UTS_TOKEN_PATH,
  UTS_TOKEN_SLOW_DOWN_MAX_RETRY_AFTER_SECONDS,
  TokenExchangeResponseSchema,
  TokenExchangeSlowDownSchema,
  UtsProcedureTargetSchema,
  readUtsTokenResponseBody,
  resourceOriginOf,
  utsTokenExchangeErrorCode,
  utsTokenRetryAfterSeconds,
  type UtsEnvironment,
  type UtsTokenExchangeErrorCode,
} from '@kilocode/uts-contracts';
import {
  delegatedApiScope,
  type KiloApiDelegation,
  type KiloApiDelegationResult,
} from './delegation';

// Only the deployment's UTS issuer gets the MCP subject token. The exchange uses a
// separate STS caller token and lets UTS carry the subject's tenant into the result.

export type ExchangeCallerToken = (
  signal: AbortSignal
) => Promise<
  | { status: 'ok'; token: string }
  | { status: 'denied' }
  | { status: 'unavailable'; retryAfterSeconds: number }
>;

export type UtsTokenExchangeOptions = {
  environment: UtsEnvironment;
  callerToken: ExchangeCallerToken;
  /** The runtime fetch unless a test passes its own. */
  fetch?: typeof fetch;
};

/** Logs the status and the contract's error code only: never a token, a body or a description. */
function failed(
  status: number | null,
  error: UtsTokenExchangeErrorCode | 'other' | 'caller_denied'
): KiloApiDelegationResult {
  console.error(JSON.stringify({ event: 'kilo_mcp.exchange.failed', status, error }));
  return { status: 'failed' };
}

export function createUtsTokenExchange(options: UtsTokenExchangeOptions): KiloApiDelegation {
  const resource = resourceOriginOf(options.environment, 'kilo-api');
  if (resource === null) throw new Error('No Kilo API exchange resource');
  const endpoint = `${UTS_ENDPOINTS[options.environment].issuer}${UTS_TOKEN_PATH}`;
  const fetchImpl = options.fetch ?? fetch;

  return async ({ subjectToken, signal, target, scope: dedicatedScope }) => {
    if (
      target !== undefined &&
      (dedicatedScope !== undefined || !UtsProcedureTargetSchema.safeParse(target).success)
    ) {
      return failed(null, 'other');
    }
    const scope = delegatedApiScope(target, dedicatedScope);
    const caller = await options.callerToken(signal);
    if (caller.status === 'denied') return failed(null, 'caller_denied');
    if (caller.status === 'unavailable') {
      return { status: 'unavailable', retryAfterSeconds: caller.retryAfterSeconds };
    }

    const body = new URLSearchParams([
      ['grant_type', UTS_GRANT_TYPES.tokenExchange],
      ['subject_token', subjectToken],
      ['subject_token_type', UTS_ACCESS_TOKEN_TYPE_URN],
      ['requested_token_type', UTS_ACCESS_TOKEN_TYPE_URN],
      ['resource', resource],
      ['scope', scope],
      ...(target === undefined ? [] : [[UTS_TOKEN_EXCHANGE_TARGET_PARAM, target]]),
    ]);
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${caller.token}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: body.toString(),
      // The answer must come from the issuer itself; a 3xx is a failure, never followed.
      redirect: 'manual',
      signal,
    });

    const read = await readUtsTokenResponseBody(response);
    if (!read.ok) {
      if (read.reason === 'read_error') {
        return {
          status: 'unavailable',
          retryAfterSeconds: UTS_TOKEN_DEFAULT_RETRY_AFTER_SECONDS,
        };
      }
      return failed(response.status, 'other');
    }
    const parsed = read.body;

    if (response.status === 200) {
      const success = TokenExchangeResponseSchema.safeParse(parsed);
      if (!success.success || success.data.scope !== scope) {
        return failed(200, 'other');
      }
      return {
        status: 'issued',
        accessToken: success.data.access_token,
        expiresInSeconds: success.data.expires_in,
      };
    }
    if (response.status === 503) {
      return {
        status: 'unavailable',
        retryAfterSeconds: utsTokenRetryAfterSeconds(response.headers.get('retry-after')),
      };
    }
    const error = utsTokenExchangeErrorCode(parsed);
    // Only a valid slow-down response can pause a subject or the isolate.
    if (response.status === 429) {
      const limited = TokenExchangeSlowDownSchema.safeParse(parsed);
      const retryAfter = response.headers.get('retry-after');
      const wait = retryAfter !== null && /^\d{1,2}$/.test(retryAfter) ? Number(retryAfter) : 0;
      if (!limited.success || wait < 1 || wait > UTS_TOKEN_SLOW_DOWN_MAX_RETRY_AFTER_SECONDS) {
        return failed(429, error);
      }
      return limited.data.limit === 'subject'
        ? { status: 'throttled', retryAfterSeconds: wait }
        : { status: 'unavailable', retryAfterSeconds: wait };
    }
    if (response.status === 400 && error === 'invalid_grant') return { status: 'invalid_grant' };
    if (response.status === 400 && error === 'invalid_scope')
      return { status: 'insufficient_scope' };
    return failed(response.status, error);
  };
}
