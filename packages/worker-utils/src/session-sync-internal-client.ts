import { withTimeoutSignal } from './fetch-timeout';
import {
  hostedDeleteRequestSchema,
  hostedLeaseAdvanceRequestSchema,
  hostedLeaseAdvanceResponseSchema,
  hostedMetadataRequestSchema,
  hostedPrecreateRequestSchema,
  hostedPrecreateResponseSchema,
  hostedSessionResponseSchema,
  sessionSummariesRequestSchema,
  sessionSummariesResponseSchema,
  sessionListRequestSchema,
  sessionListResponseSchema,
  sessionLookupRequestSchema,
  sessionLookupResponseSchema,
  sessionSyncErrorBodySchema,
  sessionSyncInternalRoutes,
  type HostedDeleteRequest,
  type HostedLeaseAdvanceRequest,
  type HostedLeaseAdvanceResponse,
  type HostedMetadataRequest,
  type HostedPrecreateRequest,
  type HostedPrecreateResponse,
  type HostedSessionResponse,
  type SessionListRequest,
  type SessionListResponse,
  type SessionLookupRequest,
  type SessionLookupResponse,
  type SessionSummariesRequest,
  type SessionSummariesResponse,
} from './session-sync-internal-contract';

/** A refusal or transport failure. `status` is null when no HTTP response arrived. */
export type SessionSyncInternalFailure = {
  ok: false;
  status: number | null;
  code: string;
  message: string;
};
export type SessionSyncInternalResult<T> = { ok: true; value: T } | SessionSyncInternalFailure;

export type SessionSyncInternalClientConfig = {
  /** The Worker's origin, for example `https://session-sync.kiloapps.io`. */
  origin: string;
  /**
   * Only a `session-sync:hosted-lifecycle.write` or `session-sync:summaries.read` STS token. The
   * caller mints it per request; this client never reads a secret or mints a credential.
   */
  token: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  /** Cancels every request made by this client, including its fetch and response body reads. */
  signal?: AbortSignal;
};

type Schema<T> = {
  safeParse(value: unknown): { success: true; data: T } | { success: false };
};

/**
 * A full 200-summary page with the largest supported titles exceeds 512 KiB once multibyte and
 * JSON-escaped characters are encoded, so the bound matches session-sync's 2 MiB page bound.
 */
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 15_000;
const ABORTED = Symbol('session-sync-request-aborted');

function trimOrigin(origin: string): string {
  return origin.replace(/\/+$/, '');
}

function refusal(status: number | null, code: string, message: string): SessionSyncInternalFailure {
  return { ok: false, status, code, message };
}

function parsedBy<T>(schema: Schema<T>): (value: unknown) => T | undefined {
  return value => {
    const parsed = schema.safeParse(value);
    return parsed.success ? parsed.data : undefined;
  };
}

function isTimeoutError(error: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) return true;
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    (error as { name?: unknown }).name === 'TimeoutError'
  );
}

/**
 * Resolves `ABORTED` as soon as the signal aborts even if a fetch implementation ignores it.
 * A value that arrives after abort is handed to `onLateValue` so its resources can be released
 * without delaying the already-settled caller. Rejections from the underlying work still propagate
 * when they win the race.
 */
function raceAbort<T>(
  work: Promise<T>,
  signal: AbortSignal,
  onLateValue?: (value: T) => void
): Promise<T | typeof ABORTED> {
  const releaseLateValue = (value: T): void => {
    try {
      onLateValue?.(value);
    } catch {
      // Releasing a late response must never surface as a second result.
    }
  };
  if (signal.aborted) {
    void work.then(releaseLateValue, () => undefined);
    return Promise.resolve(ABORTED);
  }
  let settled = false;
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      void work.then(releaseLateValue, () => undefined);
      resolve(ABORTED);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    void work.then(
      value => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      error => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        reject(error);
      }
    );
  });
}

/** Cancels a response body without waiting on or surfacing its cancellation. */
function cancelResponseBody(response: Response): void {
  try {
    void response.body?.cancel().catch(() => undefined);
  } catch {
    // The body was already locked, disturbed or cancelled.
  }
}

type ResponseBodyRead =
  | { ok: true; bytes: Uint8Array<ArrayBuffer> }
  | { ok: false; reason: 'too_large' | 'timeout' | 'failed' };

