import {
  clearOrgRevalidationCache,
  evictPreviewOrgRevalidationCache,
  revalidatePreviewCredential,
} from '../v1/auth.js';
import { V1Failure } from '../v1/errors.js';
import { TRPCError } from '@trpc/server';
import { PreviewTicketTargetSchema, UTS_PREVIEW_SESSION_PREFIX } from '@kilocode/uts-contracts';
import {
  mintPreviewSessionToken,
  previewSessionExpirySeconds,
  validatePreviewEntryTicket,
  validatePreviewSessionToken,
  type PreviewClaims,
  type PreviewEntryClaims,
} from '../auth.js';
import { readCloudAgentNextSecret, readOptionalCloudAgentNextSecret } from '../secrets.js';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  withPreviewTransport,
  type PreviewProviderCoordinates,
  type ResolvedPreviewTarget,
} from '../control-plane/sandbox/preview-target.js';
import { requireCurrentSessionAccess, projectSessionAccessHttpError } from '../session-access.js';
import { consumeStreamTicketNonce } from '../persistence/StreamTicketNonceDO.js';
import { getSandboxSessionStub } from '../sandbox-session/session-stub.js';
import {
  PREVIEW_MARKER_ALLOCATION_HEADER,
  PREVIEW_MARKER_EXPIRES_HEADER,
  PREVIEW_MARKER_PORT_HEADER,
  filterPreviewRequestHeaders,
  previewCookieName,
  rewritePreviewLocation,
  sanitizePreviewResponseHeaders,
  type PreviewHeader,
} from '../shared/preview-headers.js';
import { logger } from '../logger.js';
import type { Env } from '../types.js';
import type { UtsSocketRecord, UtsSocketRevocationOutcome } from '../uts-socket-revocation.js';
import { setPreviewParentMarkers } from './socket-auth.js';
import { previewSocketGate, relaySockets } from './websocket-bridge.js';
import {
  isPreviewEnabled,
  matchPreviewHost,
  previewTargetId,
  previewLabel,
  type PreviewHostMatch,
} from './host.js';
import {
  PREVIEW_NOT_READY_TEXT,
  PREVIEW_NOT_RUNNING_TEXT,
  PREVIEW_SESSION_MISSING_TEXT,
  PREVIEW_UNAVAILABLE_TEXT,
} from './container-port-fetch.js';
import { isPreviewReservedPath, previewReturnPath } from './return-path.js';
import { previewUpstreamHost, previewUpstreamUrl } from './upstream.js';
import { fetchPreviewUpstream } from './upstreams.js';
import { resolveWorkspacePreviewTarget } from './workspace-target.js';
import {
  invalidateUtsPreviewSessionCache,
  issueUtsPreviewSession,
  inspectUtsPreviewEntry,
  verifyUtsPreviewSession,
} from './uts-session.js';

export const PREVIEW_ENTER_PATH = '/.kilo-preview/enter';
const UTS_ENTRY_MARKER = 'uts';
const OPAQUE_ENTRY_TICKET = /^[A-Za-z0-9_-]{43}$/;

function utsPreviewTransportAllowed(url: URL, environment: string | undefined): boolean {
  if (url.protocol === 'https:') return true;
  const { hostname } = url;
  return (
    environment === 'development' &&
    url.protocol === 'http:' &&
    (hostname === 'localhost' ||
      hostname.endsWith('.localhost') ||
      hostname === '127.0.0.1' ||
      hostname === '[::1]')
  );
}
/** Worker-host path the web app links to; it redirects to the preview host. */
export const PREVIEW_OPEN_PATH = '/preview/open';

export const PREVIEW_TICKET_USED_TEXT =
  'Preview ticket was already used. Open the preview again from the chat.';

// Bound the per-request header work before the access query and the DO calls.
export const PREVIEW_HEADER_MAX_COUNT = 40;
export const PREVIEW_HEADER_NAME_MAX_LENGTH = 128;
export const PREVIEW_HEADER_VALUE_MAX_LENGTH = 8_192;

export const PREVIEW_PROXY_LOOKUP_TTL_MS = 2_000;
export const PREVIEW_PROXY_LOOKUP_MAX_ENTRIES = 256;

export type PreviewSessionStub = {
  resolvePreviewTarget(): Promise<ResolvedPreviewTarget>;
};

export type PreviewAccessInput = {
  env: Env;
  userId: string;
  expectedOrganizationId: string | null;
};

export type PreviewWorkspaceAccessInput = PreviewAccessInput & {
  worktreeId: string;
};

export type PreviewRouteDeps = {
  validateAccess: (
    input: PreviewAccessInput & {
      cloudAgentSessionId: string;
    }
  ) => Promise<void>;
  getSessionStub: (env: Env, userId: string, sessionId: string) => PreviewSessionStub;
  resolveWorkspaceTarget: (input: PreviewWorkspaceAccessInput) => Promise<ResolvedPreviewTarget>;
  /** True only for the first use of an entry ticket's nonce. */
  consumeTicketNonce: (env: Env, nonce: string, expiresAtMs: number) => Promise<boolean>;
  fetchUpstream: (
    env: Env,
    coordinates: PreviewProviderCoordinates,
    request: Request
  ) => Promise<Response>;
};

const defaultPreviewRouteDeps: PreviewRouteDeps = {
  validateAccess: async ({ env, userId, cloudAgentSessionId, expectedOrganizationId }) => {
    await requireCurrentSessionAccess({
      env,
      kiloUserId: userId,
      cloudAgentSessionId,
      expectedOrganizationId,
    });
  },
  getSessionStub: (env, userId, sessionId) => getSandboxSessionStub(env, userId, sessionId),
  resolveWorkspaceTarget: ({ env, userId, worktreeId, expectedOrganizationId }) =>
    resolveWorkspacePreviewTarget({
      env,
      kiloUserId: userId,
      worktreeId,
      expectedOrganizationId,
    }),
  consumeTicketNonce: consumeStreamTicketNonce,
  fetchUpstream: fetchPreviewUpstream,
};

