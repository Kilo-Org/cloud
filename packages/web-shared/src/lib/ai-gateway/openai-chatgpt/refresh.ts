import 'server-only';

import { db, readDb } from '@kilocode/web-shared/lib/drizzle';
import { isRecord } from '@kilocode/web-shared/lib/ai-gateway/providers/json-schema-traversal';
import { OPENAI_CLIENT_ID } from '@kilocode/web-shared/lib/config.server';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import {
  OPENAI_RESOURCE,
  OPENAI_TOKEN_ENDPOINT,
} from '@kilocode/web-shared/lib/auth/openai/config';
import {
  createOpenAiChatGptConnectionSealingKey,
  healthyOpenAiChatGptConnection,
  markOpenAiChatGptConnectionErrored,
  openAiChatGptOwnerKey,
  readOpenAiChatGptConnectionRow,
  writeOpenAiChatGptConnection,
  type OpenAiChatGptOwner,
  type OpenAiChatGptStoredConnection,
} from './store';
import {
  OPENAI_CHATGPT_REFRESH_KMS_ACTOR,
  readOpenAiChatGptConnection,
  type OpenAiChatGptSealingKey,
} from './connection-encryption';
import type { OpenAiChatGptConnection } from './types';
import {
  openAiChatGptAccessTokenCacheGeneration,
  readOpenAiChatGptAccessTokenCache,
  writeOpenAiChatGptAccessTokenCache,
} from './access-token-cache';

/*
 * Refreshes the delegated OpenAI access token for a "Sign in with ChatGPT"
 * connection. An unexpired stored access token is served while it has more than
 * `OPENAI_CHATGPT_REFRESH_WINDOW_SECONDS` left, and also while OpenAI's
 * `earliest_refresh_at` says the refresh window has not opened; an expired
 * token is never served. Otherwise each refresh attempt reads the row on the
 * primary outside any transaction and sends the token request outside a
 * transaction too, then opens a short `SELECT ... FOR UPDATE` transaction only
 * to commit the rotated pair or a terminal failure. That commit compares the
 * credential key id read before the request, so a concurrent reconnect,
 * sibling rotation, or delete is never overwritten; a concurrent disable still
 * stores the rotated credential without turning the row back on. A terminal
 * failure records the credential it rejected, so it never discards a sibling
 * rotation of that same credential that commits after it. Neither a retry, its
 * backoff sleep, a stalled token endpoint, nor a KMS round trip keeps the lock
 * or a pool connection open.
 *
 * Nothing here ever logs, returns or embeds a token, a refresh token or the
 * client secret in an exception message. A failed refresh logs only the failure
 * reason and the connection-owner key from `openAiChatGptOwnerKey(owner)`: the
 * member's user id with their organization id (or `personal`), or
 * `shared-services:<organizationId>` for a shared-services connection. The
 * `logRefreshFailure` doc describes the code-plus-owner line it writes.
 */

/** Refresh this many seconds before the access token actually expires. */
export const OPENAI_CHATGPT_REFRESH_WINDOW_SECONDS = 60;

/** Total attempts for a retryable refresh failure. */
export const OPENAI_CHATGPT_REFRESH_MAX_ATTEMPTS = 3;

/** Base delay for the exponential backoff between retryable attempts. */
export const OPENAI_CHATGPT_REFRESH_INITIAL_BACKOFF_MS = 250;

/**
 * Upper bound on a single retry delay. OpenAI may send `Retry-After` on a
 * throttling response; the delay honors it but stays inside the gateway request
 * budget instead of sleeping for however long the header names.
 */
export const OPENAI_CHATGPT_REFRESH_MAX_BACKOFF_MS = 10_000;

/**
 * Bound on one token request. The request runs outside any transaction, so a
 * stalled token endpoint never pins a row lock or pool connection; the budget
 * still bounds the whole exchange, response body included, so the attempt fails
 * promptly. A normal exchange answers in well under a second; three attempts
 * with their backoff stay inside the gateway request budget.
 */