/**
 * Reads a response body under the caller's cancellable deadline signal. A stalled stream read is
 * cancelled as soon as the signal aborts, and the original stream error stays classified.
 */
async function readResponseBody(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal
): Promise<ResponseBodyRead> {
  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    reader = body.getReader();
  } catch {
    return { ok: false, reason: 'failed' };
  }
  let aborted = false;
  const onAbort = () => {
    aborted = true;
    void reader.cancel(signal.reason).catch(() => undefined);
  };
  if (signal.aborted) onAbort();
  else signal.addEventListener('abort', onAbort, { once: true });
  try {
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    for (;;) {
      if (aborted || signal.aborted) return { ok: false, reason: 'timeout' };
      const { done, value } = await reader.read();
      if (aborted || signal.aborted) return { ok: false, reason: 'timeout' };
      if (done) {
        const bytes = new Uint8Array(totalBytes);
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.byteLength;
        }
        return { ok: true, bytes };
      }
      if (!(value instanceof Uint8Array)) {
        void reader.cancel('response yielded a non-byte chunk').catch(() => undefined);
        return { ok: false, reason: 'failed' };
      }
      if (value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > MAX_RESPONSE_BYTES) {
        void reader.cancel('response too large').catch(() => undefined);
        return { ok: false, reason: 'too_large' };
      }
      chunks.push(value);
    }
  } catch (error) {
    if (aborted || isTimeoutError(error, signal)) return { ok: false, reason: 'timeout' };
    return { ok: false, reason: 'failed' };
  } finally {
    signal.removeEventListener('abort', onAbort);
    try {
      reader.releaseLock();
    } catch {
      // The reader was already released by a cancellation that settled first.
    }
  }
}

async function call<T>(
  config: SessionSyncInternalClientConfig,
  method: 'POST' | 'PATCH' | 'DELETE',
  path: string,
  body: unknown,
  parse: (value: unknown) => T | undefined
): Promise<SessionSyncInternalResult<T>> {
  const send = config.fetch ?? fetch;
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  try {
    return await withTimeoutSignal(
      timeoutMs,
      async signal => {
        const timedOut = (): SessionSyncInternalFailure =>
          refusal(null, 'timeout', 'The Session Sync request timed out');
        const responseTimedOut = (): SessionSyncInternalFailure =>
          refusal(null, 'timeout', 'The Session Sync response timed out');
        if (signal.aborted) return timedOut();
        let response: Response;
        try {
          const sent = await raceAbort(
            send(`${trimOrigin(config.origin)}${path}`, {
              method,
              // `error` is not a valid redirect mode in workerd, which rejects the request before
              // it is sent. `manual` is valid everywhere and hands back the 3xx unchecked below.
              redirect: 'manual',
              headers: {
                authorization: `Bearer ${config.token}`,
                'content-type': 'application/json',
              },
              body: JSON.stringify(body),
              signal,
            }),
            signal,
            cancelResponseBody
          );
          if (sent === ABORTED) return timedOut();
          response = sent;
        } catch (error) {
          // The error is not echoed: a transport message can carry the origin or a header.
          if (isTimeoutError(error, signal)) return timedOut();
          return refusal(null, 'transport_error', 'The Session Sync request did not complete');
        }
        if (signal.aborted) {
          cancelResponseBody(response);
          return responseTimedOut();
        }

        // The request carries a bearer token, so a redirect target never receives it: a 3xx answer
        // (or a browser-style opaque redirect with status 0) fails like a transport error.
        const responseType: string = response.type;
        if (
          responseType === 'opaqueredirect' ||
          (response.status >= 300 && response.status <= 399)
        ) {
          cancelResponseBody(response);
          return refusal(
            response.status >= 300 ? response.status : null,
            'transport_error',
            'The Session Sync request was redirected'
          );
        }

        let bytes: Uint8Array | null = null;
        if (response.body) {
          const read = await readResponseBody(response.body, signal);
          if (!read.ok) {
            if (read.reason === 'too_large')
              return refusal(response.status, 'invalid_response', 'The response is too large');
            if (response.status >= 400 && response.status < 500) {
              return refusal(
                response.status,
                'http_error',
                `The service answered ${response.status}`
              );
            }
            if (read.reason === 'timeout' || signal.aborted) return responseTimedOut();
            return refusal(null, 'transport_error', 'The Session Sync response stream failed');
          }
          bytes = read.bytes;
        }
        if (signal.aborted) return responseTimedOut();

        let text: string;
        try {
          text =
            bytes === null
              ? ''
              : new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
        } catch {
          return refusal(response.status, 'invalid_response', 'The response is not valid UTF-8');
        }
        let value: unknown;
        try {
          value = text === '' ? null : JSON.parse(text);
        } catch {
          return refusal(response.status, 'invalid_response', 'The response is not valid JSON');
        }

        if (!response.ok) {
          const error = sessionSyncErrorBodySchema.safeParse(value);
          if (error.success)
            return refusal(response.status, error.data.error.code, error.data.error.message);
          return refusal(response.status, 'http_error', `The service answered ${response.status}`);
        }

        const parsed = parse(value);
        return parsed === undefined
          ? refusal(response.status, 'invalid_response', 'The response does not match the contract')
          : { ok: true, value: parsed };
      },
      config.signal
    );
  } catch {
    return config.signal?.aborted === true
      ? refusal(null, 'timeout', 'The Session Sync request timed out')
      : refusal(null, 'transport_error', 'The Session Sync request did not complete');
  }
}