type ProxyLookupOutcome =
  | { status: 'ok'; target: ResolvedPreviewTarget }
  | { status: 'access_error'; error: unknown }
  | { status: 'target_error'; error: unknown };

type ProxyLookupResult = ProxyLookupOutcome & { fromCache: boolean };

type CredentialOutcome =
  | { status: 'ok' }
  | { status: 'denied' }
  | { status: 'forbidden' }
  | { status: 'unavailable' };

type CachedProxyLookup = {
  outcome: { status: 'ok'; target: ResolvedPreviewTarget };
  targetId: string;
  expiresAtMs: number;
  epoch: number;
  globalEpoch: number;
  targetGlobalEpoch: number;
};

type AccessInflightEntry = {
  promise: Promise<ProxyLookupOutcome>;
  targetId: string | null;
  invalidated: boolean;
  epoch: number;
  globalEpoch: number;
  targetGlobalEpoch: number;
};

type CredentialInflightEntry = {
  cached: boolean;
  promise: Promise<CredentialOutcome>;
};

type PreviewLookupState = {
  cache: Map<string, CachedProxyLookup>;
  accessInflight: Map<string, AccessInflightEntry>;
  credentialInflight: Map<string, CredentialInflightEntry>;
  epoch: number;
};

const previewLookupStates = new WeakMap<PreviewRouteDeps, PreviewLookupState>();
let previewLookupGlobalEpoch = 0;
const previewLookupTargetGlobalEpochs = new Map<string, number>();

function previewLookupTargetGlobalEpoch(targetId: string | null): number {
  return targetId === null ? 0 : (previewLookupTargetGlobalEpochs.get(targetId) ?? 0);
}

function bumpPreviewLookupTargetGlobalEpoch(targetId: string): void {
  if (
    !previewLookupTargetGlobalEpochs.has(targetId) &&
    previewLookupTargetGlobalEpochs.size >= PREVIEW_PROXY_LOOKUP_MAX_ENTRIES
  ) {
    // Resetting the epoch map bounds memory and still invalidates every cached
    // entry and in-flight write-back captured under the old global epoch.
    previewLookupGlobalEpoch += 1;
    previewLookupTargetGlobalEpochs.clear();
  }
  previewLookupTargetGlobalEpochs.set(targetId, previewLookupTargetGlobalEpoch(targetId) + 1);
}

function previewLookupState(deps: PreviewRouteDeps): PreviewLookupState {
  let state = previewLookupStates.get(deps);
  if (state === undefined) {
    state = {
      cache: new Map(),
      accessInflight: new Map(),
      credentialInflight: new Map(),
      epoch: 0,
    };
    previewLookupStates.set(deps, state);
  }
  return state;
}

/**
 * Drops cached proxy access+target lookups. An epoch bump also blocks any
 * already-in-flight lookup from writing stale data back into the cache.
 *
 * Global invalidations (no `targetId`) also flush the entire org revalidation
 * cache. Request-scoped invalidations go through `invalidatePreviewRequestLookup`
 * to evict only the affected principal/org/credential entry without flushing
 * unrelated org decisions.
 */
export function invalidatePreviewProxyLookup(targetId?: string, deps?: PreviewRouteDeps): void {
  invalidateUtsPreviewSessionCache(targetId);
  if (targetId === undefined) clearOrgRevalidationCache();
  if (deps === undefined) {
    if (targetId === undefined) {
      previewLookupGlobalEpoch += 1;
      previewLookupTargetGlobalEpochs.clear();
    } else {
      bumpPreviewLookupTargetGlobalEpoch(targetId);
    }
    return;
  }
  const state = previewLookupStates.get(deps);
  if (state === undefined) return;
  if (targetId === undefined) {
    state.epoch += 1;
    state.cache.clear();
    for (const entry of state.accessInflight.values()) entry.invalidated = true;
    state.accessInflight.clear();
    return;
  }
  for (const [key, entry] of state.cache) {
    if (entry.targetId === targetId) state.cache.delete(key);
  }
  for (const [key, entry] of state.accessInflight) {
    if (entry.targetId === targetId) {
      entry.invalidated = true;
      state.accessInflight.delete(key);
    }
  }
}

function invalidatePreviewRequestLookup(
  targetId: string | undefined,
  deps: PreviewRouteDeps,
  env: Env,
  claims: PreviewEntryClaims | PreviewClaims
): void {
  invalidatePreviewProxyLookup(targetId, deps);
  if (
    targetId !== undefined &&
    claims.credential !== undefined &&
    claims.organizationId !== undefined
  ) {
    evictPreviewOrgRevalidationCache(
      env,
      { userId: claims.userId, orgId: claims.organizationId },
      claims.credential
    );
  }
}

function proxyLookupKey(claims: PreviewEntryClaims | PreviewClaims, env: Env): string {
  return JSON.stringify({
    kind: claims.worktreeId !== undefined ? 'worktree' : 'session',
    targetId: previewTargetId(claims),
    userId: claims.userId,
    organizationId: claims.organizationId ?? null,
    hostSuffix: env.PREVIEW_HOST_SUFFIX,
    environment: env.ENVIRONMENT,
  });
}

function cachedLookupValid(
  state: PreviewLookupState,
  entry: CachedProxyLookup,
  now: number
): boolean {
  return (
    entry.expiresAtMs > now &&
    entry.epoch === state.epoch &&
    entry.globalEpoch === previewLookupGlobalEpoch &&
    entry.targetGlobalEpoch === previewLookupTargetGlobalEpoch(entry.targetId)
  );
}