export const OPENAI_CHATGPT_REFRESH_REQUEST_TIMEOUT_MS = 5_000;

/** Shown when the connection can no longer be refreshed and must be reconnected. */
export const OPENAI_CHATGPT_RECONNECT_MESSAGE =
  'Your ChatGPT connection has expired. Reconnect to continue.';

/**
 * OAuth error codes that mean the stored refresh token can never work again.
 * The credential is dead: `markOpenAiChatGptConnectionErrored` clears the stored OpenAI
 * token set and marks the connection errored, and the user is told to reconnect.
 * OpenAI's "Errors and recovery" reference names this set for token sharing.
 */
const TERMINAL_REFRESH_ERROR_CODES: Record<string, true> = {
  invalid_grant: true,
  invalid_refresh_token: true,
  token_expired: true,
  refresh_token_expired: true,
  refresh_token_invalidated: true,
  refresh_token_reused: true,
};

/** A conflict is a lost race against a sibling refresh; retrying can win. */
const RETRYABLE_REFRESH_ERROR_CODE = 'refresh_token_conflict';

/** The code logged, and never the credential, when the request budget runs out. */
const REFRESH_REQUEST_TIMEOUT_ERROR_CODE = 'request_timeout';

/** The code logged when no data key could be created to store a rotated token set. */
const KMS_UNAVAILABLE_ERROR_CODE = 'kms_unavailable';

/**
 * The outcome of resolving a usable delegated access token. `terminal` is
 * distinct from `failed`: a terminal outcome means OpenAI has already rejected
 * the stored credential for good (the connection is cleared and marked
 * errored), so the caller must not keep serving the request through another
 * billing path. `failed` is a transient refresh failure that leaves the stored
 * credential in place.
 */
export type OpenAiChatGptAccessTokenOutcome =
  | {
      kind: 'access_token';
      accessToken: string;
      /**
       * The key id of the envelope that holds `accessToken`. Every write seals a new one, so
       * it names this exact stored credential: a refusal can disable it without decrypting
       * the row again.
       */
      credentialKeyId: string;
    }
  | { kind: 'no_connection' }
  | { kind: 'terminal' }
  | { kind: 'failed' }
  /**
   * The KMS service did not open the stored connection, or could not create the data key a
   * refresh must store the rotated token set under, such as during an outage. The connection
   * exists, so the caller must not serve the request through another billing path either.
   */
  | { kind: 'kms_unavailable' };

/**
 * One refresh attempt. `retry` is a retryable failure that the caller backs off
 * from before another attempt takes a fresh read. `retryAfterMs` carries the
 * server's own `Retry-After` delay when the response provided one.
 */
type InternalAccessTokenOutcome = {
  kind: 'access_token';
  accessToken: string;
  credentialKeyId: string;
  /** Epoch seconds at which the token stops being usable without a refresh. */
  usableUntilSeconds: number;
  createdBy?: string;
  /** The cache generation captured after the write that produced this token. */
  cacheGeneration: number;
};

type RefreshAttempt =
  | InternalAccessTokenOutcome
  | { kind: 'no_connection' }
  | { kind: 'terminal' }
  | { kind: 'failed' }
  | { kind: 'kms_unavailable' }
  | { kind: 'retry'; retryAfterMs?: number };

/**
 * Single-flight per owner within one process: concurrent callers share the same
 * in-flight refresh instead of each issuing their own request.
 */
