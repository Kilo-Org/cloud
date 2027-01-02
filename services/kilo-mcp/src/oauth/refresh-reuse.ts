import { z } from 'zod';
/**
 * The history has to outlive the grant it describes. The provider accepts the
 * current and the immediately previous refresh token, and the guard forwards
 * both; a hash older than that is a replay the guard revokes. A replay that
 * arrives late in a dormant session must still be recognised, so the window is
 * tied to the session bound (one month), not a shorter fixed one.
 */
import { REFRESH_HISTORY_TTL_MS } from './session-lifetime';
import { REFRESH_TOKEN_REUSE_DETAIL } from '../analytics';
import type { McpAnalytics } from '../analytics';
import type { RefreshTokenRole } from '../db/sqlite-schema';
import { exceedsDeclaredContentLength, readBoundedReaderBytes } from '../bounded-body';

export const TOKEN_ENDPOINT_PATH = '/token';

/** Size limit for a form-encoded token request body. */
export const TOKEN_REQUEST_MAX_BYTES = 16 * 1024;

export type RefreshTokenParts = { userId: string; grantId: string };
export type IssuedRefreshToken = RefreshTokenParts & { role: RefreshTokenRole };

/** Result of authenticating a presented refresh token's issuance tag. */
export type VerifiedRefreshToken =
  | {
      authenticated: true;
      token: string;
      parts: RefreshTokenParts;
      /** True when the tag was altered but the wrapped token still authenticates. */
      tampered?: true;
    }
  | { authenticated: false; token: string; parts: null };

/** Request-scoped facts the guard hands to the provider handler it forwards to. */
export type TokenRequestContext = {
  /** The account a stored hash of the presented token belongs to. */
  tokenUserId: string | null;
  /** The account named in the presented token's prefix when no stored hash matched. */
  unverifiedTokenUserId: string | null;
};

/** Strongly consistent DO SQLite state, not eventually consistent Workers KV. */
export type RefreshReuseStore = {
  getRefreshToken(hash: string, nowIso: string): Promise<IssuedRefreshToken | null>;
  /**
   * Records a newly issued hash. `presentedHash` is the hash the client sent in
   * a `refresh_token` exchange (null for an authorization-code exchange): the
   * provider accepts that token once more after rotating, so it becomes the
   * grant's previous token.
   */
  rememberRefreshToken(
    hash: string,
    parts: RefreshTokenParts,
    expiresAt: string,
    presentedHash: string | null,
    presentedLegacy?: boolean
  ): Promise<void>;
  /**
   * Drop every hash recorded for a grant. The revoke path owns this cleanup, so
   * a revoked grant does not hold DO rows until the history TTL expires.
   */
  forgetRefreshTokens(parts: RefreshTokenParts): Promise<void>;
  /**
   * True when the grant still has an unexpired history row. Used to tell a
   * genuinely issued token whose hash was pruned from a stale token for a
   * revoked or purged grant.
   */
  hasActiveRefreshTokens?(parts: RefreshTokenParts, nowIso: string): Promise<boolean>;
  /** Tags a raw provider refresh token with its issuance authenticator. */
  signRefreshToken?(rawToken: string): Promise<string>;
  /** Authenticates and unwraps a token returned by `signRefreshToken`. */
  verifyRefreshToken?(presentedToken: string): Promise<VerifiedRefreshToken>;
};

export type RefreshReuseDeps = {
  store: RefreshReuseStore;
  revokeGrant(grantId: string, userId: string): Promise<void>;
  /**
   * Sign-in telemetry, created lazily because only a reuse rejection emits.
   * The rejection answers from the Durable Object before the provider runs, so
   * it never reaches the provider's `onError` hook; without this the one path
   * that destroys a session is the only one invisible in production logs.
   */
  analytics?: () => McpAnalytics;
};

const issuedResponseSchema = z.object({ refresh_token: z.string().min(1) });

type ParsedIssuedRefreshToken = {
  body: Record<string, unknown>;
  token: string;
  parts: RefreshTokenParts;
};

async function parseIssuedRefreshToken(
  response: Response
): Promise<ParsedIssuedRefreshToken | null> {
  if (!response.ok) return null;
  let body: unknown;
  try {
    body = await response.clone().json();
  } catch {
    return null;
  }
  const parsed = issuedResponseSchema.safeParse(body);
  if (!parsed.success) return null;
  const token = parsed.data.refresh_token;
  const parts = parseRefreshToken(token);
  if (parts === null) return null;
  return { body: body as Record<string, unknown>, token, parts };
}