function readCachedProxyLookup(
  state: PreviewLookupState,
  key: string
): CachedProxyLookup | undefined {
  const entry = state.cache.get(key);
  if (entry === undefined) return undefined;
  if (!cachedLookupValid(state, entry, Date.now())) {
    state.cache.delete(key);
    return undefined;
  }
  // Refresh the LRU position.
  state.cache.delete(key);
  state.cache.set(key, entry);
  return entry;
}

function writeCachedProxyLookup(
  state: PreviewLookupState,
  key: string,
  outcome: { status: 'ok'; target: ResolvedPreviewTarget },
  targetId: string,
  expiresAtMs: number | undefined,
  captured: { epoch: number; globalEpoch: number; targetGlobalEpoch: number }
): void {
  const now = Date.now();
  if (
    captured.epoch !== state.epoch ||
    captured.globalEpoch !== previewLookupGlobalEpoch ||
    captured.targetGlobalEpoch !== previewLookupTargetGlobalEpoch(targetId)
  ) {
    return;
  }
  const ttlExpiry = now + PREVIEW_PROXY_LOOKUP_TTL_MS;
  const expiry = expiresAtMs === undefined ? ttlExpiry : Math.min(ttlExpiry, expiresAtMs);
  if (expiry <= now) return;
  for (const [cachedKey, entry] of state.cache) {
    if (!cachedLookupValid(state, entry, now)) state.cache.delete(cachedKey);
  }
  state.cache.delete(key);
  while (state.cache.size >= PREVIEW_PROXY_LOOKUP_MAX_ENTRIES) {
    const oldest = state.cache.keys().next().value;
    if (oldest === undefined) break;
    state.cache.delete(oldest);
  }
  state.cache.set(key, {
    outcome,
    targetId,
    expiresAtMs: expiry,
    epoch: captured.epoch,
    globalEpoch: captured.globalEpoch,
    targetGlobalEpoch: captured.targetGlobalEpoch,
  });
}

async function resolveProxyAccessAndTargetLive(
  claims: PreviewEntryClaims | PreviewClaims,
  env: Env,
  deps: PreviewRouteDeps
): Promise<ProxyLookupOutcome> {
  const [access, target] = await Promise.allSettled([
    validateClaimsAccess(claims, env, deps),
    resolveClaimsTarget(claims, env, deps),
  ]);
  if (access.status === 'rejected') return { status: 'access_error', error: access.reason };
  if (target.status === 'rejected') return { status: 'target_error', error: target.reason };
  return { status: 'ok', target: target.value };
}

async function resolveProxyAccessAndTarget(
  claims: PreviewEntryClaims | PreviewClaims,
  env: Env,
  deps: PreviewRouteDeps,
  expiresAtMs: number | undefined,
  cache: boolean
): Promise<ProxyLookupResult> {
  const state = previewLookupState(deps);
  const key = proxyLookupKey(claims, env);
  if (cache) {
    const cached = readCachedProxyLookup(state, key);
    if (cached !== undefined) return { ...cached.outcome, fromCache: true };
  }
  const targetId = previewTargetId(claims);
  const captured = {
    epoch: state.epoch,
    globalEpoch: previewLookupGlobalEpoch,
    targetGlobalEpoch: previewLookupTargetGlobalEpoch(targetId),
  };
  let inflight = state.accessInflight.get(key);
  if (
    inflight !== undefined &&
    (inflight.invalidated ||
      inflight.epoch !== captured.epoch ||
      inflight.globalEpoch !== captured.globalEpoch ||
      inflight.targetGlobalEpoch !== captured.targetGlobalEpoch)
  ) {
    state.accessInflight.delete(key);
    inflight = undefined;
  }
  if (inflight === undefined) {
    const created: AccessInflightEntry = {
      promise: resolveProxyAccessAndTargetLive(claims, env, deps).then(outcome => {
        if (
          cache &&
          !created.invalidated &&
          outcome.status === 'ok' &&
          outcome.target.status === 'ok' &&
          targetId !== null
        ) {
          writeCachedProxyLookup(state, key, outcome, targetId, expiresAtMs, captured);
        }
        return outcome;
      }),
      targetId,
      invalidated: false,
      ...captured,
    };
    state.accessInflight.set(key, created);
    created.promise
      .finally(() => {
        if (state.accessInflight.get(key) === created) state.accessInflight.delete(key);
      })
      .catch(() => {});
    inflight = created;
  }
  return { ...(await inflight.promise), fromCache: false };
}

function credentialLookupKey(claims: PreviewEntryClaims | PreviewClaims, env: Env): string {
  return JSON.stringify({
    userId: claims.userId,
    organizationId: claims.organizationId ?? null,
    credential: claims.credential,
    hostSuffix: env.PREVIEW_HOST_SUFFIX,
    environment: env.ENVIRONMENT,
  });
}

function revalidatePreviewCredentialCoalesced(
  claims: PreviewEntryClaims | PreviewClaims,
  env: Env,
  deps: PreviewRouteDeps,
  ctx?: SecretsExecutionContext,
  allowCached = false
): Promise<CredentialOutcome> {
  const credential = claims.credential;
  if (credential === undefined) return Promise.resolve({ status: 'ok' });
  const state = previewLookupState(deps);
  const key = credentialLookupKey(claims, env);
  const existing = state.credentialInflight.get(key);
  // Cached HTTP checks may join any in-flight check; live checks never inherit a cached one.
  if (existing !== undefined && (allowCached || !existing.cached)) return existing.promise;
  const created = (async (): Promise<CredentialOutcome> => {
    try {
      const valid = await revalidatePreviewCredential(
        env,
        {
          userId: claims.userId,
          orgId: claims.organizationId ?? null,
        },
        credential,
        ctx,
        { allowCached }
      );
      return valid ? { status: 'ok' } : { status: 'denied' };
    } catch (error) {
      if (error instanceof V1Failure && error.status === 403) return { status: 'forbidden' };
      return { status: 'unavailable' };
    }
  })();
  state.credentialInflight.set(key, { cached: allowCached, promise: created });
  created
    .finally(() => {
      if (state.credentialInflight.get(key)?.promise === created) {
        state.credentialInflight.delete(key);
      }
    })
    .catch(() => {});
  return created;
}

