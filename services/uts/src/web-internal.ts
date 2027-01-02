import type { BrokerProofOptions, MintRequest, MintResult } from '@kilocode/sts-contracts';
import { resourceOriginOf } from '@kilocode/uts-contracts';
import { fetchWithTimeout } from '@kilocode/worker-utils';
import { readStsToken } from '@kilocode/worker-utils/sts-sender';
import type { UtsConfig } from './env';
import { currentTraceContext, parseTraceContext, traceHeaders } from './trace';

/**
 * The one UTS→Web call of a route that needs a Web answer: the STS token of the call's scope, the
 * bounded POST to Web's origin, and the response. Every caller turns a failure into its own
 * refusal; only the fixed step and reason reach a log line, never a token or the request.
 */

/** The default HTTP timeout of a `postWeb` call, also the Web leg of an authority call. */
export const WEB_POST_DEFAULT_TIMEOUT_MS = 8_000;

/** The mint surface of the `STS` binding the Web calls read. */
type WebMintBinding = { mintTokens(request: MintRequest, proof: string): Promise<MintResult> };

function canMint(binding: Partial<WebMintBinding> | undefined): binding is WebMintBinding {
  return typeof binding?.mintTokens === 'function';
}

/** Which step of the call failed, and why: enough for a log line, no input or token. */
export type WebPost =
  | { status: 'sent'; response: Response }
  | { status: 'unavailable'; reason: 'no_origin' | 'no_binding' }
  | { status: 'token_failed'; reason: string; deniedReason?: string }
  | { status: 'request_failed'; reason: 'timeout' | 'network' };

export type WebBrokerProof = BrokerProofOptions | (() => BrokerProofOptions);

export type WebPostCall = {
  /** The STS scope of the token Web's route checks. */
  scope: string;
  path: string;
  body: unknown;
  /** Extra request headers; `authorization` and `content-type` are always controlled by `postWeb`. */
  headers?: Record<string, string>;
  /** Defaults to `WEB_POST_DEFAULT_TIMEOUT_MS`. */
  timeoutMs?: number;
  /** Cancels both the STS token wait and the Web request when aborted. */
  signal?: AbortSignal;
  /** The per-workload broker caller proof settings the `mintTokens` call carries. */
  brokerProof: WebBrokerProof;
};

export async function postWeb(
  binding: Partial<WebMintBinding> | undefined,
  config: UtsConfig,
  context: { waitUntil(promise: Promise<unknown>): void },
  call: WebPostCall
): Promise<WebPost> {
  if (call.signal?.aborted) return { status: 'request_failed', reason: 'timeout' };
  const timeoutMs = call.timeoutMs ?? WEB_POST_DEFAULT_TIMEOUT_MS;
  const deadlineAt = Date.now() + timeoutMs;
  const remainingMs = () => deadlineAt - Date.now();
  const origin = resourceOriginOf(config.environment, 'kilo-api');
  if (origin === null) return { status: 'unavailable', reason: 'no_origin' };
  if (!call.path.startsWith('/') || call.path.startsWith('//')) {
    return { status: 'request_failed', reason: 'network' };
  }
  const url = new URL(call.path, origin);
  if (url.origin !== origin) {
    return { status: 'request_failed', reason: 'network' };
  }
  if (!canMint(binding)) return { status: 'unavailable', reason: 'no_binding' };
  if (remainingMs() <= 0) return { status: 'request_failed', reason: 'timeout' };
  let read;
  try {
    const proof = call.brokerProof;
    read = await readStsToken(binding, { audience: 'web', scope: call.scope }, context, {
      brokerProof: typeof proof === 'function' ? proof() : proof,
      ...(call.signal === undefined ? {} : { signal: call.signal }),
    });
  } catch {
    if (call.signal?.aborted) return { status: 'request_failed', reason: 'timeout' };
    return { status: 'token_failed', reason: 'threw' };
  }
  if (call.signal?.aborted) return { status: 'request_failed', reason: 'timeout' };
  if (read.kind !== 'token') {
    return {
      status: 'token_failed',
      reason: read.reason,
      ...(read.deniedReason === undefined ? {} : { deniedReason: read.deniedReason }),
    };
  }
  if (remainingMs() <= 0) return { status: 'request_failed', reason: 'timeout' };
  const headers = new Headers(call.headers);
  if (headers.has('traceparent') || headers.has('tracestate')) {
    const explicit = parseTraceContext(headers);
    headers.delete('traceparent');
    headers.delete('tracestate');
    for (const [name, value] of Object.entries(traceHeaders(explicit))) headers.set(name, value);
  } else {
    for (const [name, value] of Object.entries(traceHeaders(currentTraceContext()))) {
      headers.set(name, value);
    }
  }
  headers.set('authorization', `Bearer ${read.token}`);
  headers.set('content-type', 'application/json');
  const fetchTimeoutMs = remainingMs();
  if (fetchTimeoutMs <= 0) return { status: 'request_failed', reason: 'timeout' };
  try {
    return {
      status: 'sent',
      response: await fetchWithTimeout(
        (input, init) => fetch(input, init),
        url,
        {
          method: 'POST',
          body: JSON.stringify(call.body),
          headers,
          redirect: 'manual',
        },
        fetchTimeoutMs,
        call.signal
      ),
    };
  } catch (error) {
    return {
      status: 'request_failed',
      reason:
        (error instanceof Error || error instanceof DOMException) &&
        (error.name === 'TimeoutError' || error.name === 'AbortError')
          ? 'timeout'
          : 'network',
    };
  }
}