async function recordIssuedRefreshToken(
  parsed: ParsedIssuedRefreshToken,
  deps: Pick<RefreshReuseDeps, 'store'>,
  presentedToken: string | null,
  presentedLegacy: boolean
): Promise<void> {
  await deps.store.rememberRefreshToken(
    await hashRefreshToken(parsed.token),
    parsed.parts,
    new Date(Date.now() + REFRESH_HISTORY_TTL_MS).toISOString(),
    presentedToken === null ? null : await hashRefreshToken(presentedToken),
    presentedLegacy
  );
}

async function signIssuedRefreshTokenResponse(
  response: Response,
  parsed: ParsedIssuedRefreshToken,
  deps: Pick<RefreshReuseDeps, 'store'>
): Promise<Response> {
  if (!deps.store.signRefreshToken) return response;
  const signed = await deps.store.signRefreshToken(parsed.token);
  const headers = new Headers(response.headers);
  headers.delete('content-length');
  headers.delete('content-encoding');
  return new Response(JSON.stringify({ ...parsed.body, refresh_token: signed }), {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

type TokenBody =
  | { kind: 'too_large' }
  | { kind: 'form'; params: URLSearchParams; body: Uint8Array }
  | { kind: 'other'; body: Uint8Array };

const isFormEncoded = (request: Request): boolean =>
  (request.headers.get('Content-Type') ?? '').split(';')[0]?.trim().toLowerCase() ===
  'application/x-www-form-urlencoded';

/** A repeated parameter other than `resource` is left to the library's rejection. */
function hasDuplicateNonResourceParam(params: URLSearchParams): boolean {
  const seen = new Set<string>();
  for (const key of params.keys()) {
    if (key === 'resource') continue;
    if (seen.has(key)) return true;
    seen.add(key);
  }
  return false;
}

async function verifyPresentedToken(
  token: string,
  deps: Pick<RefreshReuseDeps, 'store'>
): Promise<VerifiedRefreshToken> {
  if (!deps.store.verifyRefreshToken) return { authenticated: false, token, parts: null };
  return deps.store.verifyRefreshToken(token);
}

/**
 * Reads a token request body under `TOKEN_REQUEST_MAX_BYTES`. The bytes come from
 * the request itself; `forwardable` rebuilds the request from them.
 */
export async function readTokenBody(request: Request): Promise<TokenBody> {
  if (exceedsDeclaredContentLength(request.headers, TOKEN_REQUEST_MAX_BYTES)) {
    await request.body?.cancel().catch(() => {});
    return { kind: 'too_large' };
  }
  const reader = request.body?.getReader() as ReadableStreamDefaultReader<Uint8Array> | undefined;
  let body = new Uint8Array(0);
  if (reader) {
    const read = await readBoundedReaderBytes(reader, TOKEN_REQUEST_MAX_BYTES);
    if (!read.ok) {
      if (read.reason === 'too_large') return { kind: 'too_large' };
      throw read.error;
    }
    body = read.bytes;
  }
  return isFormEncoded(request)
    ? { kind: 'form', params: new URLSearchParams(new TextDecoder().decode(body)), body }
    : { kind: 'other', body };
}

/** The request to hand on after `readTokenBody` took its body. */
export function forwardable(request: Request, body: Uint8Array): Request {
  return new Request(request, { body });
}

/** Used only on tokens issued by the library, never as proof of ownership. */
export function parseRefreshToken(token: string): RefreshTokenParts | null {
  const first = token.indexOf(':');
  if (first <= 0) return null;
  const second = token.indexOf(':', first + 1);
  if (second <= first + 1 || second === token.length - 1) return null;
  if (token.indexOf(':', second + 1) !== -1) return null;
  return { userId: token.slice(0, first), grantId: token.slice(first + 1, second) };
}

/**
 * Characters an account id may carry. The prefix is caller-controlled input, so
 * a value outside this set is dropped rather than reported.
 */
const unverifiedTokenUserIdSchema = z.string().regex(/^[A-Za-z0-9_./-]{1,128}$/);

/**
 * The account id in a presented token's prefix, for a request no stored hash
 * matched. The prefix proves nothing, so this is reported as unverified
 * attribution and a malformed value yields null.
 */
export function parseUnverifiedTokenUserId(token: string): string | null {
  const parsed = unverifiedTokenUserIdSchema.safeParse(parseRefreshToken(token)?.userId);
  return parsed.success ? parsed.data : null;
}

/**
 * The stored row for a presented hash, read once per request: the reuse
 * decision and the attribution both need it.
 */
export async function lookupRefreshToken(
  refreshToken: string,
  deps: Pick<RefreshReuseDeps, 'store'>
): Promise<IssuedRefreshToken | null> {
  return deps.store.getRefreshToken(await hashRefreshToken(refreshToken), new Date().toISOString());
}

export function isTokenRequest(request: Request): boolean {
  return request.method === 'POST' && new URL(request.url).pathname === TOKEN_ENDPOINT_PATH;
}

/** The token itself is never persisted by the reuse guard. */
export async function hashRefreshToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return Array.from(new Uint8Array(digest))
    .map(byte => byte.toString(16).padStart(2, '0'))
    .join('');
}

function tokenErrorHeaders(request: Request): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    Pragma: 'no-cache',
  };
  const origin = request.headers.get('Origin');
  if (origin) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers['Access-Control-Allow-Methods'] = '*';
    headers['Access-Control-Allow-Headers'] = 'Authorization, *';
    headers['Access-Control-Max-Age'] = '86400';
  }
  return headers;
}