function fixed(status: number, message: string, retryAfter = false): Response {
  const headers = new Headers({
    'Content-Type': 'text/plain; charset=utf-8',
    'Cross-Origin-Resource-Policy': 'same-origin',
  });
  if (retryAfter) headers.set('Retry-After', '1');
  return new Response(message, { status, headers });
}

function entryResponse(status: number, message: string, retryAfter = false): Response {
  const response = fixed(status, message, retryAfter);
  response.headers.set('Referrer-Policy', 'no-referrer');
  response.headers.set('Cache-Control', 'no-store');
  return response;
}

function accessErrorResponse(error: unknown): Response {
  const projected = projectSessionAccessHttpError(error);
  return projected.status === 403
    ? fixed(403, 'Session access denied')
    : fixed(503, 'Session access is temporarily unavailable');
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function readPreviewCookie(header: string | null, secure: boolean): string | null {
  if (!header) return null;
  const name = previewCookieName(secure);
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    const value = part.slice(eq + 1).trim();
    if (value.length > 0) return value;
  }
  return null;
}

function headersWithinCaps(headers: readonly PreviewHeader[]): boolean {
  let count = 0;
  for (const { name, value } of headers) {
    count += 1;
    if (count > PREVIEW_HEADER_MAX_COUNT) return false;
    if (name.length > PREVIEW_HEADER_NAME_MAX_LENGTH) return false;
    if (value.length > PREVIEW_HEADER_VALUE_MAX_LENGTH) return false;
  }
  return true;
}

/**
 * The Worker derives the label from the verified claims alone; it must name the
 * request host. A match also proves the port and the target kind.
 */
function claimsMatchHost(
  claims: PreviewEntryClaims | PreviewClaims,
  match: PreviewHostMatch
): boolean {
  const targetId = previewTargetId(claims);
  return targetId !== null && previewLabel(targetId, claims.port) === match.label;
}

/**
 * Legacy session targets still need an explicit access check. Workspace
 * targets are authorized once inside `resolveWorkspacePreviewTarget`, so the
 * route must not look up the catalog a second time.
 */
async function validateClaimsAccess(
  claims: PreviewEntryClaims | PreviewClaims,
  env: Env,
  deps: PreviewRouteDeps
): Promise<void> {
  if (claims.worktreeId !== undefined) return;
  if (claims.cloudAgentSessionId !== undefined) {
    await deps.validateAccess({
      env,
      userId: claims.userId,
      cloudAgentSessionId: claims.cloudAgentSessionId,
      expectedOrganizationId: claims.organizationId ?? null,
    });
    return;
  }
  throw new Error('Preview claims have no target');
}

function isForbiddenAccessError(error: unknown): boolean {
  return error instanceof TRPCError && error.code === 'FORBIDDEN';
}

function isForbiddenPreviewError(error: unknown): boolean {
  return isForbiddenAccessError(error) || (error instanceof V1Failure && error.status === 403);
}

async function resolveClaimsTarget(
  claims: PreviewEntryClaims | PreviewClaims,
  env: Env,
  deps: PreviewRouteDeps
): Promise<ResolvedPreviewTarget> {
  return withPreviewTransport(await resolveStoredTarget(claims, env, deps));
}

async function resolveStoredTarget(
  claims: PreviewEntryClaims | PreviewClaims,
  env: Env,
  deps: PreviewRouteDeps
): Promise<ResolvedPreviewTarget> {
  const expectedOrganizationId = claims.organizationId ?? null;
  if (claims.worktreeId !== undefined) {
    return deps.resolveWorkspaceTarget({
      env,
      userId: claims.userId,
      worktreeId: claims.worktreeId,
      expectedOrganizationId,
    });
  }
  if (claims.cloudAgentSessionId !== undefined) {
    return deps
      .getSessionStub(env, claims.userId, claims.cloudAgentSessionId)
      .resolvePreviewTarget();
  }
  throw new Error('Preview claims have no target');
}

function claimsMatchTarget(
  claims: Pick<PreviewClaims, 'logicalSandboxId' | 'allocationRef'> & { provider: string },
  coordinates: { provider: string; logicalSandboxId: string; allocationRef: string }
): boolean {
  return (
    claims.provider === coordinates.provider &&
    claims.logicalSandboxId === coordinates.logicalSandboxId &&
    claims.allocationRef === coordinates.allocationRef
  );
}

/**
 * `GET /preview/open?ticket=[&path=]` on the Worker host. The Worker owns the
 * suffix and the label, so the web app never builds a preview hostname. This hop
 * only verifies the ticket and passes `path` on; the entry on the preview host
 * runs the access check and validates `path` where it redirects.
 */
