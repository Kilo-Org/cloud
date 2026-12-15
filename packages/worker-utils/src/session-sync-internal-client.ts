import { readBoundedStream } from './bounded-stream-reader';
import {
  botReviewSessionLookupRequestSchema,
  hostedDeleteRequestSchema,
  hostedLeaseAdvanceRequestSchema,
  hostedLeaseAdvanceResponseSchema,
  hostedMetadataRequestSchema,
  hostedPrecreateRequestSchema,
  hostedPrecreateResponseSchema,
  hostedSessionResponseSchema,
  revocationCleanupSessionsRequestSchema,
  revocationCleanupSessionsResponseSchema,
  sessionIdentityLookupRequestSchema,
  sessionIdentityLookupResponseSchema,
  sessionScopesRequestSchema,
  sessionScopesResponseSchema,
  sessionSummariesRequestSchema,
  sessionSummariesResponseSchema,
  sessionListRequestSchema,
  sessionListResponseSchema,
  sessionLookupRequestSchema,
  sessionLookupResponseSchema,
  sessionSyncErrorBodySchema,
  sessionSyncInternalRoutes,
  type BotReviewSessionLookupRequest,
  type HostedDeleteRequest,
  type HostedLeaseAdvanceRequest,
  type HostedLeaseAdvanceResponse,
  type HostedMetadataRequest,
  type HostedPrecreateRequest,
  type HostedPrecreateResponse,
  type HostedSessionResponse,
  type RevocationCleanupSessionsRequest,
  type RevocationCleanupSessionsResponse,
  type SessionIdentityLookupRequest,
  type SessionIdentityLookupResponse,
  type SessionListRequest,
  type SessionListResponse,
  type SessionLookupRequest,
  type SessionLookupResponse,
  type SessionScopesRequest,
  type SessionScopesResponse,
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

async function call<T>(
  config: SessionSyncInternalClientConfig,
  method: 'POST' | 'PATCH' | 'DELETE',
  path: string,
  body: unknown,
  parse: (value: unknown) => T | undefined
): Promise<SessionSyncInternalResult<T>> {
  const send = config.fetch ?? fetch;
  const signal = AbortSignal.timeout(config.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  let response: Response;
  try {
    response = await send(`${trimOrigin(config.origin)}${path}`, {
      method,
      // `error` is not a valid redirect mode in workerd, which rejects the request before it is
      // sent. `manual` is valid everywhere and hands back the 3xx unchecked below.
      redirect: 'manual',
      headers: {
        authorization: `Bearer ${config.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
      signal,
    });
  } catch (error) {
    // The error is not echoed: a transport message can carry the origin or a header.
    if (isTimeoutError(error, signal)) {
      return refusal(null, 'timeout', 'The Session Sync request timed out');
    }
    return refusal(null, 'transport_error', 'The Session Sync request did not complete');
  }

  // The request carries a bearer token, so a redirect target never receives it: a 3xx answer (or a
  // browser-style opaque redirect with status 0) fails like a transport error.
  const responseType: string = response.type;
  if (responseType === 'opaqueredirect' || (response.status >= 300 && response.status <= 399)) {
    await response.body?.cancel().catch(() => undefined);
    return refusal(
      response.status >= 300 ? response.status : null,
      'transport_error',
      'The Session Sync request was redirected'
    );
  }

  let bytes: Uint8Array | null = null;
  if (response.body) {
    try {
      const read = await readBoundedStream(response.body, MAX_RESPONSE_BYTES);
      if (!read.ok)
        return refusal(response.status, 'invalid_response', 'The response is too large');
      bytes = read.bytes;
    } catch (error) {
      if (response.status >= 400 && response.status < 500) {
        return refusal(response.status, 'http_error', `The service answered ${response.status}`);
      }
      if (isTimeoutError(error, signal)) {
        return refusal(null, 'timeout', 'The Session Sync response timed out');
      }
      return refusal(null, 'transport_error', 'The Session Sync response stream failed');
    }
  }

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
}

/**
 * The typed client of Session Sync's internal endpoints. The token is the caller's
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

    lookupSessionIdentity(
      userID: string,
      request: SessionIdentityLookupRequest
    ): Promise<SessionSyncInternalResult<SessionIdentityLookupResponse>> {
      return call(
        config,
        'POST',
        sessionSyncInternalRoutes.identity(userID),
        sessionIdentityLookupRequestSchema.parse(request),
        parsedBy(sessionIdentityLookupResponseSchema)
      );
    },

    lookupBotReviewSession(
      request: BotReviewSessionLookupRequest
    ): Promise<SessionSyncInternalResult<SessionIdentityLookupResponse>> {
      return call(
        config,
        'POST',
        sessionSyncInternalRoutes.botReview(),
        botReviewSessionLookupRequestSchema.parse(request),
        parsedBy(sessionIdentityLookupResponseSchema)
      );
    },

    resolveSessionScopes(
      userID: string,
      request: SessionScopesRequest
    ): Promise<SessionSyncInternalResult<SessionScopesResponse>> {
      return call(
        config,
        'POST',
        sessionSyncInternalRoutes.scopes(userID),
        sessionScopesRequestSchema.parse(request),
        parsedBy(sessionScopesResponseSchema)
      );
    },

    listRevocationCleanupSessions(
      userID: string,
      request: RevocationCleanupSessionsRequest
    ): Promise<SessionSyncInternalResult<RevocationCleanupSessionsResponse>> {
      return call(
        config,
        'POST',
        sessionSyncInternalRoutes.revocationCleanup(userID),
        revocationCleanupSessionsRequestSchema.parse(request),
        parsedBy(revocationCleanupSessionsResponseSchema)
      );
    },
  };
}

export type SessionSyncInternalClient = ReturnType<typeof createSessionSyncInternalClient>;
