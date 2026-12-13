import type { MintRequest, MintResult } from '@kilocode/sts-contracts';
import { resourceOriginOf } from '@kilocode/uts-contracts';
import { readStsToken } from '@kilocode/worker-utils/sts-sender';
import type { UtsConfig } from './env';

/**
 * The one UTS→Web call of a route that needs a Web answer: the STS token of the call's scope, the
 * bounded POST to Web's origin, and the response. Every caller turns a failure into its own
 * refusal; only the fixed step and reason reach a log line, never a token or the request.
 */

/** The mint surface of the `STS` binding the Web calls read. */
type WebMintBinding = { mintTokens(request: MintRequest): Promise<MintResult> };

function canMint(binding: Partial<WebMintBinding> | undefined): binding is WebMintBinding {
  return typeof binding?.mintTokens === 'function';
}

function newTimeoutError(): Error {
  const error = new Error('The operation was aborted due to timeout');
  error.name = 'TimeoutError';
  return error;
}

/**
 * `fetch` bounded by a cancellable `timeoutMs` timer, shared by the outbound clients that
 * must not pin a timer for the full bound after a fast answer (`AbortSignal.timeout`
 * cannot be cancelled). The timer stays armed across the fetch and the body's
 * consumption: it clears when the body is fully read, cancelled or errored, or at once
 * when the response has no body. A caller that cancels an unread body clears it too.
 */
export async function fetchWithTimeout(
  fetcher: typeof fetch,
  input: string | URL,
  init: RequestInit,
  timeoutMs: number
): Promise<Response> {
  const controller = new AbortController();
  const outer = init.signal ?? null;
  const onOuterAbort = () => controller.abort(outer?.reason);
  if (outer !== null) {
    if (outer.aborted) controller.abort(outer.reason);
    else outer.addEventListener('abort', onOuterAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(newTimeoutError()), timeoutMs);
  let cleanedUp = false;
  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    clearTimeout(timer);
    if (outer !== null) outer.removeEventListener('abort', onOuterAbort);
  };
  let response: Response;
  try {
    response = await fetcher(input, { ...init, signal: controller.signal });
  } catch (error) {
    cleanup();
    throw error;
  }
  const body = response.body;
  if (
    body === null ||
    response.status === 101 ||
    response.status === 204 ||
    response.status === 205 ||
    response.status === 304
  ) {
    cleanup();
    return response;
  }
  const reader = body.getReader() as ReadableStreamDefaultReader<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    async pull(streamController) {
      try {
        const chunk = await reader.read();
        if (chunk.done) {
          cleanup();
          streamController.close();
        } else if (chunk.value instanceof Uint8Array) {
          streamController.enqueue(chunk.value);
        }
      } catch (error) {
        cleanup();
        streamController.error(error);
      }
    },
    async cancel(reason) {
      cleanup();
      await reader.cancel(reason).catch(() => undefined);
    },
  });
  return new Response(stream, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

/** Which step of the call failed, and why: enough for a log line, no input or token. */
export type WebPost =
  | { status: 'sent'; response: Response }
  | { status: 'unavailable'; reason: 'no_origin' | 'no_binding' }
  | { status: 'token_failed'; reason: string; deniedReason?: string }
  | { status: 'request_failed'; reason: 'timeout' | 'network' };

export type WebPostCall = {
  /** The STS scope of the token Web's route checks. */
  scope: string;
  path: string;
  body: unknown;
  /** Extra request headers; `authorization` and `content-type` are always controlled by `postWeb`. */
  headers?: Record<string, string>;
  /** Defaults to the authority and sign-in calls' 8 seconds. */
  timeoutMs?: number;
};

export async function postWeb(
  binding: Partial<WebMintBinding> | undefined,
  config: UtsConfig,
  context: { waitUntil(promise: Promise<unknown>): void },
  call: WebPostCall
): Promise<WebPost> {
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
  let read;
  try {
    read = await readStsToken(binding, { audience: 'web', scope: call.scope }, context);
  } catch {
    return { status: 'token_failed', reason: 'threw' };
  }
  if (read.kind !== 'token') {
    return {
      status: 'token_failed',
      reason: read.reason,
      ...(read.deniedReason === undefined ? {} : { deniedReason: read.deniedReason }),
    };
  }
  const headers = new Headers(call.headers);
  headers.set('authorization', `Bearer ${read.token}`);
  headers.set('content-type', 'application/json');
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
        call.timeoutMs ?? 8_000
      ),
    };
  } catch (error) {
    return {
      status: 'request_failed',
      reason:
        error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')
          ? 'timeout'
          : 'network',
    };
  }
}