export async function handlePreviewOpen(
  request: Request,
  env: Env,
  ctx?: SecretsExecutionContext
): Promise<Response> {
  const method = request.method.toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    return entryResponse(405, 'Method not allowed');
  }
  const suffix = env.PREVIEW_HOST_SUFFIX;
  if (!isPreviewEnabled(suffix)) {
    return entryResponse(404, 'Preview is not configured');
  }
  const url = new URL(request.url);
  const ticket = url.searchParams.get('ticket');
  const selected = url.searchParams.has('target') || url.searchParams.has('port');
  let label: string | null = null;
  if (selected) {
    if (!utsPreviewTransportAllowed(url, env.ENVIRONMENT))
      return entryResponse(401, 'Secure preview transport required');
    const target = PreviewTicketTargetSchema.safeParse({
      targetId: url.searchParams.get('target'),
      port: Number(url.searchParams.get('port')),
    });
    if (target.success && ticket && OPAQUE_ENTRY_TICKET.test(ticket)) {
      label = previewLabel(target.data.targetId, target.data.port);
    }
  } else {
    const validated = validatePreviewEntryTicket(ticket, [
      await readOptionalCloudAgentNextSecret(env, 'CLOUD_AGENT_STREAM_TICKET_SECRET', ctx),
      await readCloudAgentNextSecret(env, 'NEXTAUTH_SECRET', ctx).catch(() => null),
    ]);
    if (validated.success) {
      if (method === 'HEAD' && validated.claims.credential !== undefined)
        return entryResponse(405, 'Method not allowed');
      const targetId = previewTargetId(validated.claims);
      if (targetId !== null) label = previewLabel(targetId, validated.claims.port);
    }
  }
  if (ticket === null || label === null) {
    return entryResponse(401, 'Preview ticket is missing or invalid');
  }
  const entry = new URL(PREVIEW_ENTER_PATH, url);
  entry.hostname = `${label}.${suffix}`;
  const params = new URLSearchParams({ ticket });
  if (selected) params.set('issuer', UTS_ENTRY_MARKER);
  const path = url.searchParams.get('path');
  if (path !== null) params.set('path', path);
  entry.search = params.toString();
  return new Response(null, {
    status: 303,
    headers: {
      Location: entry.toString(),
      'Referrer-Policy': 'no-referrer',
      'Cache-Control': 'no-store',
    },
  });
}

async function handleEntry(
  request: Request,
  env: Env,
  match: PreviewHostMatch,
  deps: PreviewRouteDeps,
  ctx?: SecretsExecutionContext
): Promise<Response> {
  const method = request.method.toUpperCase();
  // An unfurl bot's HEAD must not consume the single-use ticket: only a browser GET opens it.
  if (method !== 'GET') {
    return entryResponse(405, 'Method not allowed');
  }
  const url = new URL(request.url);
  const selected = url.searchParams.get('issuer');
  const rawTicket = url.searchParams.get('ticket');
  let claims: PreviewEntryClaims;
  let legacy: { secret: string; nonce: string; expiresAtMs: number } | null = null;
  if (selected === UTS_ENTRY_MARKER) {
    if (!utsPreviewTransportAllowed(url, env.ENVIRONMENT))
      return entryResponse(401, 'Secure preview transport required');
    if (!rawTicket || !OPAQUE_ENTRY_TICKET.test(rawTicket)) {
      return entryResponse(401, 'Preview ticket is missing or invalid');
    }
    const result = await inspectUtsPreviewEntry(env, match, rawTicket, ctx);
    if (result.status === 'unavailable') return entryResponse(503, PREVIEW_UNAVAILABLE_TEXT, true);
    if (result.status !== 'ok') return entryResponse(401, 'Preview ticket is missing or invalid');
    claims = result.value;
  } else {
    if (selected !== null) return entryResponse(401, 'Preview ticket is missing or invalid');
    const secret = await readCloudAgentNextSecret(env, 'NEXTAUTH_SECRET', ctx).catch(() => null);
    const streamTicketSecret = await readOptionalCloudAgentNextSecret(
      env,
      'CLOUD_AGENT_STREAM_TICKET_SECRET',
      ctx
    );
    const ticket = validatePreviewEntryTicket(rawTicket, [streamTicketSecret, secret]);
    if (!ticket.success || !claimsMatchHost(ticket.claims, match)) {
      return entryResponse(401, 'Preview ticket is missing or invalid');
    }
    const previewSessionSecret =
      (await readOptionalCloudAgentNextSecret(env, 'CLOUD_AGENT_PREVIEW_SESSION_SECRET', ctx)) ??
      secret;
    if (!previewSessionSecret) {
      return entryResponse(401, 'Preview ticket is missing or invalid');
    }
    claims = ticket.claims;
    if (claims.credential !== undefined) {
      if (claims.worktreeId === undefined || claims.allocationGeneration === undefined)
        return entryResponse(401, 'Preview ticket is missing or invalid');
      try {
        if (
          !(await revalidatePreviewCredential(
            env,
            {
              userId: claims.userId,
              orgId: claims.organizationId ?? null,
            },
            claims.credential,
            ctx
          ))
        )
          return entryResponse(401, 'Preview ticket is missing or invalid');
      } catch (error) {
        if (error instanceof V1Failure && error.status === 403)
          return entryResponse(403, 'Preview access denied');
        return entryResponse(503, PREVIEW_UNAVAILABLE_TEXT, true);
      }
    }
    legacy = { secret: previewSessionSecret, nonce: ticket.nonce, expiresAtMs: ticket.expiresAtMs };
  }
  try {
    await validateClaimsAccess(claims, env, deps);
  } catch (error) {
    const projected = accessErrorResponse(error);
    return entryResponse(projected.status, await projected.text());
  }

  let target: ResolvedPreviewTarget;
  try {
    target = await resolveClaimsTarget(claims, env, deps);
  } catch (error) {
    if (isForbiddenAccessError(error)) {
      const projected = accessErrorResponse(error);
      return entryResponse(projected.status, await projected.text());
    }
    logger.withFields({ error: errorMessage(error) }).warn('Preview target resolution failed');
    return entryResponse(503, PREVIEW_UNAVAILABLE_TEXT, true);
  }
  if (claims.allocationGeneration !== undefined && target.status === 'not_running') {
    return entryResponse(409, 'The sandbox is not running. Start it and open a new preview.');
  }
  if (target.status !== 'ok') return entryUnavailableTargetResponse(target);
  if (
    claims.allocationGeneration !== undefined &&
    claims.allocationGeneration !== target.allocationGeneration
  )
    return entryResponse(409, 'Preview allocation changed. Open a new preview.');
  const coordinates = target.coordinates;

  let sessionToken: string;
  let maxAge: number;
  if (legacy !== null) {
    try {
      if (!(await deps.consumeTicketNonce(env, legacy.nonce, legacy.expiresAtMs))) {
        return entryResponse(401, PREVIEW_TICKET_USED_TEXT);
      }
    } catch (error) {
      logger.withFields({ error: errorMessage(error) }).warn('Preview ticket nonce consume failed');
      return entryResponse(503, PREVIEW_UNAVAILABLE_TEXT, true);
    }
    const nowSeconds = Math.floor(Date.now() / 1000);
    const cookieExp = previewSessionExpirySeconds(claims, nowSeconds);
    maxAge = cookieExp - nowSeconds;
    if (maxAge <= 0) return entryResponse(401, 'Preview ticket is missing or invalid');
    // Keep `credential` on the signed preview cookie so every subsequent proxied HTTP request and
    // WebSocket upgrade revalidates parent PAT/token revocation, expiry, and live org SSO policy.
    sessionToken = mintPreviewSessionToken(
      {
        ...claims,
        provider: coordinates.provider,
        logicalSandboxId: coordinates.logicalSandboxId,
        allocationRef: coordinates.allocationRef,
      },
      legacy.secret,
      nowSeconds
    );
  } else {
    if (rawTicket === null) return entryResponse(401, 'Preview ticket is missing or invalid');
    const result = await issueUtsPreviewSession(env, rawTicket, url.host, claims, coordinates, ctx);
    if (result.status === 'reopen') {
      return entryResponse(
        409,
        'Preview entry could not be confirmed. Open the preview again from Cloud Agent.'
      );
    }
    if (result.status === 'unavailable') return entryResponse(503, PREVIEW_UNAVAILABLE_TEXT, true);
    if (result.status !== 'ok') return entryResponse(401, 'Preview ticket is missing or invalid');
    maxAge = Math.floor((result.value.expiresAt * 1000 - Date.now()) / 1000);
    if (maxAge <= 0) return entryResponse(401, 'Preview ticket is missing or invalid');
    sessionToken = result.value.credential;
  }
  invalidatePreviewRequestLookup(previewTargetId(match) ?? undefined, deps, env, claims);
  const cookie = [
    `${previewCookieName(url.protocol === 'https:')}=${sessionToken}`,
    'HttpOnly',
    'Path=/',
    'SameSite=Lax',
    `Max-Age=${maxAge}`,
  ];
  if (url.protocol === 'https:') cookie.push('Secure');
  return new Response(null, {
    status: 303,
    headers: {
      Location: previewReturnPath(url.searchParams.get('path')),
      'Referrer-Policy': 'no-referrer',
      'Cache-Control': 'no-store',
      'Set-Cookie': cookie.join('; '),
    },
  });
}