const inFlightRefreshes = new Map<string, Promise<OpenAiChatGptAccessTokenOutcome>>();

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function backoffDelayMs(attempt: number): number {
  const exponential = OPENAI_CHATGPT_REFRESH_INITIAL_BACKOFF_MS * 2 ** (attempt - 1);
  const jitter = Math.floor(Math.random() * OPENAI_CHATGPT_REFRESH_INITIAL_BACKOFF_MS);
  return exponential + jitter;
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function refreshRequestHeaders(clientSecret: string): string {
  // OpenAI authenticates the confidential client with HTTP Basic, with both
  // halves form-urlencoded exactly as the spec requires.
  const credentials = `${encodeURIComponent(OPENAI_CLIENT_ID)}:${encodeURIComponent(clientSecret)}`;
  return `Basic ${Buffer.from(credentials).toString('base64')}`;
}

/**
 * Posts the refresh grant. `resource` repeats the exact value used in the
 * original authorization request; omitting it returns a token scoped to
 * nothing, which would silently break every OpenAI call.
 *
 * `signal` bounds the whole exchange, response body included, so a stalled
 * token endpoint may not outlive its budget.
 */
async function postRefreshRequest(
  refreshToken: string,
  clientSecret: string,
  signal: AbortSignal
): Promise<Response> {
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: OPENAI_CLIENT_ID,
    resource: OPENAI_RESOURCE,
  });

  return fetch(OPENAI_TOKEN_ENDPOINT, {
    method: 'POST',
    redirect: 'error',
    headers: {
      Authorization: refreshRequestHeaders(clientSecret),
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: body.toString(),
    signal,
  });
}