function reuseDetectedResponse(request: Request): Response {
  return new Response(
    JSON.stringify({
      error: 'invalid_grant',
      error_description: 'Refresh token reuse detected; the grant has been revoked.',
    }),
    { status: 400, headers: tokenErrorHeaders(request) }
  );
}

export function bodyTooLargeResponse(request: Request): Response {
  return new Response(
    JSON.stringify({
      error: 'invalid_request',
      error_description: `Request body must be at most ${TOKEN_REQUEST_MAX_BYTES} bytes.`,
    }),
    { status: 413, headers: tokenErrorHeaders(request) }
  );
}

/**
 * Decides from the form the client sent, using the row `lookupRefreshToken`
 * already read for this request. A repeated parameter other than `resource` is
 * left to the library, which owns the duplicate-parameter rejection.
 *
 * The library accepts the current and the immediately previous refresh token:
 * two clients can race a rotation, and a rotation response can be lost, so the
 * previous token is legitimate. Only a known token older than that is the
 * replay the library itself refuses; that is the one case revoked here.
 */
export async function detectRefreshTokenReuse(
  request: Request,
  params: URLSearchParams,
  deps: RefreshReuseDeps,
  issued: IssuedRefreshToken | null
): Promise<Response | null> {
  if (hasDuplicateNonResourceParam(params)) {
    return null;
  }
  if (params.get('grant_type') !== 'refresh_token') return null;
  if (!params.get('refresh_token')) return null;
  // A mismatch with the latest token is NOT proof of replay. Only a full hash
  // of a previously issued token authenticates the stored grant identity, and
  // the provider still accepts the one it rotated away from last.
  if (!issued || issued.role !== 'superseded') return null;
  await deps.revokeGrant(issued.grantId, issued.userId);
  // The grant is revoked now, so no hash of it can authenticate another replay:
  // forget the history rather than leaving it for the history TTL.
  await deps.store.forgetRefreshTokens({ userId: issued.userId, grantId: issued.grantId });
  // The provider never sees this request, so this event is the only record that
  // a live session was destroyed and why. It carries the account the grant
  // belonged to, never the grant id or either token.
  deps.analytics?.().oauthSignIn({
    phase: 'failed',
    identity: { kiloUserId: issued.userId, organizationId: null },
    reason: 'invalid_grant',
    detail: REFRESH_TOKEN_REUSE_DETAIL,
  });
  return reuseDetectedResponse(request);
}

/**
 * Records the rotation the library just performed. `presentedToken` is the
 * refresh token the client sent (null for an authorization-code exchange): the
 * provider keeps it acceptable as the previous token, so the history must too.
 */
export async function rememberIssuedRefreshToken(
  response: Response,
  deps: Pick<RefreshReuseDeps, 'store'>,
  presentedToken: string | null = null,
  presentedLegacy = false
): Promise<void> {
  const parsed = await parseIssuedRefreshToken(response);
  if (parsed === null) return;
  await recordIssuedRefreshToken(parsed, deps, presentedToken, presentedLegacy);
}

/**
 * Wraps a newly issued refresh token for the client. The history above keeps
 * the raw provider token's hash, while the wrapper carries its own
 * authenticator so an older token stays identifiable after its row is pruned.
 * The provider only ever receives the unwrapped raw token.
 */
export async function wrapIssuedRefreshToken(
  response: Response,
  deps: Pick<RefreshReuseDeps, 'store'>
): Promise<Response> {
  if (!deps.store.signRefreshToken || !response.ok) return response;
  const parsed = await parseIssuedRefreshToken(response);
  if (parsed === null) return response;
  return signIssuedRefreshTokenResponse(response, parsed, deps);
}

/**
 * Instantiate ONCE in the named OAuth Durable Object. Exchanges for the same
 * grant queue on each other, covering the entire check → library
 * rotation/revocation → durable history write, including external awaits; an
 * isolate-local queue in the Worker would not be sufficient. Distinct grants
 * and non-refresh token requests run concurrently, and the map entry is
 * removed once its tail settles so idle grants retain nothing.
 * Only token requests queue; MCP responses are never cloned or parsed here.
 *
 * `forward` receives the request-scoped attribution the provider hook needs for
 * a failed refresh; nothing about it is persisted. A stored hash of the
 * presented token is the only proof of its account.
 */