function upstreamRequest(
  request: Request,
  port: number,
  forwarded: readonly PreviewHeader[],
  coordinates: PreviewProviderCoordinates,
  expiresAtMs?: number,
  parentSession?: UtsSocketRecord
): Request {
  const url = new URL(request.url);
  const headers = new Headers();
  for (const { name, value } of forwarded) {
    headers.append(name, value);
  }
  headers.delete('Origin');
  headers.set('Origin', `http://localhost:${port}`);
  headers.set('Host', previewUpstreamHost(port));
  // Every upstream reads or strips the markers before the request leaves the Worker.
  headers.set(PREVIEW_MARKER_PORT_HEADER, String(port));
  headers.set(PREVIEW_MARKER_ALLOCATION_HEADER, coordinates.allocationRef);
  if (expiresAtMs !== undefined) {
    headers.set(PREVIEW_MARKER_EXPIRES_HEADER, String(expiresAtMs));
  }
  if (parentSession !== undefined) setPreviewParentMarkers(headers, parentSession);
  const method = request.method.toUpperCase();
  const init: RequestInit & { duplex?: 'half' } = {
    method: request.method,
    headers,
    redirect: 'manual',
  };
  if (request.body !== null && method !== 'GET' && method !== 'HEAD') {
    init.body = request.body;
    init.duplex = 'half';
  }
  return new Request(previewUpstreamUrl(url.pathname, url.search, port), init);
}

function sanitizedResponse(
  response: Response,
  port: number,
  origin: string,
  secure: boolean
): Response {
  const pairs: PreviewHeader[] = [];
  let sawSetCookie = false;
  for (const [name, value] of response.headers) {
    if (name.toLowerCase() === 'set-cookie') {
      if (sawSetCookie) continue;
      sawSetCookie = true;
      for (const cookie of response.headers.getSetCookie()) pairs.push({ name, value: cookie });
      continue;
    }
    pairs.push({ name, value });
  }
  const headers = new Headers();
  for (const { name, value } of sanitizePreviewResponseHeaders(pairs, { secure })) {
    headers.append(
      name,
      name.toLowerCase() === 'location' ? rewritePreviewLocation(value, port, origin) : value
    );
  }
  headers.append('Content-Security-Policy', "frame-ancestors 'none'");
  headers.set('X-Frame-Options', 'DENY');
  headers.set('Cross-Origin-Resource-Policy', 'same-origin');
  if (response.webSocket !== null && response.webSocket !== undefined) {
    return new Response(null, { status: response.status, headers, webSocket: response.webSocket });
  }
  return new Response(response.body, { status: response.status, headers });
}

function unavailableTargetResponse(
  target: Exclude<ResolvedPreviewTarget, { status: 'ok' }>
): Response {
  switch (target.status) {
    case 'ineligible':
      return fixed(409, 'Preview is only available for interactive Cloud Agent sessions');
    case 'unsupported_provider':
      return fixed(409, 'Preview is not available for this sandbox provider');
    case 'not_ready':
      return fixed(503, PREVIEW_NOT_READY_TEXT, true);
    case 'not_running':
      return fixed(503, PREVIEW_NOT_RUNNING_TEXT);
  }
}