async function readResponseBody(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

/**
 * Field of an untyped JSON token response. Arrays are not bodies, so they read
 * as missing: the current object checks also accepted arrays, but a token
 * response is always a JSON object, so an array body reading as missing is
 * behavior-preserving for every real response, and it matches the package's
 * `isRecord` convention that arrays are not records.
 */
function readField(body: unknown, field: string): unknown {
  return isRecord(body) ? body[field] : undefined;
}

function readStringField(source: unknown, field: string): string | undefined {
  const value = readField(source, field);
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/** Extracts the OAuth `error` code, tolerating both the string and object forms. */
function readOAuthErrorCode(body: unknown): string | undefined {
  const error = readField(body, 'error');
  if (typeof error === 'string') return error;
  return readStringField(error, 'code');
}

function readExpiresIn(body: unknown): number | undefined {
  const value = readField(body, 'expires_in');
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

/**
 * Epoch seconds before which OpenAI asks that the token not be refreshed
 * again. The token response is not typed by the spec, so both an epoch-seconds
 * number and an ISO-8601 string are accepted; an unreadable value is ignored
 * rather than guessed.
 */
function readEarliestRefreshAt(body: unknown): number | undefined {
  const value = readField(body, 'earliest_refresh_at');
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? undefined : Math.floor(parsed / 1000);
  }
  return undefined;
}

/**
 * `Retry-After` as a delay in milliseconds. Both the delta-seconds and the
 * HTTP-date forms are accepted; a missing or unreadable header is undefined so
 * the caller falls back to its own backoff.
 */
function readRetryAfterMs(response: Response): number | undefined {
  const header = response.headers.get('retry-after');
  if (!header) return undefined;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) return Number.parseInt(trimmed, 10) * 1000;
  const date = Date.parse(trimmed);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

/**
 * True when the stored token can serve a request without refreshing. A token
 * with time left is served while it is fresh, and also while OpenAI's
 * `earliest_refresh_at` says the refresh window has not opened yet. An expired
 * token is never served: it must refresh, whatever `earliest_refresh_at` says.
 */
function isUsableWithoutRefresh(connection: OpenAiChatGptConnection, now: number): boolean {
  if (!connection.access_token || connection.expires_at <= now) return false;
  if (connection.expires_at - now > OPENAI_CHATGPT_REFRESH_WINDOW_SECONDS) return true;
  return connection.earliest_refresh_at !== undefined && now < connection.earliest_refresh_at;
}

/**
 * Epoch seconds at which the stored token stops being usable without a
 * refresh: the earlier of its expiry and the end of the refresh window, unless
 * `earliest_refresh_at` extends that window further, but never past expiry.
 */
function usableUntilSeconds(connection: OpenAiChatGptConnection): number {
  const windowDeadline = connection.expires_at - OPENAI_CHATGPT_REFRESH_WINDOW_SECONDS;
  return Math.min(
    connection.expires_at,
    Math.max(windowDeadline, connection.earliest_refresh_at ?? Number.NEGATIVE_INFINITY)
  );
}

function toPublicAccessTokenOutcome(
  outcome: InternalAccessTokenOutcome
): OpenAiChatGptAccessTokenOutcome {
  return {
    kind: 'access_token',
    accessToken: outcome.accessToken,
    credentialKeyId: outcome.credentialKeyId,
  };
}

/**
 * The delay before the next retry: the exponential backoff, raised to the
 * server's `Retry-After` when it asked for longer, capped so one attempt never
 * sleeps past the gateway request budget.
 */
function retryDelayMs(attempt: number, retryAfterMs: number | undefined): number {
  const honored = Math.min(retryAfterMs ?? 0, OPENAI_CHATGPT_REFRESH_MAX_BACKOFF_MS);
  return Math.max(backoffDelayMs(attempt), honored);
}

/**
 * Logs only the OAuth error code and the owner. The message names no credential
 * and prints no value: a log line is written once and read forever.
 */
function logRefreshFailure(owner: OpenAiChatGptOwner, errorCode: string): void {
  console.error(
    '[openai-chatgpt] refresh failed: %s (%s)',
    errorCode,
    openAiChatGptOwnerKey(owner)
  );
}

function isRetryableRefreshFailure(response: Response, errorCode: string | undefined): boolean {
  if (errorCode === RETRYABLE_REFRESH_ERROR_CODE) return true;
  return response.status === 409 || response.status === 429 || response.status >= 500;
}

/** The connection read on the primary, with the credential key id read beside it. */
type RefreshCandidate = {
  connection: OpenAiChatGptConnection;
  credentialKeyId: string;
  createdBy: string;
};

type PrimaryConnectionRead =
  | { kind: 'candidate'; candidate: RefreshCandidate }
  | { kind: 'access_token'; outcome: InternalAccessTokenOutcome }
  | { kind: 'no_connection' }
  | { kind: 'kms_unavailable' };

/**
 * Reads the current connection row on the primary outside any transaction.
 * Returns a usable token without refreshing, a candidate that needs a refresh,
 * or why no refresh can proceed.
 */
async function readPrimaryConnection(
  owner: OpenAiChatGptOwner,
  generation: number
): Promise<PrimaryConnectionRead> {
  const row = await readOpenAiChatGptConnectionRow(db, owner);
  if (!row || !row.is_enabled) return { kind: 'no_connection' };

  const read = await readOpenAiChatGptConnection(row);
  if (read.kind === 'unreadable') {
    logRefreshFailure(owner, KMS_UNAVAILABLE_ERROR_CODE);
    return { kind: 'kms_unavailable' };
  }
  const { connection } = read;
  if (!connection || !row.encrypted_connection_envelope) return { kind: 'no_connection' };
  // A sibling recorded a terminal failure after routing read the row. Like a row that vanished,
  // it lets a later candidate be tried; the next request reports the reconnect from its first read.
  if (connection.status === 'error') return { kind: 'no_connection' };

  const credentialKeyId = row.encrypted_connection_envelope.key_id;
  if (isUsableWithoutRefresh(connection, nowSeconds())) {
    return {
      kind: 'access_token',
      outcome: {
        kind: 'access_token',
        accessToken: connection.access_token,
        credentialKeyId,
        usableUntilSeconds: usableUntilSeconds(connection),
        createdBy: row.created_by,
        cacheGeneration: generation,
      },
    };
  }

  return {
    kind: 'candidate',
    candidate: { connection, credentialKeyId, createdBy: row.created_by },
  };
}

type RotatedCommitResult =
  | { kind: 'committed'; cacheGeneration: number; isEnabled: boolean }
  | { kind: 'stale' };

/**
 * Persists a rotated token pair in a short transaction. The row lock makes the
 * credential key id check and the write atomic: a reconnect, sibling rotation,
 * or delete since the read before the request makes the commit stale instead of
 * overwriting the newer row. A terminal failure of the same source credential
 * that committed first is superseded, because this successful response proves
 * the token rotated rather than died. A row disabled while the request was in
 * flight still stores the rotated credential, preserving its disabled flag.
 */
async function commitRotatedConnection(
  owner: OpenAiChatGptOwner,
  connection: OpenAiChatGptConnection,
  sourceCredentialKeyId: string,
  sealingKey: OpenAiChatGptSealingKey
): Promise<RotatedCommitResult> {
  return await db.transaction(async (tx): Promise<RotatedCommitResult> => {
    const row = await readOpenAiChatGptConnectionRow(tx, owner, { forUpdate: true });
    if (!row) return { kind: 'stale' };
    const envelope = row.encrypted_connection_envelope;
    const holdsSourceCredential = envelope?.key_id === sourceCredentialKeyId;
    const supersedesTerminalFailure =
      envelope?.terminal_failure_for_key_id === sourceCredentialKeyId;
    if (!holdsSourceCredential && !supersedesTerminalFailure) {
      return { kind: 'stale' };
    }
    await writeOpenAiChatGptConnection(tx, owner, connection, sealingKey, {
      isEnabled: row.is_enabled,
    });
    return {
      kind: 'committed',
      isEnabled: row.is_enabled,
      // The connection write above invalidated the owner's cache; guard the
      // cache write with the generation that invalidation produced.
      cacheGeneration: openAiChatGptAccessTokenCacheGeneration(),
    };
  });
}

type TerminalFailureCommitResult = { kind: 'committed'; isEnabled: boolean } | { kind: 'stale' };

/**
 * Records a terminal failure in a short transaction only while the locked row
 * still holds the rejected credential key id. A reconnect that saved a new row
 * while the request was in flight is never erased by the stale failure. The
 * envelope records the credential it rejected so a sibling rotation of that
 * same credential can supersede it. A row disabled while the request was in
 * flight still clears the dead credential, leaving its disabled flag alone.
 */
async function commitTerminalFailure(
  owner: OpenAiChatGptOwner,
  connection: OpenAiChatGptConnection,
  sourceCredentialKeyId: string,
  sealingKey: OpenAiChatGptSealingKey
): Promise<TerminalFailureCommitResult> {
  return await db.transaction(async (tx): Promise<TerminalFailureCommitResult> => {
    const row = await readOpenAiChatGptConnectionRow(tx, owner, { forUpdate: true });
    if (!row || row.encrypted_connection_envelope?.key_id !== sourceCredentialKeyId) {
      return { kind: 'stale' };
    }
    await markOpenAiChatGptConnectionErrored(
      tx,
      owner,
      connection,
      OPENAI_CHATGPT_RECONNECT_MESSAGE,
      sealingKey,
      { terminalFailureForKeyId: sourceCredentialKeyId }
    );
    return { kind: 'committed', isEnabled: row.is_enabled };
  });
}

/**
 * Resolves the current row after a commit found it changed concurrently. A
 * newly stored usable token is adopted; a missing, disabled, errored, or
 * unreadable row returns its matching outcome; an expired replacement retries.
 */
async function resolveAfterConcurrentChange(owner: OpenAiChatGptOwner): Promise<RefreshAttempt> {
  const generation = openAiChatGptAccessTokenCacheGeneration();
  const state = await readPrimaryConnection(owner, generation);
  if (state.kind === 'candidate') return { kind: 'retry' };
  return state.kind === 'access_token' ? state.outcome : state;
}

/**
 * The data key every write of one refresh shares, created at most once. OpenAI rotates
 * the refresh token on use, so the key must exist before the token request is sent: a
 * rotated pair that cannot be stored would leave only the spent refresh token behind.
 * Resolves null, after logging, when the KMS service cannot create it.
 */
type SealingKeySource = () => Promise<OpenAiChatGptSealingKey | null>;

function memoizedSealingKey(owner: OpenAiChatGptOwner): SealingKeySource {
  let created: OpenAiChatGptSealingKey | null = null;
  return async () => {
    if (created) return created;
    // A failed attempt is not reused, so the next attempt asks the KMS service again.
    created = await createOpenAiChatGptConnectionSealingKey(
      owner,
      OPENAI_CHATGPT_REFRESH_KMS_ACTOR
    ).catch(() => null);
    if (!created) logRefreshFailure(owner, KMS_UNAVAILABLE_ERROR_CODE);
    return created;
  };
}

/**
 * Runs one refresh attempt without holding a transaction: re-reads the primary
 * row, obtains the memoized KMS sealing key, performs the OAuth exchange, and
 * only then commits a rotated pair or terminal failure in a short locked
 * transaction when the credential is still the one read before the request. A
 * retryable failure returns `retry` so the caller backs off and tries again;
 * neither a retry, a backoff sleep, nor a stalled token endpoint holds a lock.
 */
async function attemptRefresh(
  owner: OpenAiChatGptOwner,
  sealingKeySource: SealingKeySource,
  clientSecret: string,
  generation: number
): Promise<RefreshAttempt> {
  const state = await readPrimaryConnection(owner, generation);
  if (state.kind !== 'candidate') {
    return state.kind === 'access_token' ? state.outcome : state;
  }
  const { connection, credentialKeyId, createdBy } = state.candidate;

  // Created before the request is sent, outside any transaction: a rotated
  // pair that cannot be stored would leave only the spent refresh token behind.
  const sealingKey = await sealingKeySource();
  if (!sealingKey) return { kind: 'kms_unavailable' };

  const refreshToken = connection.refresh_token;
  if (!refreshToken) {
    // Without a refresh token there is nothing to rotate; the connection can
    // only be recovered by signing in again.
    const committed = await commitTerminalFailure(owner, connection, credentialKeyId, sealingKey);
    if (committed.kind === 'committed') {
      return committed.isEnabled ? { kind: 'terminal' } : { kind: 'no_connection' };
    }
    return await resolveAfterConcurrentChange(owner);
  }

  const signal = AbortSignal.timeout(OPENAI_CHATGPT_REFRESH_REQUEST_TIMEOUT_MS);
  let response: Response;
  let body: unknown;
  try {
    response = await postRefreshRequest(refreshToken, clientSecret, signal);
    body = await readResponseBody(response);
  } catch (error) {
    // The budget running out is transient, exactly like a 429 or a 5xx: report a
    // retry so the caller's backoff decides whether another attempt is worth it.
    // Any other thrown error keeps its existing one-shot failure path.
    if (!signal.aborted) throw error;
    logRefreshFailure(owner, REFRESH_REQUEST_TIMEOUT_ERROR_CODE);
    return { kind: 'retry' };
  }

  if (response.ok) {
    const accessToken = readStringField(body, 'access_token');
    const expiresIn = readExpiresIn(body);
    if (accessToken && expiresIn) {
      const updated = healthyOpenAiChatGptConnection({
        ...connection,
        access_token: accessToken,
        refresh_token: readStringField(body, 'refresh_token') ?? refreshToken,
        expires_at: nowSeconds() + expiresIn,
        // Always overwrite: a response that omits the field lifts the previous
        // token's restriction instead of carrying it onto the rotated token.
        earliest_refresh_at: readEarliestRefreshAt(body),
        scope: readStringField(body, 'scope') ?? connection.scope,
        token_type: readStringField(body, 'token_type') ?? connection.token_type,
      });

      const committed = await commitRotatedConnection(owner, updated, credentialKeyId, sealingKey);
      if (committed.kind === 'committed') {
        if (!committed.isEnabled) return { kind: 'no_connection' };
        return {
          kind: 'access_token',
          accessToken,
          credentialKeyId: sealingKey.keyId,
          usableUntilSeconds: usableUntilSeconds(updated),
          createdBy,
          cacheGeneration: committed.cacheGeneration,
        };
      }
      return await resolveAfterConcurrentChange(owner);
    }
  }

  // The budget can also run out while the body is still arriving; the read then
  // yields nothing, which must be a stall rather than an OAuth answer to act on.
  if (signal.aborted) {
    logRefreshFailure(owner, REFRESH_REQUEST_TIMEOUT_ERROR_CODE);
    return { kind: 'retry' };
  }

  const errorCode = readOAuthErrorCode(body) ?? `http_${response.status}`;
  logRefreshFailure(owner, errorCode);

  if (TERMINAL_REFRESH_ERROR_CODES[errorCode] === true) {
    const committed = await commitTerminalFailure(owner, connection, credentialKeyId, sealingKey);
    if (committed.kind === 'committed') {
      return committed.isEnabled ? { kind: 'terminal' } : { kind: 'no_connection' };
    }
    return await resolveAfterConcurrentChange(owner);
  }

  if (!isRetryableRefreshFailure(response, errorCode)) {
    return { kind: 'failed' };
  }

  const retryAfterMs = readRetryAfterMs(response);
  return retryAfterMs === undefined ? { kind: 'retry' } : { kind: 'retry', retryAfterMs };
}

async function resolveOpenAiChatGptAccessTokenUncached(
  owner: OpenAiChatGptOwner,
  prefetched?: OpenAiChatGptStoredConnection,
  prefetchedGeneration?: number
): Promise<OpenAiChatGptAccessTokenOutcome> {
  try {
    const generation = openAiChatGptAccessTokenCacheGeneration();
    // Read per call, before the fast path, so an unconfigured client fails here exactly as
    // before; a failed read is caught below and fails the same way.
    const clientSecret = await readServerSecret('OPENAI_CLIENT_SECRET');
    if (!OPENAI_CLIENT_ID || !clientSecret) {
      console.error(
        '[openai-chatgpt] refresh failed: missing client configuration (%s)',
        openAiChatGptOwnerKey(owner)
      );
      return { kind: 'failed' };
    }

    const ownerKey = openAiChatGptOwnerKey(owner);
    const cached = readOpenAiChatGptAccessTokenCache(ownerKey);
    if (cached) {
      return {
        kind: 'access_token',
        accessToken: cached.accessToken,
        credentialKeyId: cached.credentialKeyId,
      };
    }

    // Fast path: no lock, no network call while the stored token can still
    // serve a request. A disabled row is skipped so it can never serve one.
    // The replica is enough here: a lagging row still holds an unexpired token,
    // and the refresh below re-reads the row on the primary before refreshing.
    // Routing already read and decrypted this row, so reuse it when it carries
    // the data-key id instead of issuing the same query and KMS decrypt again.
    // A connection mutated after routing's prefetch must not be served from the
    // stale payload, nor cached under the generation that mutation produced.
    const freshPrefetched =
      prefetched && (prefetchedGeneration === undefined || prefetchedGeneration === generation)
        ? prefetched
        : undefined;
    let current: OpenAiChatGptConnection | null;
    let currentKeyId: string | undefined;
    let currentCreatedBy: string | undefined;
    if (freshPrefetched?.isEnabled === true && freshPrefetched.credentialKeyId !== undefined) {
      current = freshPrefetched.connection;
      currentKeyId = freshPrefetched.credentialKeyId;
      currentCreatedBy = freshPrefetched.createdBy;
    } else {
      // A stale prefetch means a mutation happened after routing's read, and the replica may still
      // show the pre-mutation row; read the primary so a stale token is neither served nor cached.
      const rowDb = prefetched !== undefined && freshPrefetched === undefined ? db : readDb;
      const row = await readOpenAiChatGptConnectionRow(rowDb, owner);
      const read =
        row?.is_enabled === true
          ? await readOpenAiChatGptConnection(row)
          : ({ kind: 'opened', connection: null } as const);
      if (read.kind === 'unreadable') {
        logRefreshFailure(owner, KMS_UNAVAILABLE_ERROR_CODE);
        return { kind: 'kms_unavailable' };
      }
      current = read.connection;
      currentKeyId = row?.encrypted_connection_envelope?.key_id;
      currentCreatedBy = row?.created_by;
    }
    // A terminal failure clears the tokens and leaves the row enabled: nothing can refresh it, and
    // rewriting it would only spend another KMS round trip. See `readPrimaryConnection`.
    if (current?.status === 'error') return { kind: 'no_connection' };
    if (current && currentKeyId && isUsableWithoutRefresh(current, nowSeconds())) {
      writeOpenAiChatGptAccessTokenCache(
        ownerKey,
        {
          accessToken: current.access_token,
          credentialKeyId: currentKeyId,
          createdBy: currentCreatedBy,
          usableUntilSeconds: usableUntilSeconds(current),
        },
        generation
      );
      return {
        kind: 'access_token',
        accessToken: current.access_token,
        credentialKeyId: currentKeyId,
      };
    }

    // A live row needs a refresh, so its data key is created now, before anything is
    // sent to OpenAI and outside any transaction, keeping the KMS round trip out of the
    // time a lock is held.
    const sealingKeySource = memoizedSealingKey(owner);
    if (current && !(await sealingKeySource())) return { kind: 'kms_unavailable' };

    for (let attempt = 1; attempt <= OPENAI_CHATGPT_REFRESH_MAX_ATTEMPTS; attempt++) {
      const decision = await attemptRefresh(owner, sealingKeySource, clientSecret, generation);

      if (decision.kind === 'access_token') {
        writeOpenAiChatGptAccessTokenCache(
          ownerKey,
          {
            accessToken: decision.accessToken,
            credentialKeyId: decision.credentialKeyId,
            createdBy: decision.createdBy,
            usableUntilSeconds: decision.usableUntilSeconds,
          },
          decision.cacheGeneration
        );
        return toPublicAccessTokenOutcome(decision);
      }
      // A terminal decision has already committed the cleared credential inside its
      // short transaction; retryable failures opened no transaction at all.
      if (decision.kind !== 'retry') return decision;

      if (attempt < OPENAI_CHATGPT_REFRESH_MAX_ATTEMPTS) {
        await sleep(retryDelayMs(attempt, decision.retryAfterMs));
      }
    }

    return { kind: 'failed' };
  } catch (error) {
    // A thrown error must never carry a credential: log only its type and the owner.
    console.error(
      '[openai-chatgpt] refresh errored: %s (%s)',
      error instanceof Error ? error.name : 'UnknownError',
      openAiChatGptOwnerKey(owner)
    );
    return { kind: 'failed' };
  }
}

/**
 * Resolves the delegated credential for the owner's ChatGPT connection.
 * Concurrent calls within one process share one refresh. `terminal` means the
 * stored credential can never work again: the connection has been cleared and
 * marked errored, and the caller must not fall back to another billing path.
 */
export function resolveOpenAiChatGptAccessToken(
  owner: OpenAiChatGptOwner,
  prefetched?: OpenAiChatGptStoredConnection,
  prefetchedGeneration?: number
): Promise<OpenAiChatGptAccessTokenOutcome> {
  const key = openAiChatGptOwnerKey(owner);
  const existing = inFlightRefreshes.get(key);
  if (existing) return existing;

  const pending = resolveOpenAiChatGptAccessTokenUncached(
    owner,
    prefetched,
    prefetchedGeneration
  ).finally(() => {
    inFlightRefreshes.delete(key);
  });
  inFlightRefreshes.set(key, pending);
  return pending;
}
