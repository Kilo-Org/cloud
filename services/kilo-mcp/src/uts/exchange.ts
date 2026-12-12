import {
  KILO_API_MCP_CALL_SCOPE,
  KILO_API_MCP_READ_SCOPE,
  UTS_ACCESS_TOKEN_TYPE_URN,
  UTS_ENDPOINTS,
  UTS_GRANT_TYPES,
  UTS_TOKEN_EXCHANGE_TARGET_PARAM,
  UTS_TOKEN_PATH,
  TokenExchangeResponseSchema,
  TokenExchangeSlowDownSchema,
  UtsProcedureTargetSchema,
  resourceOriginOf,
  type UtsEnvironment,
} from '@kilocode/uts-contracts';
import type { KiloApiDelegation, KiloApiDelegationResult } from './delegation';

// Only the deployment's UTS issuer gets the MCP subject token. The exchange uses a
// separate STS caller token and lets UTS carry the subject's tenant into the result.
/** Bound on an exchange answer; a token response is far smaller. */
const EXCHANGE_RESPONSE_MAX_BYTES = 16_384;
/** Used when a 503 carries no usable `Retry-After`. */
const DEFAULT_RETRY_AFTER_SECONDS = 5;
const MAX_RETRY_AFTER_SECONDS = 3_600;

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

/** The RFC 6749 error codes of the contract; any other value is logged as `other`. */
const CONTRACT_ERRORS = [
  'invalid_request',
  'invalid_client',
  'invalid_grant',
  'invalid_scope',
  'invalid_target',
  'temporarily_unavailable',
  'slow_down',
] as const;
type ContractError = (typeof CONTRACT_ERRORS)[number];

function contractError(body: unknown): ContractError | 'other' {
  if (typeof body !== 'object' || body === null || !('error' in body)) return 'other';
  const found = CONTRACT_ERRORS.find(code => code === body.error);
  return found ?? 'other';
}

/** The body as text, or null when it is over `max` bytes (the rest is cancelled, never read). */
async function boundedText(response: Response, max: number): Promise<string | null> {
  const declared = Number(response.headers.get('content-length') ?? '0');
  if (declared > max) {
    await response.body?.cancel();
    return null;
  }
  if (response.body === null) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = '';
  try {
    for (;;) {
      const read = await reader.read();
      if (read.done) return text + decoder.decode();
      const chunk: unknown = read.value;
      if (!(chunk instanceof Uint8Array) || (bytes += chunk.byteLength) > max) {
        await reader.cancel();
        return null;
      }
      text += decoder.decode(chunk, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function retryAfterSeconds(header: string | null): number {
  if (header === null || !/^\d{1,9}$/.test(header)) return DEFAULT_RETRY_AFTER_SECONDS;
  return Math.min(Math.max(Number(header), 1), MAX_RETRY_AFTER_SECONDS);
}

/** The longest `Retry-After` a contract 429 carries: its limiter window. */
const SLOW_DOWN_MAX_RETRY_AFTER_SECONDS = 60;

/** Logs the status and the contract's error code only: never a token, a body or a description. */
function failed(
  status: number | null,
  error: ContractError | 'other' | 'caller_denied'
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
    const scope =
      dedicatedScope ?? (target === undefined ? KILO_API_MCP_READ_SCOPE : KILO_API_MCP_CALL_SCOPE);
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

    const text = await boundedText(response, EXCHANGE_RESPONSE_MAX_BYTES);
    if (text === null) return failed(response.status, 'other');
    const parsed = parseJson(text);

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
        retryAfterSeconds: retryAfterSeconds(response.headers.get('retry-after')),
      };
    }
    const error = contractError(parsed);
    // Only a valid slow-down response can pause a subject or the isolate.
    if (response.status === 429) {
      const limited = TokenExchangeSlowDownSchema.safeParse(parsed);
      const retryAfter = response.headers.get('retry-after');
      const wait = retryAfter !== null && /^\d{1,2}$/.test(retryAfter) ? Number(retryAfter) : 0;
      if (!limited.success || wait < 1 || wait > SLOW_DOWN_MAX_RETRY_AFTER_SECONDS) {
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