function entryUnavailableTargetResponse(
  target: Exclude<ResolvedPreviewTarget, { status: 'ok' }>
): Response {
  const response = unavailableTargetResponse(target);
  const headers = new Headers(response.headers);
  headers.set('Referrer-Policy', 'no-referrer');
  headers.set('Cache-Control', 'no-store');
  return new Response(response.body, { status: response.status, headers });
}

async function handleProxy(
  request: Request,
  env: Env,
  match: PreviewHostMatch,
  deps: PreviewRouteDeps,
  ctx?: SecretsExecutionContext
): Promise<Response> {
  const method = request.method.toUpperCase();
  if (method === 'TRACE' || method === 'CONNECT') {
    return fixed(405, 'Method not allowed');
  }
  const websocket = request.headers.get('Upgrade')?.toLowerCase() === 'websocket';
  const forwarded = filterPreviewRequestHeaders(
    [...request.headers].map(([name, value]) => ({ name, value })),
    { websocket }
  );
  if (!headersWithinCaps(forwarded)) {
    return fixed(431, 'Preview request headers are too large');
  }
  const url = new URL(request.url);
  if (isPreviewReservedPath(url.pathname)) {
    return fixed(404, 'Not found');
  }

  const origin = request.headers.get('Origin');
  const secFetchSite = request.headers.get('Sec-Fetch-Site');
  if (websocket || (method !== 'GET' && method !== 'HEAD')) {
    if (origin !== url.origin) {
      return fixed(403, 'Cross-origin preview request rejected');
    }
    if (secFetchSite !== null && secFetchSite.trim().toLowerCase() !== 'same-origin') {
      return fixed(403, 'Cross-origin preview request rejected');
    }
  } else {
    if (origin !== null && origin !== url.origin) {
      return fixed(403, 'Cross-origin preview request rejected');
    }
    if (secFetchSite !== null) {
      const site = secFetchSite.trim().toLowerCase();
      if (site !== 'same-origin' && site !== 'none') {
        const topLevelNavigation =
          (site === 'same-site' || site === 'cross-site') &&
          method === 'GET' &&
          origin === null &&
          request.headers.get('Sec-Fetch-Mode')?.trim().toLowerCase() === 'navigate' &&
          request.headers.get('Sec-Fetch-Dest')?.trim().toLowerCase() === 'document';
        if (!topLevelNavigation) {
          return fixed(403, 'Cross-origin preview request rejected');
        }
      }
    }
  }

  const secure = url.protocol === 'https:';
  const credential = readPreviewCookie(request.headers.get('Cookie'), secure);
  if (credential === null) {
    return fixed(401, PREVIEW_SESSION_MISSING_TEXT);
  }
  let claims;
  let expiresAtMs: number | undefined;
  let parentSession: UtsSocketRecord | undefined;
  let credentialOutcome: Promise<CredentialOutcome> | null = null;
  let socketCheck: (() => Promise<UtsSocketRevocationOutcome>) | undefined;
  if (credential.startsWith(UTS_PREVIEW_SESSION_PREFIX)) {
    if (!utsPreviewTransportAllowed(url, env.ENVIRONMENT)) {
      return fixed(401, PREVIEW_SESSION_MISSING_TEXT);
    }
    const result = await verifyUtsPreviewSession(env, credential, url.host, match, ctx, {
      bypassCache: websocket,
    });
    if (result.status === 'unavailable') return fixed(503, PREVIEW_UNAVAILABLE_TEXT, true);
    if (result.status !== 'ok') return fixed(401, PREVIEW_SESSION_MISSING_TEXT);
    const verifiedClaims = result.value;
    claims = verifiedClaims;
    expiresAtMs = verifiedClaims.expiresAt * 1000;
    if (websocket) {
      parentSession = verifiedClaims.parentSession;
      socketCheck = async () => {
        const verified = await verifyUtsPreviewSession(env, credential, url.host, match, ctx, {
          bypassCache: true,
        });
        if (verified.status === 'unavailable') return 'unavailable';
        if (verified.status !== 'ok') return 'revoked';
        const next = verified.value;
        if (
          next.userId !== verifiedClaims.userId ||
          next.port !== verifiedClaims.port ||
          (next.organizationId ?? null) !== (verifiedClaims.organizationId ?? null) ||
          next.worktreeId !== verifiedClaims.worktreeId ||
          next.cloudAgentSessionId !== verifiedClaims.cloudAgentSessionId ||
          !claimsMatchTarget(verifiedClaims, next)
        ) {
          return 'revoked';
        }
        return 'live';
      };
    }
  } else {
    const [secret, previewSessionSecret] = await Promise.all([
      readCloudAgentNextSecret(env, 'NEXTAUTH_SECRET', ctx).catch(() => null),
      readOptionalCloudAgentNextSecret(env, 'CLOUD_AGENT_PREVIEW_SESSION_SECRET', ctx),
    ]);
    const session = validatePreviewSessionToken(credential, [previewSessionSecret, secret]);
    if (!session.success || !claimsMatchHost(session.claims, match)) {
      return fixed(401, PREVIEW_SESSION_MISSING_TEXT);
    }
    const tokenClaims = session.claims;
    claims = tokenClaims;
    expiresAtMs = session.expiresAt * 1000;
    if (tokenClaims.allocationGeneration !== undefined && tokenClaims.credential === undefined) {
      return fixed(401, PREVIEW_SESSION_MISSING_TEXT);
    }
    const parentCredential = tokenClaims.credential;
    if (parentCredential !== undefined) {
      const boundExpiresAtMs = Math.min(session.expiresAt, parentCredential.exp) * 1000;
      if (boundExpiresAtMs <= Date.now()) {
        return fixed(401, PREVIEW_SESSION_MISSING_TEXT);
      }
      expiresAtMs = boundExpiresAtMs;
      if (websocket && parentCredential.kind === 'access_token') {
        parentSession = {
          sub: tokenClaims.userId,
          sid: parentCredential.sid,
          issuedAt: parentCredential.issuedAt,
          expiresAt: Math.min(session.expiresAt, parentCredential.exp),
          kid: parentCredential.kid,
        };
      }
      credentialOutcome = revalidatePreviewCredentialCoalesced(
        tokenClaims,
        env,
        deps,
        ctx,
        !websocket
      );
      if (websocket) {
        socketCheck = async () => {
          const outcome = await revalidatePreviewCredentialCoalesced(
            tokenClaims,
            env,
            deps,
            ctx,
            false
          );
          if (outcome.status === 'ok') return 'live';
          if (outcome.status === 'unavailable') return 'unavailable';
          return 'revoked';
        };
      }
    } else if (websocket && tokenClaims.organizationId !== undefined) {
      socketCheck = async () => {
        const outcome = await resolveProxyAccessAndTarget(
          tokenClaims,
          env,
          deps,
          expiresAtMs,
          false
        );
        if (outcome.status !== 'ok') {
          return isForbiddenPreviewError(outcome.error) ? 'revoked' : 'unavailable';
        }
        const resolved = outcome.target;
        if (resolved.status !== 'ok') return 'unavailable';
        if (
          !claimsMatchTarget(tokenClaims, resolved.coordinates) ||
          (tokenClaims.allocationGeneration !== undefined &&
            tokenClaims.allocationGeneration !== resolved.allocationGeneration)
        ) {
          return 'revoked';
        }
        return 'live';
      };
    }
  }

  const lookupPromise = resolveProxyAccessAndTarget(claims, env, deps, expiresAtMs, !websocket);

  if (credentialOutcome !== null) {
    const outcome = await credentialOutcome;
    if (outcome.status !== 'ok') {
      invalidatePreviewRequestLookup(previewTargetId(claims) ?? undefined, deps, env, claims);
      await lookupPromise.catch(() => {});
      if (outcome.status === 'denied') return fixed(401, PREVIEW_SESSION_MISSING_TEXT);
      if (outcome.status === 'forbidden') return fixed(403, 'Preview access denied');
      return fixed(503, PREVIEW_UNAVAILABLE_TEXT, true);
    }
  }

  let lookup = await lookupPromise;
  let target: ResolvedPreviewTarget;
  for (let attempt = 0; ; attempt += 1) {
    if (lookup.status === 'access_error') return accessErrorResponse(lookup.error);
    if (lookup.status === 'target_error') {
      if (isForbiddenAccessError(lookup.error)) return accessErrorResponse(lookup.error);
      logger
        .withFields({ error: errorMessage(lookup.error) })
        .warn('Preview target resolution failed');
      return fixed(503, PREVIEW_UNAVAILABLE_TEXT, true);
    }
    target = lookup.target;
    if (target.status !== 'ok') return unavailableTargetResponse(target);
    // A cookie minted for another allocation must not follow a replacement.
    if (
      claimsMatchTarget(claims, target.coordinates) &&
      (claims.allocationGeneration === undefined ||
        claims.allocationGeneration === target.allocationGeneration)
    ) {
      break;
    }
    if (lookup.fromCache && attempt === 0) {
      // The allocation fence moved; target state changed, not org SSO/membership.
      invalidatePreviewProxyLookup(previewTargetId(claims) ?? undefined, deps);
      lookup = await resolveProxyAccessAndTarget(claims, env, deps, expiresAtMs, false);
      continue;
    }
    return fixed(401, PREVIEW_SESSION_MISSING_TEXT);
  }
  // The upstream refuses reserved ports before a request reaches the sandbox.
  const coordinates = target.coordinates;

  let response: Response;
  try {
    response = await deps.fetchUpstream(
      env,
      coordinates,
      upstreamRequest(request, claims.port, forwarded, coordinates, expiresAtMs, parentSession)
    );
  } catch (error) {
    // Upstream transport failures do not change org SSO/membership state.
    invalidatePreviewProxyLookup(previewTargetId(claims) ?? undefined, deps);
    logger
      .withFields({ error: errorMessage(error), provider: coordinates.provider })
      .warn('Preview upstream fetch failed');
    return fixed(503, PREVIEW_UNAVAILABLE_TEXT, true);
  }
  if (response.status === 502 || response.status === 503) {
    // Upstream 502/503 does not change org SSO/membership state; keep the shared org cache.
    invalidatePreviewProxyLookup(previewTargetId(claims) ?? undefined, deps);
  }
  const sanitized = sanitizedResponse(response, claims.port, url.origin, secure);
  if (socketCheck === undefined || sanitized.status !== 101 || sanitized.webSocket == null) {
    return sanitized;
  }
  const pair = new WebSocketPair();
  relaySockets(pair[1], sanitized.webSocket, {
    gate: previewSocketGate({ check: socketCheck, expiresAtMs }),
    ...(expiresAtMs === undefined
      ? {}
      : {
          deadline: {
            atMs: expiresAtMs,
            closeCode: 1008,
            reason: 'Preview session expired',
          },
        }),
  });
  return new Response(null, {
    status: sanitized.status,
    headers: sanitized.headers,
    webSocket: pair[0],
  });
}

export async function handlePreviewRequest(
  request: Request,
  env: Env,
  deps: PreviewRouteDeps = defaultPreviewRouteDeps,
  ctx?: SecretsExecutionContext
): Promise<Response> {
  const url = new URL(request.url);
  const match = matchPreviewHost(url.hostname, env.PREVIEW_HOST_SUFFIX);
  if (match === null) return fixed(404, 'Not found');
  if (url.pathname === PREVIEW_ENTER_PATH) {
    return handleEntry(request, env, match, deps, ctx);
  }
  return handleProxy(request, env, match, deps, ctx);
}