export function createRefreshReuseHandler(deps: RefreshReuseDeps) {
  const pendingByGrant = new Map<string, Promise<void>>();
  const noAttribution: TokenRequestContext = { tokenUserId: null, unverifiedTokenUserId: null };
  return async (
    request: Request,
    forward: (request: Request, context: TokenRequestContext) => Promise<Response>
  ): Promise<Response> => {
    if (!isTokenRequest(request)) return forward(request, noAttribution);
    const body = await readTokenBody(request);
    if (body.kind === 'too_large') return bodyTooLargeResponse(request);
    const forwarded = forwardable(request, body.body);
    // Ambiguous repeated parameters are the library's to reject; keep the bytes
    // untouched so neither the token rewrite nor the reuse guard reads them.
    const ambiguousForm = body.kind === 'form' && hasDuplicateNonResourceParam(body.params);
    const presentedToken =
      body.kind === 'form' && !ambiguousForm && body.params.get('grant_type') === 'refresh_token'
        ? (body.params.get('refresh_token') ?? null)
        : null;
    const parts = presentedToken === null ? null : parseRefreshToken(presentedToken);
    const grantKey = parts === null ? null : `${parts.userId}:${parts.grantId}`;
    const exchange = async (): Promise<Response> => {
      let effectiveToken = presentedToken;
      let authenticated: RefreshTokenParts | null = null;
      let tampered = false;
      let presentedLegacy = false;
      if (presentedToken !== null) {
        const verified = await verifyPresentedToken(presentedToken, deps);
        if (verified.authenticated) {
          effectiveToken = verified.token;
          authenticated = verified.parts;
          tampered = verified.tampered === true;
        } else {
          presentedLegacy = true;
        }
      }
      let issued = effectiveToken === null ? null : await lookupRefreshToken(effectiveToken, deps);
      if (issued === null && authenticated !== null && !ambiguousForm) {
        // The hash fell out of the bounded history, but the tag proves the token
        // was issued to a grant that still has live rows: this is a superseded
        // replay, not a forged public prefix or a token for a dead grant.
        if (await deps.store.hasActiveRefreshTokens?.(authenticated, new Date().toISOString())) {
          issued = { ...authenticated, role: 'superseded' };
        }
      }
      if (body.kind === 'form') {
        const rejected = await detectRefreshTokenReuse(request, body.params, deps, issued);
        if (rejected) return rejected;
      }
      const outgoing =
        body.kind === 'form' &&
        presentedToken !== null &&
        effectiveToken !== null &&
        effectiveToken !== presentedToken &&
        !tampered
          ? rewriteRefreshToken(forwarded, body.params, effectiveToken)
          : forwarded;
      const result = await forward(
        outgoing,
        tokenRequestContext(effectiveToken, issued, authenticated)
      );
      const parsed = await parseIssuedRefreshToken(result);
      if (parsed === null) return result;
      await recordIssuedRefreshToken(parsed, deps, effectiveToken, presentedLegacy);
      return signIssuedRefreshTokenResponse(result, parsed, deps);
    };
    const previous = grantKey === null ? undefined : pendingByGrant.get(grantKey);
    const response = previous === undefined ? exchange() : previous.then(exchange);
    if (grantKey !== null) {
      const key = grantKey;
      // A failed exchange must not poison queued or subsequent retries.
      const tail: Promise<void> = response.then(
        () => {
          if (pendingByGrant.get(key) === tail) pendingByGrant.delete(key);
        },
        () => {
          if (pendingByGrant.get(key) === tail) pendingByGrant.delete(key);
        }
      );
      pendingByGrant.set(key, tail);
    }
    return response;
  };
}

/** Restores the raw provider token in the form body before forwarding. */
function rewriteRefreshToken(request: Request, params: URLSearchParams, rawToken: string): Request {
  const rewritten = new URLSearchParams(params);
  rewritten.set('refresh_token', rawToken);
  const headers = new Headers(request.headers);
  headers.delete('Content-Length');
  return new Request(request.url, {
    method: request.method,
    headers,
    body: rewritten.toString(),
  });
}

/**
 * The attribution a forwarded request carries. A stored hash or a verified
 * wrapper decides the account; without either, the prefix is reported as
 * unverified, because it is caller-controlled. Both fields are never set
 * together.
 */
function tokenRequestContext(
  presentedToken: string | null,
  issued: IssuedRefreshToken | null,
  authenticated: RefreshTokenParts | null
): TokenRequestContext {
  if (issued) return { tokenUserId: issued.userId, unverifiedTokenUserId: null };
  if (authenticated) {
    return { tokenUserId: authenticated.userId, unverifiedTokenUserId: null };
  }
  return {
    tokenUserId: null,
    unverifiedTokenUserId:
      presentedToken === null ? null : parseUnverifiedTokenUserId(presentedToken),
  };
}