/**
 * The typed client of Session Sync's seven internal endpoints. The token is the caller's
 * responsibility: `cloud-agent-next` mints `session-sync:hosted-lifecycle.write` and `web` mints
 * `session-sync:summaries.read` for exactly the call it makes.
 */
export function createSessionSyncInternalClient(config: SessionSyncInternalClientConfig) {
  return {
    precreateHostedSession(
      sessionID: string,
      request: HostedPrecreateRequest
    ): Promise<SessionSyncInternalResult<HostedPrecreateResponse>> {
      return call(
        config,
        'POST',
        sessionSyncInternalRoutes.precreate(sessionID),
        hostedPrecreateRequestSchema.parse(request),
        parsedBy(hostedPrecreateResponseSchema)
      );
    },

    advanceProducerLease(
      sessionID: string,
      request: HostedLeaseAdvanceRequest
    ): Promise<SessionSyncInternalResult<HostedLeaseAdvanceResponse>> {
      return call(
        config,
        'POST',
        sessionSyncInternalRoutes.advanceLease(sessionID),
        hostedLeaseAdvanceRequestSchema.parse(request),
        parsedBy(hostedLeaseAdvanceResponseSchema)
      );
    },

    updateHostedMetadata(
      sessionID: string,
      request: HostedMetadataRequest
    ): Promise<SessionSyncInternalResult<HostedSessionResponse>> {
      return call(
        config,
        'PATCH',
        sessionSyncInternalRoutes.metadata(sessionID),
        hostedMetadataRequestSchema.parse(request),
        parsedBy(hostedSessionResponseSchema)
      );
    },

    deleteHostedSession(
      sessionID: string,
      request: HostedDeleteRequest
    ): Promise<SessionSyncInternalResult<HostedSessionResponse>> {
      return call(
        config,
        'DELETE',
        sessionSyncInternalRoutes.delete(sessionID),
        hostedDeleteRequestSchema.parse(request),
        parsedBy(hostedSessionResponseSchema)
      );
    },

    getSessionSummaries(
      userID: string,
      request: SessionSummariesRequest
    ): Promise<SessionSyncInternalResult<SessionSummariesResponse>> {
      return call(
        config,
        'POST',
        sessionSyncInternalRoutes.summaries(userID),
        sessionSummariesRequestSchema.parse(request),
        parsedBy(sessionSummariesResponseSchema)
      );
    },

    listSessionSummaries(
      userID: string,
      request: SessionListRequest
    ): Promise<SessionSyncInternalResult<SessionListResponse>> {
      return call(
        config,
        'POST',
        sessionSyncInternalRoutes.list(userID),
        sessionListRequestSchema.parse(request),
        parsedBy(sessionListResponseSchema)
      );
    },

    lookupSession(
      userID: string,
      request: SessionLookupRequest
    ): Promise<SessionSyncInternalResult<SessionLookupResponse>> {
      return call(
        config,
        'POST',
        sessionSyncInternalRoutes.lookup(userID),
        sessionLookupRequestSchema.parse(request),
        parsedBy(sessionLookupResponseSchema)
      );
    },
  };
}

export type SessionSyncInternalClient = ReturnType<typeof createSessionSyncInternalClient>;
