import type { Context } from 'hono';
import { decodeJwt, decodeProtectedHeader } from 'jose';
import { FEED_REFRESH_AFTER_MS, MAX_AUTHORIZATION_LENGTH } from '@kilocode/verify';
import {
  CLOUD_AGENT_NEXT_SESSIONS_READ_SCOPE,
  isInteractiveUserUtsGrant,
} from '@kilocode/uts-contracts';
import { extractBearerToken } from '@kilocode/worker-utils';
import { readInteractiveOrganizationAccess } from '@kilocode/worker-utils/organization-sso';
import { hasEffectiveOrganizationAccess } from '@kilocode/worker-utils/organization-membership';
import { findKiloUserPepper } from '@kilocode/worker-utils/kilo-token-auth';
import { ssoOrganizationIdSchema } from '@kilocode/worker-utils/kilo-token';
import { signModernKiloToken } from '@kilocode/worker-utils/kilo-token-policy';
import { CLOUD_AGENT_NEXT_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import { observeUserAuth } from '@kilocode/worker-utils/user-auth-observation';
import { createUtsUserGate, userBearerFamily, type UtsUserRoute } from '@kilocode/worker-uts-auth';
import type { HonoContext } from '../hono-context.js';
import { cloudAgentFeedEnv } from '../uts/feed-auth.js';
import type { HostedTenant } from '../hosted-tenant.js';
import { logger } from '../logger.js';
import { requestContext } from '../request-context.js';
import { readCloudAgentNextSecret } from '../secrets.js';
import {
  interactiveOrganizationSsoDb,
  interactiveOrganizationSsoProof,
} from '../interactive-session-sso.js';
import * as orgId from '../shared/organization-id.js';
import {
  authCacheKey,
  createSingleFlightTtlCache,
  sortedUniqueAmrOrNull,
} from './auth-lookup-cache.js';

export const STREAM_REVALIDATION_MS = 30_000;
const HOSTED_CLI_CACHE_MAX_ENTRIES = 1024;
type HostedCliAccount = Awaited<ReturnType<typeof findKiloUserPepper>>;

const hostedCliAccountCache = createSingleFlightTtlCache<HostedCliAccount>({
  maxEntries: HOSTED_CLI_CACHE_MAX_ENTRIES,
  ttlMs: STREAM_REVALIDATION_MS,
  shouldCache: account => account !== null && account !== undefined && !account.blocked,
});

const hostedCliOrganizationAccessCache = createSingleFlightTtlCache<boolean>({
  maxEntries: HOSTED_CLI_CACHE_MAX_ENTRIES,
  ttlMs: STREAM_REVALIDATION_MS,
  shouldCache: admitted => admitted === true,
});

/** Drops every positive hosted CLI stream lookup cached in this isolate. */
export function clearHostedCliAuthCaches() {
  hostedCliAccountCache.clear();
  hostedCliOrganizationAccessCache.clear();
}

const CLI_CLIENT = 'kilo-cli';
const procedures: Readonly<Record<string, 'read' | 'write' | 'delete'>> = {
  'GET /trpc/listHostedWorkspaces': 'read',
  'GET /trpc/getHostedWorkspace': 'read',
  'GET /trpc/getHostedWorkspaceStatus': 'read',
  'GET /trpc/listHostedWorkspaceRepositories': 'read',
  'GET /trpc/listHostedWorkspaceEnvironments': 'read',
  'GET /trpc/getHostedWorkspaceChanges': 'read',
  'GET /trpc/getHostedWorkspaceChangeFile': 'read',
  'GET /trpc/getHostedWorkspacePullRequest': 'read',
  'GET /trpc/getHostedWorkspacePullRequestFile': 'read',
  'GET /trpc/listHostedWorkspaceProfiles': 'read',
  'GET /trpc/getHostedTurnResult': 'read',
  'POST /trpc/start': 'write',
  'POST /trpc/send': 'write',
  'POST /trpc/createHostedWorkspace': 'write',
  'POST /trpc/createHostedWorkspaceSession': 'write',
  'POST /trpc/continueHostedWorkspace': 'write',
  'POST /trpc/refreshHostedWorkspacePullRequest': 'write',
  'POST /trpc/refreshHostedWorkspaceChanges': 'write',
  'POST /trpc/setHostedWorkspacePersonalDefaultProfile': 'write',
  'POST /trpc/clearHostedWorkspacePersonalDefaultProfile': 'write',
  'POST /trpc/deleteWorktree': 'delete',
};

// These act for the caller's personal sessions only. An organization header is refused here,
// before any session read or queue write; without one, the `org: 'forbidden'` route contract
// already refuses a credential that carries an organization claim.
const personalOnlyOperations: ReadonlySet<string> = new Set([
  'GET /trpc/getHostedTurnResult',
  'POST /trpc/send',
]);

const scopes = {
  read: CLOUD_AGENT_NEXT_SESSIONS_READ_SCOPE,
  write: 'cloud-agent-next:sessions.write',
  delete: 'cloud-agent-next:sessions.delete',
} as const;

// A request that names no organization needs a personal token. One that names an organization
// needs a token bound to it: the mint checked the membership, and the gate compares the claim
// with the request, so the derived credential only ever carries a verified organization.
const gate = createUtsUserGate({
  audience: CLOUD_AGENT_NEXT_AUDIENCE,
  routes: {
    read: { scope: scopes.read, requiresSession: true, org: 'forbidden' },
    write: { scope: scopes.write, requiresSession: true, org: 'forbidden' },
    delete: { scope: scopes.delete, requiresSession: true, org: 'forbidden' },
    'read.org': { scope: scopes.read, requiresSession: true, org: 'required' },
    'write.org': { scope: scopes.write, requiresSession: true, org: 'required' },
    'delete.org': { scope: scopes.delete, requiresSession: true, org: 'required' },
  } satisfies Record<string, UtsUserRoute>,
});

type CallerRoute = {
  method: 'GET' | 'POST';
  pattern: RegExp;
  access: 'read' | 'write';
  label: string;
};

// Refusal log lines use these labels, never the caller path, because a path can hold an ID.
const callerRoutes: readonly CallerRoute[] = [
  { method: 'GET', pattern: /^\/kilo\/session$/, access: 'read', label: 'GET /kilo/session' },
  {
    method: 'GET',
    pattern: /^\/kilo\/session\/[\w-]+$/,
    access: 'read',
    label: 'GET /kilo/session/:id',
  },
  {
    method: 'GET',
    pattern: /^\/kilo\/session\/[\w-]+\/message$/,
    access: 'read',
    label: 'GET /kilo/session/:id/message',
  },
  {
    method: 'GET',
    pattern: /^\/kilo\/session\/[\w-]+\/todo$/,
    access: 'read',
    label: 'GET /kilo/session/:id/todo',
  },
  {
    method: 'GET',
    pattern: /^\/kilo\/session\/[\w-]+\/diff$/,
    access: 'read',
    label: 'GET /kilo/session/:id/diff',
  },
  { method: 'GET', pattern: /^\/kilo\/question$/, access: 'read', label: 'GET /kilo/question' },
  { method: 'GET', pattern: /^\/kilo\/permission$/, access: 'read', label: 'GET /kilo/permission' },
  { method: 'GET', pattern: /^\/kilo\/event$/, access: 'read', label: 'GET /kilo/event' },
  {
    method: 'GET',
    pattern: /^\/kilo\/cloud-agent\/event$/,
    access: 'read',
    label: 'GET /kilo/cloud-agent/event',
  },
  {
    method: 'POST',
    pattern: /^\/kilo\/session\/[\w-]+\/prompt_async$/,
    access: 'write',
    label: 'POST /kilo/session/:id/prompt_async',
  },
  {
    method: 'POST',
    pattern: /^\/kilo\/session\/[\w-]+\/abort$/,
    access: 'write',
    label: 'POST /kilo/session/:id/abort',
  },
  {
    method: 'POST',
    pattern: /^\/kilo\/session\/[\w-]+\/command$/,
    access: 'write',
    label: 'POST /kilo/session/:id/command',
  },
  {
    method: 'POST',
    pattern: /^\/kilo\/question\/[\w-]+\/reply$/,
    access: 'write',
    label: 'POST /kilo/question/:id/reply',
  },
  {
    method: 'POST',
    pattern: /^\/kilo\/question\/[\w-]+\/reject$/,
    access: 'write',
    label: 'POST /kilo/question/:id/reject',
  },
  {
    method: 'POST',
    pattern: /^\/kilo\/permission\/[\w-]+\/reply$/,
    access: 'write',
    label: 'POST /kilo/permission/:id/reply',
  },
];

function operation(
  method: string,
  url: URL
): { access: 'read' | 'write' | 'delete'; label: string } | undefined {
  const { pathname } = url;
  if (pathname.startsWith('/trpc/')) {
    if (url.searchParams.has('batch') || (method === 'POST' && url.search !== '')) return;
    const label = `${method} ${pathname}`;
    const access = procedures[label];
    return access === undefined ? undefined : { access, label };
  }
  const caller = callerRoutes.find(
    route => route.method === method && route.pattern.test(pathname)
  );
  return caller === undefined ? undefined : { access: caller.access, label: caller.label };
}

const headers = { 'Cache-Control': 'no-store' };
const refusal = (status: number, message: string) => new Response(message, { status, headers });
const MAX_TIMEOUT_MS = 2_147_483_647;

/** Starts a lookup immediately while turning a synchronous throw into a rejection. */
async function lookup<T>(start: () => T | Promise<T>): Promise<T> {
  return start();
}

function logRefusal(label: string, reason: string) {
  logger
    .withTags({ path: label })
    .withFields({
      event: 'cloud_agent_next_hosted_cli_refused',
      operation: label,
      reason,
    })
    .warn('Hosted CLI operation refused');
}

/** A fixed authentication failure: the route label replaces the caller path. */
function logAuthFailure(label: string, reason: string) {
  logger
    .withTags({ path: label })
    .withFields({
      event: 'cloud_agent_next_hosted_cli_auth_failed',
      reason,
    })
    .warn('Hosted CLI authentication failed');
}

/** A routing hint only. The gate verifies all claims before the caller can reach a handler. */
function isHostedCliToken(token: string): boolean {
  if (userBearerFamily(token) !== 'uts') return false;
  try {
    const claims = decodeJwt(token);
    return claims.aud === CLOUD_AGENT_NEXT_AUDIENCE && claims.client_id === CLI_CLIENT;
  } catch {
    return false;
  }
}

export async function hostedCliAuth(c: Context<HonoContext>, url: URL) {
  const authorization = c.req.header('authorization');
  if (!authorization || authorization.length > MAX_AUTHORIZATION_LENGTH) return;
  const token = extractBearerToken(authorization);
  if (!token || !isHostedCliToken(token)) return;

  const operationKey = `${c.req.method} ${url.pathname}`;
  const route = operation(c.req.method, url);
  if (!route) {
    logRefusal('unknown', 'operation_not_permitted');
    return refusal(403, 'Credential does not permit this hosted operation');
  }
  const rawOrg = c.req.header('x-kilocode-organizationid');
  const requestOrg =
    rawOrg === undefined ? undefined : orgId.canonicalOrganizationUuidSchema.safeParse(rawOrg).data;
  if (rawOrg !== undefined && requestOrg === undefined) {
    return refusal(400, 'Invalid organization id');
  }
  if (rawOrg !== undefined && personalOnlyOperations.has(operationKey)) {
    logRefusal(route.label, 'organization_not_permitted');
    return refusal(403, 'Credential does not permit this hosted operation');
  }
  const ctx = requestContext(c);
  try {
    const feedEnv = cloudAgentFeedEnv(c.env);
    const waitUntil = (promise: Promise<unknown>) => ctx?.waitUntil(promise);
    const decision =
      requestOrg === undefined
        ? await gate.decide(token, feedEnv, route.access, waitUntil)
        : await gate.decide(token, feedEnv, `${route.access}.org`, waitUntil, requestOrg);
    if (decision.kind === 'refused') {
      logRefusal(route.label, decision.reason);
      return decision.response;
    }
    if (decision.kind !== 'uts' || decision.caller.clientId !== CLI_CLIENT) {
      return refusal(403, 'Credential does not permit this hosted operation');
    }
    // The verifier tolerates clock skew, so a token that expired within that window still reaches
    // this point. Reject it before spending any database or secret read on the request.
    if (decision.claims.exp <= Math.floor(Date.now() / 1000)) {
      return refusal(401, 'Invalid or expired token');
    }
    const { userId, org } = decision.caller;
    const connectionString = c.env.HYPERDRIVE.connectionString;
    const stream = url.pathname === '/kilo/event' || url.pathname === '/kilo/cloud-agent/event';
    const interactive = isInteractiveUserUtsGrant(decision.claims);
    // An interactive user token acting for an organization answers to that organization's live
    // SSO policy. The hosted CLI's personal operations carry no organization and are unaffected.
    const ssoProof = interactiveOrganizationSsoProof(decision.claims);
    const accountLookup = (): Promise<HostedCliAccount> =>
      stream
        ? hostedCliAccountCache.getOrLoad(authCacheKey([connectionString, userId]), () =>
            findKiloUserPepper(connectionString, userId)
          )
        : findKiloUserPepper(connectionString, userId);
    const organizationAdmitted = async (): Promise<boolean> => {
      if (org === null) return true;
      const organizationId = org;
      const load = async () => {
        const db = interactiveOrganizationSsoDb(connectionString);
        if (interactive) {
          return (
            (await readInteractiveOrganizationAccess(db, {
              kiloUserId: userId,
              organizationId,
              ...ssoProof,
            })) === 'admitted'
          );
        }
        return await hasEffectiveOrganizationAccess(db, {
          kiloUserId: userId,
          organizationId,
        });
      };
      if (!stream) return load();
      const key = authCacheKey([
        interactive ? 'interactive' : 'membership',
        connectionString,
        userId,
        orgId.canonicalOrganizationId(organizationId),
        ...(interactive
          ? [
              sortedUniqueAmrOrNull(ssoProof.amr),
              ssoProof.tokenOrganizationId ?? null,
              ssoProof.ssoOrganizationId ?? null,
            ]
          : []),
      ]);
      return hostedCliOrganizationAccessCache.getOrLoad(key, load);
    };
    // Organization-scoped requests check live membership and policy before any token is minted.
    const organizationLookup = org === null ? undefined : organizationAdmitted;
    // The lookups are independent: overlap their round trips. Each starts through an async
    // boundary, so a synchronous throw settles as that lookup's rejection instead of escaping
    // before allSettled attaches. allSettled keeps each failure as an outcome; the original
    // precedence is applied below.
    const [accountResult, orgResult, secretResult] = await Promise.allSettled([
      lookup(accountLookup),
      organizationLookup === undefined ? undefined : lookup(organizationLookup),
      lookup(() => readCloudAgentNextSecret(c.env, 'NEXTAUTH_SECRET', ctx)),
    ]);
    if (accountResult.status === 'rejected') throw accountResult.reason;
    const account = accountResult.value;
    if (!account || account.blocked) {
      logAuthFailure(route.label, 'account_unavailable');
      return refusal(401, 'Invalid or expired token');
    }
    if (organizationLookup !== undefined) {
      if (orgResult.status === 'rejected') {
        logAuthFailure(route.label, 'organization_access_unavailable');
        return refusal(
          503,
          'Hosted authentication is temporarily unavailable; retry the operation'
        );
      }
      if (!orgResult.value) {
        logRefusal(route.label, 'organization_access_refused');
        return refusal(403, 'Credential does not permit this hosted operation');
      }
    }

    // This compatibility credential stays behind the Worker boundary. Its audience is also the
    // audience of the Web balance receiver used by the existing session/runtime handlers.
    const now = new Date();
    const expiresInSeconds = decision.claims.exp - Math.floor(now.getTime() / 1000);
    if (expiresInSeconds <= 0) return refusal(401, 'Invalid or expired token');
    if (secretResult.status === 'rejected') throw secretResult.reason;
    const secret = secretResult.value;
    if (!secret) {
      logAuthFailure(route.label, 'signing_secret_unavailable');
      return refusal(503, 'Hosted authentication is temporarily unavailable; retry the operation');
    }
    const parsedHostedSsoOrg =
      interactive && decision.claims.amr?.includes('sso') === true
        ? ssoOrganizationIdSchema.safeParse(decision.claims.sso_org)
        : undefined;
    const control = await signModernKiloToken({
      userId,
      pepper: account.pepper,
      secret,
      env: c.env.ENVIRONMENT,
      audience: CLOUD_AGENT_NEXT_AUDIENCE,
      tokenPurpose: 'human-api',
      credentialExchange: false,
      expiresInSeconds,
      now,
      extra: {
        organizationId: org ?? undefined,
        ...(parsedHostedSsoOrg?.success && {
          ssoOrganizationId: parsedHostedSsoOrg.data,
        }),
        tokenSource: 'cloud-agent',
        runtimeAdmission: {
          source: 'user',
          authorizationUserId: userId,
          authorizationPepper: account.pepper,
        },
      },
    });
    const tenant: HostedTenant = { organizationId: org ?? null };
    if (!stream) {
      observeUserAuth('cloud-agent-next', 'hosted_cli', 'uts');
      return { userId, token: control.token, tenant, bindStream: undefined };
    }
    const liveAccess = async () => {
      try {
        const [liveAccount, orgAccess] = await Promise.all([
          accountLookup(),
          organizationAdmitted(),
        ]);
        return (
          liveAccount !== null && liveAccount !== undefined && !liveAccount.blocked && orgAccess
        );
      } catch {
        return false;
      }
    };
    // The stream outlives this admission: recheck the verified token against the revocation feed,
    // which must stay fresh within 60 s, without verifying the bearer again.
    const { kid } = decodeProtectedHeader(token);
    if (typeof kid !== 'string') return refusal(401, 'Invalid or expired token');
    const record = {
      sub: userId,
      sid: decision.caller.sessionId,
      issuedAt: decision.claims.iat,
      kid,
      ...(org !== null ? { org } : {}),
    };
    observeUserAuth('cloud-agent-next', 'hosted_cli', 'uts');
    return {
      userId,
      token: control.token,
      tenant,
      bindStream: (response: Response) =>
        bindStream(
          response,
          decision.claims.exp * 1000,
          async () =>
            (await gate.checkTokenRecord(record, feedEnv, waitUntil)).ok && (await liveAccess())
        ),
    };
  } catch {
    logAuthFailure(route.label, 'credential_exchange_failed');
    return refusal(503, 'Hosted authentication is temporarily unavailable; retry the operation');
  }
}

export function bindStream(
  response: Response,
  expiresAt: number | undefined,
  active: () => Promise<boolean>,
  recheckIntervalMs = FEED_REFRESH_AFTER_MS
): Response {
  if (!response.ok || !response.body) return response;
  const deadline = expiresAt ?? Number.POSITIVE_INFINITY;
  const reader: ReadableStreamDefaultReader<unknown> = response.body.getReader();
  let stopped = false;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let recheck: ReturnType<typeof setTimeout> | undefined;
  let recheckInFlight: Promise<boolean> | undefined;
  let lastRecheckAt = Date.now();
  let recheckFailed = false;
  function stop() {
    if (stopped) return false;
    stopped = true;
    clearTimeout(expiry);
    clearTimeout(recheck);
    void reader.cancel().catch(() => undefined);
    return true;
  }
  function throttledActive(): Promise<boolean> {
    if (recheckFailed) return Promise.resolve(false);
    if (recheckInFlight !== undefined) return recheckInFlight;
    if (Date.now() - lastRecheckAt < recheckIntervalMs) return Promise.resolve(true);
    lastRecheckAt = Date.now();
    recheckInFlight = active()
      .catch(() => false)
      .then(ok => {
        if (!ok) recheckFailed = true;
        return ok;
      })
      .finally(() => {
        recheckInFlight = undefined;
      });
    return recheckInFlight;
  }
  return new Response(
    new ReadableStream<Uint8Array>(
      {
        start(controller) {
          const close = () => {
            if (stop()) controller.close();
          };
          const armExpiry = () => {
            if (stopped || !Number.isFinite(deadline)) return;
            const remaining = deadline - Date.now();
            if (remaining <= 0) {
              close();
              return;
            }
            expiry = setTimeout(armExpiry, Math.min(remaining, MAX_TIMEOUT_MS));
          };
          const check = async () => {
            if (Date.now() >= deadline || !(await throttledActive())) close();
            if (!stopped) recheck = setTimeout(check, recheckIntervalMs);
          };
          armExpiry();
          if (!stopped) recheck = setTimeout(check, recheckIntervalMs);
        },
        async pull(controller) {
          try {
            const result = await reader.read();
            if (stopped) return;
            if (result.done || Date.now() >= deadline || !(await throttledActive())) {
              if (stop()) controller.close();
            } else if (!stopped) {
              if (!(result.value instanceof Uint8Array))
                throw new TypeError('Expected event bytes');
              controller.enqueue(result.value);
            }
          } catch (error) {
            if (stop()) controller.error(error);
          }
        },
        cancel() {
          stop();
        },
      },
      { highWaterMark: 0 }
    ),
    response
  );
}
