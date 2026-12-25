import 'server-only';
import { baseProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { SESSION_INGEST_WORKER_URL } from '@kilocode/web-shared/lib/config.server';
import {
  CONTROL_PLANE_UPSTREAM_BUDGET_MS,
  ServiceFetchTimeoutError,
  fetchWithinBudget,
  readJsonWithinBudget,
  readTextWithinBudget,
  withinBudget,
} from '@/lib/bounded-service-fetch';
import { generateBoundedInternalServiceToken } from '@/lib/auth/kilo-token-signing';
import { controlPlaneReadBudgetMs } from '@/lib/control-plane-read-budget';
import {
  admitsSsoPolicy,
  browserSsoProof,
  interactiveSsoProof,
  NO_SSO_PROOF,
  personalUtsBearerSsoContext,
  resolveEffectiveOrganizationSsoPolicies,
  type EffectiveOrganizationSsoPolicy,
  type SsoProof,
} from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { loadEffectiveMembershipRowsForUser } from '@kilocode/web-shared/lib/organizations/effective-membership';
import { SESSION_INGEST_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import {
  KILO_MOBILE_CLIENT_ID,
  SESSION_INGEST_ACTIVE_SESSIONS_READ_SCOPE,
  SESSION_INGEST_INSTANCES_READ_SCOPE,
  SESSION_INGEST_LIVE_COMMAND_SCOPE,
  SESSION_INGEST_LIVE_CONNECT_SCOPE,
  resourceOriginOf,
} from '@kilocode/uts-contracts';
import { SessionIngestCredentialUnavailableError } from '@kilocode/web-shared/lib/trpc/session-ingest-credential-unavailable';
import {
  existingBrowserSessionSetup,
  mintFromRequestSession,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import type { RequestSessionMintSession } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import {
  CONNECTION_TICKET_MAX_LENGTH,
  gitBranchValueSchema,
  rosterSelectionSchema,
} from '@kilocode/session-ingest-contracts';
import {
  assertOrganizationSso,
  assertSignedOrganizationScope,
  assertSignedOrganizationTarget,
  ensureMemberOrganizationAccess,
  ensureOrganizationAccess,
  settle,
} from '@kilocode/web-shared/routers/organizations/utils';
import {
  activeSessionSchema,
  listActiveSessions,
  resolveActiveSessionStatus,
  CLOUD_AGENT_CONNECTION_ID,
  type ActiveSession,
  type ListActiveSessionsInput,
} from '@/lib/active-sessions-list';
import { homeWidgetResponseSchema } from '@kilocode/app-shared/home-widget';
import { buildHomeWidgetResponseForUser } from '@/lib/glanceable-agents-snapshot-server';
import { issueHomeWidgetCredential } from '@/lib/auth/home-widget-credential';
import { KILO_API_UTS_SCOPES } from '@kilocode/web-shared/lib/user/kilo-api-bearer';

// Re-exported for existing consumers and tests.
export {
  activeSessionSchema,
  resolveActiveSessionStatus,
  CLOUD_AGENT_CONNECTION_ID,
  type ActiveSession,
};

const connectedInstanceSchema = z.object({
  connectionId: z.string(),
  name: z.string(),
  projectName: z.string(),
  version: z.string().optional(),
  // Old CLIs and hibernated attachments omit this metadata. Remove these defaults
  // only after all supported metadata-free producers and attachments have retired.
  kind: z.enum(['cli', 'remote']).default('cli'),
  startedAt: z.string().datetime({ precision: 3 }).length(24).nullable().default(null),
  // The shared contract shortens a long branch to its own bound, so a long
  // branch cannot fail the snapshot.
  gitBranch: gitBranchValueSchema.nullable().default(null),
  /**
   * Capabilities advertised by this connected CLI instance. Omitted when the
   * CLI's latest attachment did not include a capabilities object (legacy CLI
   * or a build that predates the field).
   */
  capabilities: z
    .object({
      attachments: z.boolean().optional(),
      // Old form is absent sessionClone; treat missing as incapable until
      // every shipped CLI advertises it.
      sessionClone: z.boolean().optional(),
      // Absent means the CLI cannot clone up to a message (fork from here).
      sessionCloneAtMessage: z.boolean().optional(),
    })
    .optional(),
});

const connectedInstancesResponseSchema = z.object({
  instances: z.array(connectedInstanceSchema),
});

export type ConnectedInstance = z.infer<typeof connectedInstanceSchema>;

/** Longest upstream error excerpt this module logs (matches the security Worker clients). */
const INSTANCE_ERROR_LOG_EXCERPT_CHARS = 200;

function logUpstreamTimeout(
  error: ServiceFetchTimeoutError,
  operation: 'instances' | 'web_ticket'
) {
  console.warn({
    event: 'active_sessions_upstream_timeout',
    operation,
    stage: error.stage,
    budget: 'control_plane_upstream',
  });
}

/**
 * Classifies a failed session-ingest body read.
 *
 * Only a body that arrived in full and is not JSON is a bad gateway answer
 * (`SyntaxError` from `JSON.parse`). Every other failure is a transport
 * failure — the read outlived its budget (`ServiceFetchTimeoutError`) or the
 * transfer broke mid-body (`TypeError` from a reset connection or a premature
 * close) — which is the same failure the fetch stage maps to
 * `SERVICE_UNAVAILABLE`, so it stays retryable here too.
 */
function bodyReadFailureError(error: unknown, malformedMessage: string): TRPCError {
  if (error instanceof SyntaxError) {
    return new TRPCError({ code: 'BAD_GATEWAY', message: malformedMessage, cause: error });
  }
  return new TRPCError({
    code: 'SERVICE_UNAVAILABLE',
    message: 'Session ingest is unavailable',
    cause: error,
  });
}

/**
 * Session Ingest `/api/user/web-ticket` mint response. Parsed at runtime so a
 * malformed 200 fails the mutation instead of returning undefined fields.
 */
const webTicketResponseSchema = z.object({
  ticket: z.string().min(1),
  expiresAt: z.number(),
  scope: z.literal('account').optional(),
  sid: z.uuid().optional(),
});

const listInputSchema = z
  .object({
    /**
     * Personal/organization context. `undefined` = no context filter (the
     * liveness-resolution callers), `null` = personal only, a uuid = that
     * organization. Mirrors `addOrganizationCondition` in
     * `cli-sessions-v2-router.ts`.
     */
    organizationId: z.uuid().nullable().optional(),
    /**
     * When true, also merge live cloud-agent root sessions from Postgres.
     * Default (absent/false): CLI heartbeat rows only — existing callers
     * stay byte-compatible aside from optional `lastActivityAt`.
     */
    includeCloudAgentSessions: z.boolean().optional(),
  })
  .optional();

/**
 * The configured Session Ingest worker, or the one terminal refusal this router
 * reports for a missing configuration.
 *
 * A missing URL is a deployment fault. Every caller reports it as
 * PRECONDITION_FAILED, so no caller can drift to another code.
 */
function sessionIngestWorkerUrl(): string {
  if (!SESSION_INGEST_WORKER_URL) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Session ingest is not configured',
    });
  }
  return SESSION_INGEST_WORKER_URL;
}

/**
 * Mint a one-use web ticket from Session Ingest for the given user. The
 * returned `token` is the opaque ticket; `expiresAt` is the Unix-seconds
 * expiry from the worker body.
 *
 * Only a missing worker URL is PRECONDITION_FAILED. A worker that cannot be
 * reached, or does not answer inside the budget, is SERVICE_UNAVAILABLE — the
 * budget covers the body read too, so a worker that sends headers and then
 * stalls the body fails the same way. A mint response with status 503 or 504
 * is also SERVICE_UNAVAILABLE. Any other non-2xx or malformed mint response is
 * BAD_GATEWAY.
 */
async function mintWebTicket(
  userId: string,
  lane: {
    browser?: SessionIngestBrowserContext;
    deviceSessionId?: string;
    subscriptionOnly?: boolean;
    relayGrant?: { sid: string; issuedAt: number; expiresAt: number; kid?: string };
    /** Epoch-ms when the caller's shared upstream budget started. */
    budgetStartedAt?: number;
    /** Shared upstream budget for the mint and its body read. */
    budgetMs?: number;
  } = {}
) {
  const { browser, subscriptionOnly = false, relayGrant } = lane;
  const workerUrl = sessionIngestWorkerUrl();
  const budgetMs = lane.budgetMs ?? CONTROL_PLANE_UPSTREAM_BUDGET_MS;
  const budgetStartedAt = lane.budgetStartedAt ?? Date.now();
  const remainingBudgetMs = () => budgetMs - (Date.now() - budgetStartedAt);
  const signal = browser
    ? AbortSignal.timeout(Math.max(0, Math.floor(remainingBudgetMs())))
    : undefined;
  const scoped =
    browser && signal
      ? await mintSessionIngestBrowserToken(browser, SESSION_INGEST_LIVE_CONNECT_SCOPE, signal)
      : null;
  // A ticket bound to a verified UTS grant names it, so Session Ingest rechecks its revocation
  // at redemption and on the open socket, and the ticket never outlives the grant's token.
  const binding = scoped
    ? { sid: scoped.sid, exp: scoped.exp }
    : relayGrant
      ? { sid: relayGrant.sid, exp: relayGrant.expiresAt }
      : null;
  const token =
    scoped === null
      ? await generateBoundedInternalServiceToken(userId, {
          audience: SESSION_INGEST_AUDIENCE,
          expiresIn: relayGrant
            ? Math.min(60 * 60, Math.max(1, relayGrant.expiresAt - Math.floor(Date.now() / 1000)))
            : 60 * 60,
          ...(relayGrant && { relayGrant }),
          ...(!relayGrant && lane.deviceSessionId ? { deviceSessionId: lane.deviceSessionId } : {}),
        })
      : scoped.token;
  const url = `${workerUrl}/api/user/${subscriptionOnly ? 'web-subscription-ticket' : 'web-ticket'}`;

  let response: Response;
  try {
    // Bounded: a worker that never answers rejects inside the budget with
    // `ServiceFetchTimeoutError`, which the catch below maps to
    // SERVICE_UNAVAILABLE exactly as any other transport failure. The budget
    // may already be partly spent by the authorization read before the mint.
    response = await fetchWithinBudget(
      url,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        ...(signal ? { signal, redirect: 'error' as const } : {}),
      },
      { budgetMs: Math.max(0, remainingBudgetMs()) }
    );
  } catch (error) {
    if (error instanceof ServiceFetchTimeoutError) logUpstreamTimeout(error, 'web_ticket');
    throw new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Session ingest is unavailable',
      cause: error,
    });
  }

  if (!response.ok) {
    // The mint reports a retryable condition with 503: the Durable Object hop
    // was unavailable or outlived its budget inside the worker, so a retry can
    // still mint. Keep that retryability instead of flattening it into a
    // gateway error the client would treat as final.
    //
    // Neither branch reads the body, and the status line alone decides the
    // answer, so the body is released instead of read: minting is a mutation a
    // session open retries, so every attempt against a stuck worker must not
    // pin another connection.
    await response.body?.cancel().catch(() => undefined);
    if (response.status === 503 || response.status === 504) {
      console.warn({
        event: 'active_sessions_web_ticket_unavailable',
        stage: 'upstream_response',
        status: response.status,
      });
      throw new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Session ingest is unavailable',
      });
    }
    if (binding && (response.status === 401 || response.status === 403)) {
      throw new TRPCError({
        code: response.status === 401 ? 'UNAUTHORIZED' : 'FORBIDDEN',
        message: 'Session ingest refused the browser relay grant',
      });
    }
    throw new TRPCError({
      code: 'BAD_GATEWAY',
      message: `Session ingest failed to mint a ticket (status ${response.status})`,
    });
  }

  let raw: unknown;
  try {
    raw = await readJsonWithinBudget(response, remainingBudgetMs(), budgetMs);
  } catch (error) {
    if (error instanceof ServiceFetchTimeoutError) logUpstreamTimeout(error, 'web_ticket');
    throw bodyReadFailureError(error, 'Invalid ticket response from session ingest');
  }
  const parsed = webTicketResponseSchema.safeParse(raw);
  if (!parsed.success) {
    throw new TRPCError({
      code: 'BAD_GATEWAY',
      message: 'Invalid ticket response from session ingest',
      cause: parsed.error,
    });
  }
  const { ticket, expiresAt, scope, sid } = parsed.data;
  if (binding !== null) {
    if (
      scope !== 'account' ||
      sid !== binding.sid ||
      expiresAt > binding.exp ||
      expiresAt <= Math.floor(Date.now() / 1000)
    ) {
      throw new TRPCError({
        code: 'BAD_GATEWAY',
        message: 'Invalid ticket binding from session ingest',
      });
    }
    return { token: ticket, expiresAt, scope, sid };
  }
  return { token: ticket, expiresAt };
}

function staleBrowserSession(): TRPCError {
  return new TRPCError({ code: 'UNAUTHORIZED', message: 'Browser session is no longer current' });
}

function instancesReadUnavailable(): TRPCError {
  return new TRPCError({
    code: 'SERVICE_UNAVAILABLE',
    message: 'Session ingest is unavailable',
  });
}

/**
 * One line per retryable active-session credential mint: the step that refused and its
 * reason. It reuses the `type` the cliSessionsV2 credential failures write, so one query
 * counts every flow, and names this flow in `operation`. No user, session, cookie, claim
 * or token value is read, so the line stays countable in Axiom.
 */
function countMintCredentialFailure(reason: string, retryAfterSeconds: number | null): void {
  try {
    console.log(
      JSON.stringify({
        type: 'session_ingest_credential_unavailable',
        operation: 'active_sessions',
        stage: 'mint',
        reason,
        ...(retryAfterSeconds === null ? {} : { retryAfterSeconds }),
      })
    );
  } catch {
    // Logging must never throw into the request path.
  }
}

/**
 * A mint answer a retry may resolve: a rate limit, an outage, a timeout or a network
 * fault. The typed answer keeps the issuer's `Retry-After`, and the shared `beforeSend`
 * drops the confirmed rate limit. An unexplained 503, a timeout and a network fault keep
 * reporting, exactly as the cliSessionsV2 credential answers them.
 */
function retryableMint(
  reason: string,
  retryAfterSeconds: number | null
): SessionIngestCredentialUnavailableError {
  countMintCredentialFailure(reason, retryAfterSeconds);
  return new SessionIngestCredentialUnavailableError('mint', reason, retryAfterSeconds);
}

type SessionIngestBrowserContext = {
  user: { id: string };
  headersList?: Headers;
  webSessionId?: string;
  utsBrowserSession?: RequestSessionMintSession;
};

type OrganizationSsoContext = {
  userBearerFamily?: 'uts';
  utsInteractiveSso?: { amr: readonly string[] | undefined; ssoOrganizationId?: string };
  signedOrganizationId?: string;
  browserSso?: { ssoOrganizationId?: string; workosOrganizationId?: string };
};

/**
 * Checks organization membership and live SSO policy concurrently. Membership is
 * awaited first so a denied caller answers with the membership error without
 * waiting on SSO; the settled SSO rejection is rethrown only after membership
 * succeeds, and settling it avoids unhandled rejections.
 */
async function assertMemberOrganizationAccessAndSso(
  ctx: { user: { id: string } } & OrganizationSsoContext,
  organizationId: string,
  ssoContext: Parameters<typeof assertOrganizationSso>[0] = failClosedOrganizationSsoContext(ctx)
): Promise<void> {
  const ssoSettled = settle(assertOrganizationSso(ssoContext, organizationId));
  await ensureMemberOrganizationAccess(ctx.user, organizationId);
  const sso = await ssoSettled;
  if (!sso.ok) throw sso.error;
}

/**
 * Non-UTS credentials without verified browser-session SSO provenance (legacy
 * bearer tokens and cookies without `webSessionId`) still answer to an
 * organization's live SSO policy; an empty `browserSso` makes them fail closed
 * instead of letting `assertOrganizationSso` skip the policy read. UTS
 * credentials keep their existing bearer-specific provenance rules.
 */
function failClosedOrganizationSsoContext<T extends OrganizationSsoContext>(ctx: T): T {
  if (ctx.userBearerFamily === 'uts') return personalUtsBearerSsoContext(ctx);
  if (ctx.browserSso !== undefined) return ctx;
  return { ...ctx, browserSso: {} };
}

type ActiveSessionsReadInput = Omit<ListActiveSessionsInput, 'hostedCandidatesGate'>;

type ActiveSessionsRead = {
  read: Promise<{ sessions: ActiveSession[] }>;
  allowHosted: () => void;
  deny: () => void;
};

/**
 * Starts a user-scoped active-sessions read beside an organization access check.
 * Only the Postgres and session-ingest reads overlap; Session Sync's tenant DO
 * waits for `allowHosted`, and `deny` aborts and discards the speculative read.
 */
function startActiveSessionsRead(input: ActiveSessionsReadInput): ActiveSessionsRead {
  const abort = new AbortController();
  const signal =
    input.signal === undefined ? abort.signal : AbortSignal.any([input.signal, abort.signal]);
  const hostedCandidatesGate = Promise.withResolvers<boolean>();
  const read = (async () =>
    listActiveSessions({
      ...input,
      signal,
      hostedCandidatesGate: hostedCandidatesGate.promise,
    }))();
  void read.catch(() => undefined);
  return {
    read,
    allowHosted: () => hostedCandidatesGate.resolve(true),
    deny: () => {
      abort.abort();
      hostedCandidatesGate.resolve(false);
    },
  };
}

/**
 * Runs the read-only active-sessions lookup while the organization access check
 * settles, then lets the access error win on denial without waiting for the
 * speculative read.
 */
async function listActiveSessionsWithAccessCheck(
  accessCheck: () => Promise<unknown>,
  input: ActiveSessionsReadInput
): Promise<{ sessions: ActiveSession[] }> {
  const speculative = startActiveSessionsRead(input);
  try {
    await accessCheck();
  } catch (error) {
    speculative.deny();
    throw error;
  }
  speculative.allowHosted();
  return await speculative.read;
}

function organizationSsoProof(ctx: OrganizationSsoContext): SsoProof {
  if (ctx.userBearerFamily === 'uts') {
    // A UTS bearer never borrows browser-session proof; only an interactive UTS
    // bearer carries SSO provenance, and its absence is no proof at all.
    if (ctx.utsInteractiveSso === undefined) return NO_SSO_PROOF;
    return interactiveSsoProof({
      amr: ctx.utsInteractiveSso.amr,
      tokenOrganizationId: ctx.signedOrganizationId,
      workosOrganizationId: ctx.utsInteractiveSso.ssoOrganizationId,
    });
  }
  if (ctx.browserSso !== undefined) {
    return browserSsoProof({
      kiloSourceOrganizationId: ctx.browserSso.ssoOrganizationId,
      workosOrganizationId: ctx.browserSso.workosOrganizationId,
    });
  }
  return NO_SSO_PROOF;
}

const ORGANIZATION_SSO_UNAVAILABLE_MESSAGE = 'Organization SSO policy is unavailable';

function organizationSsoUnavailable(cause?: unknown): TRPCError {
  return new TRPCError({
    code: 'SERVICE_UNAVAILABLE',
    message: ORGANIZATION_SSO_UNAVAILABLE_MESSAGE,
    ...(cause === undefined ? {} : { cause }),
  });
}

async function resolveSsoPolicies(
  organizationIds: readonly string[]
): Promise<Map<string, EffectiveOrganizationSsoPolicy>> {
  const canonicalIds = [...new Set(organizationIds.map(id => id.toLowerCase()))];
  if (canonicalIds.length === 0) return new Map<string, EffectiveOrganizationSsoPolicy>();
  try {
    return await resolveEffectiveOrganizationSsoPolicies(canonicalIds);
  } catch {
    throw organizationSsoUnavailable();
  }
}

/**
 * Runs one SSO authorization read inside the caller's remaining budget. A
 * Postgres read cannot be cancelled, but the race settles when the budget
 * expires so the procedure answers with the retryable SSO error instead of
 * outliving its window.
 */
async function withSsoDeadline<T>(
  deadlineAt: number | undefined,
  read: () => Promise<T>
): Promise<T> {
  if (deadlineAt === undefined) return read();
  const remainingMs = deadlineAt - Date.now();
  if (remainingMs <= 0) throw organizationSsoUnavailable();
  try {
    return await withinBudget(read(), remainingMs);
  } catch (error) {
    if (error instanceof ServiceFetchTimeoutError) throw organizationSsoUnavailable(error);
    throw error;
  }
}

/**
 * The upstream budget capped by what remains of a mobile caller's procedure
 * window: authorization reads, a mint and the Worker fetch share it.
 */
function sharedUpstreamBudgetMs(clock: {
  controlPlaneStartedAt?: number;
  trpcPath?: string;
}): number {
  const mobileReadBudgetMs = controlPlaneReadBudgetMs(clock);
  return Math.max(
    0,
    Math.floor(
      mobileReadBudgetMs === null
        ? CONTROL_PLANE_UPSTREAM_BUDGET_MS
        : Math.min(CONTROL_PLANE_UPSTREAM_BUDGET_MS, mobileReadBudgetMs)
    )
  );
}

function organizationSsoRequired(): TRPCError {
  return new TRPCError({
    code: 'FORBIDDEN',
    message: 'This organization requires SSO sign-in',
  });
}

type AccountWideOrganizationSso = {
  organizationIds: string[];
  policies: Map<string, EffectiveOrganizationSsoPolicy>;
};

/**
 * Enforces every effective organization's live SSO policy for an account-wide
 * operation: no Session Ingest credential is minted or used when any
 * organization the caller belongs to (directly or through a parent) requires
 * SSO or has a misconfigured policy that the credential's SSO provenance does
 * not satisfy. Returns the membership organization ids and the resolved policy
 * map so a caller that also filters per-session organizations reuses them
 * instead of resolving them a second time.
 */
async function assertAccountWideOrganizationSso(
  ctx: OrganizationSsoContext & { user: { id: string } },
  deadlineAt?: number
): Promise<AccountWideOrganizationSso> {
  const accountWide = await withSsoDeadline<AccountWideOrganizationSso>(deadlineAt, async () => {
    let memberships: { organizationId: string }[];
    try {
      memberships = await loadEffectiveMembershipRowsForUser(ctx.user.id);
    } catch {
      throw organizationSsoUnavailable();
    }
    const organizationIds = [...new Set(memberships.map(row => row.organizationId))];
    // A caller with no organization membership needs no policy read at all.
    if (organizationIds.length === 0) {
      return { organizationIds, policies: new Map<string, EffectiveOrganizationSsoPolicy>() };
    }
    return { organizationIds, policies: await resolveSsoPolicies(organizationIds) };
  });
  const proof = organizationSsoProof(ctx);
  // Iterate the membership ids, not the policy map's keys: an organization
  // omitted from the map must fail closed instead of being skipped.
  for (const organizationId of accountWide.organizationIds) {
    const policy = accountWide.policies.get(organizationId.toLowerCase());
    if (policy === undefined || !admitsSsoPolicy(policy, proof)) {
      throw organizationSsoRequired();
    }
  }
  return accountWide;
}

/**
 * Filters rows from an unfiltered active-session list against each referenced
 * organization's live SSO policy. Personal rows stay untouched. Unenriched
 * heartbeat rows carry no organization attribution, so they fail closed
 * whenever the caller belongs to an organization whose SSO policy their
 * credential does not satisfy.
 */
async function filterActiveSessionsByOrganizationSso(
  ctx: OrganizationSsoContext & { user: { id: string } },
  sessions: ActiveSession[],
  deadlineAt?: number
): Promise<ActiveSession[]> {
  if (sessions.length === 0) return sessions;
  let policies: Map<string, EffectiveOrganizationSsoPolicy> | null = null;
  if (sessions.some(session => session.organizationId === undefined)) {
    ({ policies } = await assertAccountWideOrganizationSso(ctx, deadlineAt));
  }
  const organizationIds = [
    ...new Set(
      sessions
        .map(session => session.organizationId)
        .filter((organizationId): organizationId is string => typeof organizationId === 'string')
        .map(organizationId => organizationId.toLowerCase())
    ),
  ];
  if (organizationIds.length === 0) return sessions;
  // Reuse the account-wide membership policies; resolve only organizations the
  // membership read did not already cover.
  const missingOrganizationIds = organizationIds.filter(
    organizationId => policies?.has(organizationId) !== true
  );
  if (missingOrganizationIds.length > 0) {
    const resolved = await withSsoDeadline(deadlineAt, () =>
      resolveSsoPolicies(missingOrganizationIds)
    );
    if (policies === null) {
      policies = resolved;
    } else {
      for (const [organizationId, policy] of resolved) policies.set(organizationId, policy);
    }
  }
  const resolvedPolicies = policies ?? new Map<string, EffectiveOrganizationSsoPolicy>();
  const proof = organizationSsoProof(ctx);
  return sessions.filter(session => {
    if (typeof session.organizationId !== 'string') return true;
    const policy = resolvedPolicies.get(session.organizationId.toLowerCase());
    return policy !== undefined && admitsSsoPolicy(policy, proof);
  });
}

/** Mints a relay or tenant-roster scope from the current revocable browser session. */
async function mintSessionIngestBrowserToken(
  ctx: SessionIngestBrowserContext,
  scope:
    | typeof SESSION_INGEST_INSTANCES_READ_SCOPE
    | typeof SESSION_INGEST_LIVE_CONNECT_SCOPE
    | typeof SESSION_INGEST_ACTIVE_SESSIONS_READ_SCOPE
    | typeof SESSION_INGEST_LIVE_COMMAND_SCOPE,
  signal: AbortSignal,
  organizationId: string | null = null
): Promise<{ token: string; sid: string; exp: number }> {
  // `existing`: a live session can still be served, and minted for, while new issuance is off.
  const setup = existingBrowserSessionSetup();
  // The mint names its destination; the credential may only travel to the registered origin.
  if (
    setup === null ||
    SESSION_INGEST_WORKER_URL !== resourceOriginOf(setup.environment, SESSION_INGEST_AUDIENCE)
  ) {
    throw instancesReadUnavailable();
  }
  if (ctx.webSessionId === undefined || ctx.headersList?.has('authorization')) {
    throw staleBrowserSession();
  }
  const mint = await mintFromRequestSession({
    session: ctx.utsBrowserSession,
    userId: ctx.user.id,
    webSessionId: ctx.webSessionId,
    target:
      organizationId !== null &&
      (scope === SESSION_INGEST_ACTIVE_SESSIONS_READ_SCOPE ||
        scope === SESSION_INGEST_LIVE_COMMAND_SCOPE)
        ? { scope, org: organizationId }
        : { scope },
    signal,
    setup,
    requireSessionDeadline: true,
  });
  if (mint.kind === 'invalid_session') throw staleBrowserSession();
  if (mint.kind === 'retryable') {
    throw retryableMint(mint.reason ?? 'unavailable', mint.retryAfterSeconds);
  }
  if (mint.kind === 'refused') {
    if (mint.reason === 'denied') {
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Session Ingest browser scope denied' });
    }
    if (mint.rejectedClaim !== undefined) {
      throw new TRPCError({ code: 'BAD_GATEWAY', message: 'Invalid Session Ingest browser token' });
    }
    if (
      mint.reason === 'invalid_request' ||
      mint.detail === 'malformed_response' ||
      mint.detail === 'refused'
    ) {
      throw new TRPCError({ code: 'BAD_GATEWAY', message: 'Session Ingest browser mint refused' });
    }
    throw instancesReadUnavailable();
  }
  return { token: mint.token, sid: ctx.webSessionId, exp: mint.claims.exp };
}

async function mintRelayTicket(
  ctx: SessionIngestBrowserContext & {
    interactiveUtsBrowser?: boolean;
    deviceSessionId?: string;
    userBearerFamily?: 'uts';
    utsInteractiveSso?: { amr: readonly string[] | undefined; ssoOrganizationId?: string };
    browserSso?: { ssoOrganizationId?: string; workosOrganizationId?: string };
    utsVerifiedScope?: string;
    utsGrant?: { sid: string; issuedAt: number; expiresAt: number; kid?: string };
    signedOrganizationId?: string;
    utsSignedOrganizationId?: string;
    utsPersonalScopeOnly?: true;
    controlPlaneStartedAt?: number;
    trpcPath?: string;
  }
) {
  assertSignedOrganizationScope(ctx, undefined);
  // One upstream budget covers the account-wide SSO authorization and the mint
  // it guards, so a slow authorization read cannot add a second window.
  const budgetMs = sharedUpstreamBudgetMs(ctx);
  const budgetStartedAt = Date.now();
  await assertAccountWideOrganizationSso(ctx, budgetStartedAt + budgetMs);
  // A verified UTS user bearer's grant travels with the mint, for both ticket kinds. A UTS
  // bearer without a grant is refused here: it never falls back to an unbound legacy ticket.
  // The relay claim carries only the grant's revocation fields; the wider caller context also
  // names `authenticatedAt`, which the strict relay claim does not admit.
  const relayGrant =
    ctx.utsGrant === undefined
      ? undefined
      : {
          sid: ctx.utsGrant.sid,
          issuedAt: ctx.utsGrant.issuedAt,
          expiresAt: ctx.utsGrant.expiresAt,
          ...(ctx.utsGrant.kid !== undefined && { kid: ctx.utsGrant.kid }),
        };
  if (ctx.userBearerFamily === 'uts' && relayGrant === undefined) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'A relay ticket needs a revocable grant' });
  }
  // A read-only UTS caller gets a ticket whose socket may subscribe but never command.
  const budget = { budgetStartedAt, budgetMs };
  if (ctx.utsVerifiedScope === KILO_API_UTS_SCOPES.cloudAgentSessionsRead) {
    return mintWebTicket(ctx.user.id, { subscriptionOnly: true, relayGrant, ...budget });
  }
  const selected = ctx.interactiveUtsBrowser;
  return mintWebTicket(
    ctx.user.id,
    selected
      ? { browser: ctx, ...budget }
      : { relayGrant, deviceSessionId: ctx.deviceSessionId, ...budget }
  );
}

const scopedRosterSessionSchema = z.object({
  sessionId: z.string().min(1),
  organizationId: z.uuid().nullable(),
  title: z.string().nullable(),
  connectionId: z.uuid(),
  fence: z.uuid(),
  worktreeId: z.string().nullable(),
  status: z.string().nullable(),
  lastActivityAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  parentSessionId: z.string().nullable(),
  createdOnPlatform: z.string().nullable(),
  leaseExpiresAt: z.string().min(1),
});

const scopedRosterResponseSchema = z.object({ sessions: z.array(scopedRosterSessionSchema) });

type ScopedRosterResponse = z.infer<typeof scopedRosterResponseSchema>;

/**
 * Read one exact tenant's live roster. Requires an interactive UTS browser
 * session: there is no legacy or account-wide fallback once the scoped read is
 * selected, so a personal or organization answer can never silently widen.
 */
async function listScopedRoster(
  ctx: SessionIngestBrowserContext & { interactiveUtsBrowser?: true },
  organizationId: string | null,
  signal: AbortSignal
): Promise<ScopedRosterResponse> {
  if (ctx.interactiveUtsBrowser !== true) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Scoped roster is unavailable',
    });
  }
  const { token } = await mintSessionIngestBrowserToken(
    ctx,
    SESSION_INGEST_ACTIVE_SESSIONS_READ_SCOPE,
    signal,
    organizationId
  );
  const url = new URL(`${SESSION_INGEST_WORKER_URL}/api/sessions/active/scoped`);
  if (organizationId !== null) url.searchParams.set('organizationId', organizationId);

  let response: Response;
  try {
    response = await fetchWithinBudget(
      url.toString(),
      {
        headers: { Authorization: `Bearer ${token}` },
        signal,
        redirect: 'error',
      },
      { budgetMs: CONTROL_PLANE_UPSTREAM_BUDGET_MS }
    );
  } catch (error) {
    if (error instanceof ServiceFetchTimeoutError) logUpstreamTimeout(error, 'instances');
    throw new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Session ingest is unavailable',
      cause: error,
    });
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    if (response.status === 503 || response.status === 504) {
      throw new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Session ingest is unavailable',
      });
    }
    throw new TRPCError({
      code: 'BAD_GATEWAY',
      message: `Session ingest worker returned ${response.status}`,
    });
  }

  let raw: unknown;
  try {
    raw = await readJsonWithinBudget(
      response,
      CONTROL_PLANE_UPSTREAM_BUDGET_MS,
      CONTROL_PLANE_UPSTREAM_BUDGET_MS
    );
  } catch (error) {
    throw bodyReadFailureError(error, 'Invalid scoped roster response from session ingest');
  }
  const parsed = scopedRosterResponseSchema.safeParse(raw);
  if (!parsed.success) {
    throw new TRPCError({
      code: 'BAD_GATEWAY',
      message: 'Invalid scoped roster response from session ingest',
      cause: parsed.error,
    });
  }
  return parsed.data;
}

export const activeSessionsRouter = createTRPCRouter({
  /**
   * Mint a web ticket. This is the path forward: minting is not idempotent,
   * so it belongs on a mutation.
   */
  createWebTicket: baseProcedure
    .meta({
      uts: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
      utsAlternate: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
    })
    .mutation(({ ctx }) => mintRelayTicket(ctx)),

  /**
   * Compatibility query for installed clients that still call it. Superseded by
   * `createWebTicket`, but a query-shaped call to a mutation answers 405 and fails the whole
   * batch, so the query stays until those builds are retired.
   */
  getToken: baseProcedure.query(({ ctx }) => mintRelayTicket(ctx)),

  list: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsRead, utsOrganizationBound: true })
    .input(listInputSchema)
    .query(async ({ ctx, input, signal }): Promise<{ sessions: ActiveSession[] }> => {
      const requestedOrganizationId = input?.organizationId;
      const includeCloudAgentSessions = input?.includeCloudAgentSessions === true;
      const signedOrganizationId = ctx.signedOrganizationId ?? ctx.utsSignedOrganizationId;
      // A tenant-bound credential never reads a personal or foreign context.
      if (signedOrganizationId !== undefined) {
        if (requestedOrganizationId === null) {
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: 'Organization does not match the credential',
          });
        }
        if (requestedOrganizationId !== undefined) {
          assertSignedOrganizationTarget(ctx, requestedOrganizationId);
        }
      }
      // `undefined` asks for the account-wide roster. A tenant-bound credential
      // has no account-wide read, so an omitted context resolves to its own
      // organization; the membership and SSO checks below then apply to it.
      // The same organization may arrive in either UUID case: one canonical
      // spelling drives every check and read below, so a spelled-up id matches
      // the lowercase ids the roster and the access rows carry.
      const scopedOrganizationId =
        requestedOrganizationId === undefined ? signedOrganizationId : requestedOrganizationId;
      const organizationId =
        typeof scopedOrganizationId === 'string'
          ? scopedOrganizationId.toLowerCase()
          : scopedOrganizationId;
      // A mobile caller's procedure window may already be partly spent; the
      // roster read may not end after it, even though its own 4.5 s is newer.
      const readBudgetMs = controlPlaneReadBudgetMs(ctx);
      const deadlineAt = readBudgetMs === null ? undefined : Date.now() + readBudgetMs;
      // A native UTS bearer reads only a roster it is entitled to: its personal
      // one, its signed organization's by default, or an explicitly requested
      // organization's after a live membership check. An interactive UTS
      // browser reads the scoped roster.
      if (ctx.userBearerFamily === 'uts' && ctx.interactiveUtsBrowser !== true) {
        const listInput = {
          userId: ctx.user.id,
          organizationId: organizationId ?? null,
          includeCloudAgentSessions,
          signal,
          ...(deadlineAt === undefined ? {} : { deadlineAt }),
        };
        if (typeof organizationId === 'string') {
          // Only a personal token is gated to the mobile app: a tenant-bound
          // token may name only its own organization (asserted here), so its
          // read never widens and the client gate does not apply.
          if (
            signedOrganizationId === undefined &&
            ctx.userBearerClientId !== KILO_MOBILE_CLIENT_ID
          ) {
            throw new TRPCError({ code: 'FORBIDDEN', message: 'Session access denied' });
          }
          assertSignedOrganizationTarget(ctx, organizationId);
          const targetOrganizationId = organizationId;
          // A personal token proves SSO only through the interactive sign-in it
          // carries; without one it never reads a roster that requires SSO.
          return listActiveSessionsWithAccessCheck(
            () =>
              assertMemberOrganizationAccessAndSso(
                ctx,
                targetOrganizationId,
                personalUtsBearerSsoContext(ctx)
              ),
            listInput
          );
        }
        return listActiveSessions(listInput);
      }
      if (ctx.interactiveUtsBrowser === true) {
        // An omitted organization on an interactive UTS browser read is the
        // caller's personal scope, never the account-wide roster. Merge the
        // tenant-scoped roster with the exact-tenant UserConnectionDO/cloud
        // list so VS Code and CLI hosts that still connect to `/api/user/cli`
        // remain visible while scoped-roster rows keep precedence (and their
        // interrupt fence) on ID collision.
        const rosterOrganizationId = organizationId ?? null;
        const listInput = {
          userId: ctx.user.id,
          organizationId: rosterOrganizationId,
          includeCloudAgentSessions,
          signal,
          ...(deadlineAt === undefined ? {} : { deadlineAt }),
        };
        let scopedResult: ScopedRosterResponse;
        let legacyOutcome:
          | { ok: true; value: { sessions: ActiveSession[] } }
          | { ok: false; error: unknown };
        if (rosterOrganizationId === null) {
          [scopedResult, legacyOutcome] = await Promise.all([
            listScopedRoster(
              ctx,
              rosterOrganizationId,
              AbortSignal.timeout(CONTROL_PLANE_UPSTREAM_BUDGET_MS)
            ),
            listActiveSessions(listInput).then(
              value => ({ ok: true as const, value }),
              error => ({ ok: false as const, error })
            ),
          ]);
        } else {
          assertSignedOrganizationTarget(ctx, rosterOrganizationId);
          const speculative = startActiveSessionsRead(listInput);
          try {
            await assertMemberOrganizationAccessAndSso(ctx, rosterOrganizationId);
          } catch (error) {
            speculative.deny();
            throw error;
          }
          speculative.allowHosted();
          [scopedResult, legacyOutcome] = await Promise.all([
            listScopedRoster(
              ctx,
              rosterOrganizationId,
              AbortSignal.timeout(CONTROL_PLANE_UPSTREAM_BUDGET_MS)
            ),
            speculative.read.then(
              value => ({ ok: true as const, value }),
              error => ({ ok: false as const, error })
            ),
          ]);
        }
        const scopedSessions: ActiveSession[] = scopedResult.sessions
          .filter(row => row.parentSessionId === null)
          .map(row => ({
            id: row.sessionId,
            organizationId: row.organizationId,
            title: row.title ?? 'Untitled session',
            status: row.status ?? 'idle',
            connectionId: row.connectionId,
            scopedRosterWorktreeId: row.worktreeId,
            scopedRosterFence: row.fence,
            createdOnPlatform: row.createdOnPlatform ?? undefined,
            lastActivityAt: row.lastActivityAt ?? undefined,
            createdAt: row.createdAt,
            updatedAt: row.updatedAt,
          }));
        if (!legacyOutcome.ok) {
          if (scopedSessions.length > 0) {
            console.warn({
              event: 'active_sessions_legacy_merge_failed',
              scopedCount: scopedSessions.length,
              errorClass:
                legacyOutcome.error instanceof Error ? legacyOutcome.error.name : 'UnknownError',
            });
            return { sessions: scopedSessions };
          }
          if (
            legacyOutcome.error instanceof TRPCError &&
            legacyOutcome.error.code === 'SERVICE_UNAVAILABLE'
          ) {
            throw legacyOutcome.error;
          }
          // Scoped UTS polling treats non-SERVICE_UNAVAILABLE errors as a terminal refusal that
          // stops polling; keep transient legacy merge/DB errors retryable instead.
          throw new TRPCError({
            code: 'SERVICE_UNAVAILABLE',
            message: 'Active sessions are temporarily unavailable',
            cause: legacyOutcome.error,
          });
        }
        const scopedIds = new Set(scopedSessions.map(s => s.id));
        return {
          sessions: [
            ...scopedSessions,
            ...legacyOutcome.value.sessions.filter(session => !scopedIds.has(session.id)),
          ],
        };
      }
      if (typeof organizationId === 'string') {
        assertSignedOrganizationTarget(ctx, organizationId);
        return listActiveSessionsWithAccessCheck(
          () => ensureOrganizationAccess(failClosedOrganizationSsoContext(ctx), organizationId),
          {
            userId: ctx.user.id,
            organizationId,
            includeCloudAgentSessions,
            signal,
            ...(deadlineAt === undefined ? {} : { deadlineAt }),
          }
        );
      }
      // Keep the filtering read inside the caller's remaining read window.
      const ssoDeadlineAt = deadlineAt ?? Date.now() + sharedUpstreamBudgetMs(ctx);
      const result = await listActiveSessions({
        userId: ctx.user.id,
        organizationId,
        includeCloudAgentSessions,
        signal,
        ...(deadlineAt === undefined ? {} : { deadlineAt }),
      });
      if (organizationId !== undefined) return result;
      return {
        sessions: await filterActiveSessionsByOrganizationSso(ctx, result.sessions, ssoDeadlineAt),
      };
    }),

  /** Foreground JS consumers use normal user auth; native background reads use the dedicated widget route. */
  widgetSnapshot: baseProcedure
    .input(z.object({ organizationId: z.uuid().nullable() }))
    .output(homeWidgetResponseSchema)
    .query(async ({ ctx, input }) => {
      // A personal widget never uses the platform-admin elevation path and
      // never accepts a support grant. The credential's signed organization
      // decides first, including refusing a null target from an
      // organization-bound credential before any data read.
      assertSignedOrganizationScope(ctx, input.organizationId);
      if (input.organizationId !== null) {
        await assertMemberOrganizationAccessAndSso(ctx, input.organizationId);
      }
      return buildHomeWidgetResponseForUser({
        userId: ctx.user.id,
        organizationId: input.organizationId,
      });
    }),

  widgetCredential: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.homeWidgetUse })
    .input(z.object({ organizationId: z.uuid().nullable() }))
    .output(z.object({ token: z.string().min(1), expiresAt: z.number().int().positive() }))
    .query(({ ctx, input }) =>
      issueHomeWidgetCredential(ctx.user, input.organizationId, ctx.headersList)
    ),

  /**
   * Live snapshot of every `kilo remote` instance currently connected for the
   * authenticated user.
   *
   * Both this and `list` report a failed session-ingest read as
   * `SERVICE_UNAVAILABLE`: neither returns a bare empty list, which reads as
   * "nothing runs". This procedure classifies failures exactly like
   * `mintWebTicket` — transport failure or 503/504 stays retryable as
   * `SERVICE_UNAVAILABLE`, any other non-2xx or malformed body is
   * `BAD_GATEWAY`. A missing worker URL is `PRECONDITION_FAILED` and therefore
   * terminal, like `mintWebTicket`. The companion `getToken` call is owned by
   * C2.
   *
   * With a UTS browser session, this sends an account-wide `session-ingest:instances.read`
   * token minted from that live session instead of the HS256 internal-service token. A refusal
   * of that mint is final and never falls back to the legacy token. Every other caller keeps the
   * legacy token.
   */
  listInstances: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsRead })
    .query(async ({ ctx }) => {
      assertSignedOrganizationScope(ctx, undefined);
      const utsArm = ctx.interactiveUtsBrowser === true;
      // One budget covers the authorization work, the Worker fetch and the body read: a slow
      // authorization read or mint must not add a second upstream window to the poll, and a
      // mobile caller's remaining procedure window caps the same budget.
      const budgetMs = sharedUpstreamBudgetMs(ctx);
      const startedAt = Date.now();
      const budgetSignal = AbortSignal.timeout(budgetMs);
      // What is left of the one budget: a worker that stalls mid-body cannot hold the poll open.
      const remainingBudgetMs = () => budgetMs - (Date.now() - startedAt);
      await assertAccountWideOrganizationSso(ctx, startedAt + budgetMs);
      const workerUrl = sessionIngestWorkerUrl();
      const token = utsArm
        ? (
            await mintSessionIngestBrowserToken(
              ctx,
              SESSION_INGEST_INSTANCES_READ_SCOPE,
              budgetSignal
            )
          ).token
        : await generateBoundedInternalServiceToken(ctx.user.id, {
            audience: SESSION_INGEST_AUDIENCE,
            expiresIn: 60 * 60,
          });
      const url = `${workerUrl}/api/instances/active`;

      let response: Response;
      try {
        response = await fetchWithinBudget(
          url,
          {
            headers: { Authorization: `Bearer ${token}` },
            signal: budgetSignal,
            ...(utsArm ? { redirect: 'error' as const } : {}),
          },
          { budgetMs: Math.max(0, remainingBudgetMs()) }
        );
      } catch (error) {
        // A worker that cannot be reached, or outlives the budget, is retryable:
        // the caller retries this code instead of treating it as a final fault.
        if (error instanceof ServiceFetchTimeoutError) logUpstreamTimeout(error, 'instances');
        else console.warn('[active-sessions.instances] fetch error:', error);
        throw new TRPCError({
          code: 'SERVICE_UNAVAILABLE',
          message: 'Session ingest is unavailable',
          cause: error,
        });
      }

      if (!response.ok) {
        if (response.status === 503 || response.status === 504) {
          // The worker reports a retryable condition with 503/504, and that is
          // already known from the status line. Answer it before touching the
          // body: a worker that sends the status and then stalls the body must
          // not hold the poll for the rest of the budget to report an error the
          // code already knows. Keep it retryable instead of flattening it into a
          // gateway error the client would treat as final.
          //
          // The body is never read, so it is released here: an unread body must
          // not stay checked out on a polled query, where every poll against a
          // stuck worker would pin another connection.
          await response.body?.cancel().catch(() => undefined);
          console.warn(
            `[active-sessions.instances] non-2xx: ${response.status} ${response.statusText}`
          );
          throw new TRPCError({
            code: 'SERVICE_UNAVAILABLE',
            message: 'Session ingest is unavailable',
          });
        }
        // Every other non-2xx is unclassified text. Read a bounded excerpt of it
        // inside what the headers left of the budget — never the whole payload on
        // a polled procedure — and report the failure as a bad gateway.
        let excerpt: string | null = null;
        try {
          // The cap is the excerpt length itself, so a long error page is neither
          // buffered to its end nor sliced after the fact.
          const text = await readTextWithinBudget(
            response,
            remainingBudgetMs(),
            CONTROL_PLANE_UPSTREAM_BUDGET_MS,
            INSTANCE_ERROR_LOG_EXCERPT_CHARS
          );
          // The first INSTANCE_ERROR_LOG_EXCERPT_CHARS characters of the upstream
          // error body, whatever its content type.
          excerpt = text;
        } catch {
          // A body that outlives the budget adds no note; the status below is the
          // whole report.
        }
        console.warn(
          `[active-sessions.instances] non-2xx: ${response.status} ${response.statusText}`,
          ...(excerpt === null ? [] : [excerpt])
        );
        throw new TRPCError({
          code: 'BAD_GATEWAY',
          message: `Session ingest worker returned ${response.status}`,
        });
      }

      let raw: unknown;
      try {
        raw = await readJsonWithinBudget(
          response,
          remainingBudgetMs(),
          CONTROL_PLANE_UPSTREAM_BUDGET_MS
        );
      } catch (error) {
        // A stalled body is the same transport failure the fetch raises; a body
        // that arrived but is not JSON is a bad gateway answer.
        if (error instanceof ServiceFetchTimeoutError) logUpstreamTimeout(error, 'instances');
        else console.warn('[active-sessions.instances] body read failed:', error);
        throw bodyReadFailureError(error, 'Invalid instance response from session ingest');
      }
      const parsed = connectedInstancesResponseSchema.safeParse(raw);
      if (!parsed.success) {
        throw new TRPCError({
          code: 'BAD_GATEWAY',
          message: 'Invalid instance response from session ingest',
          cause: parsed.error,
        });
      }
      return parsed.data;
    }),

  /**
   * One exact tenant's live roster: personal when `organizationId` is null, or
   * the sessions of that organization. Only an interactive UTS browser session
   * may read it; there is no legacy or account-wide fallback, so a personal or
   * organization selection can never silently widen to the whole account.
   */
  scopedRoster: baseProcedure
    .input(z.object({ organizationId: z.string().uuid().nullable() }))
    .query(async ({ ctx, input }) => {
      if (input.organizationId !== null) {
        assertSignedOrganizationTarget(ctx, input.organizationId);
        await assertMemberOrganizationAccessAndSso(ctx, input.organizationId);
      }
      const budgetSignal = AbortSignal.timeout(CONTROL_PLANE_UPSTREAM_BUDGET_MS);
      return listScopedRoster(ctx, input.organizationId, budgetSignal);
    }),

  interruptScopedSession: baseProcedure
    .input(rosterSelectionSchema)
    .mutation(async ({ ctx, input }) => {
      if (ctx.interactiveUtsBrowser !== true) {
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: 'Scoped roster is unavailable',
        });
      }
      if (input.organizationId !== null) {
        assertSignedOrganizationTarget(ctx, input.organizationId);
        await assertMemberOrganizationAccessAndSso(ctx, input.organizationId);
      }
      const signal = AbortSignal.timeout(CONTROL_PLANE_UPSTREAM_BUDGET_MS);
      const { token } = await mintSessionIngestBrowserToken(
        ctx,
        SESSION_INGEST_LIVE_COMMAND_SCOPE,
        signal,
        input.organizationId
      );
      const root = `${sessionIngestWorkerUrl()}/api/sessions/active/scoped`;
      async function send(path: string, input: unknown): Promise<Response> {
        try {
          return await fetchWithinBudget(
            `${root}/${path}`,
            {
              method: 'POST',
              headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
              body: JSON.stringify(input),
              signal,
              redirect: 'error',
            },
            { budgetMs: CONTROL_PLANE_UPSTREAM_BUDGET_MS }
          );
        } catch (error) {
          if (error instanceof ServiceFetchTimeoutError) logUpstreamTimeout(error, 'instances');
          throw new TRPCError({
            code: 'SERVICE_UNAVAILABLE',
            message: 'Could not reach the live CLI session',
            cause: error,
          });
        }
      }
      async function expectStatus(response: Response, status: number): Promise<Response> {
        if (response.status === status) return response;
        await response.body?.cancel().catch(() => undefined);
        if (response.status === 409) {
          throw new TRPCError({ code: 'CONFLICT', message: 'This CLI session is no longer live' });
        }
        if (response.status === 403 || response.status === 401) {
          throw new TRPCError({ code: 'FORBIDDEN', message: 'Interrupt was not authorized' });
        }
        if (response.status === 504) {
          throw new TRPCError({
            code: 'TIMEOUT',
            message: 'The CLI did not confirm the interrupt',
          });
        }
        throw new TRPCError({
          code: 'SERVICE_UNAVAILABLE',
          message: 'Could not reach the live CLI session',
        });
      }
      let response = await send('interrupt', { ...input, command: 'interrupt' });
      if (response.status === 400) {
        // Pre-collapse session-ingest workers reject direct selection bodies. Keep the
        // two-step ticket flow as a fallback until every worker accepts the single request.
        await response.body?.cancel().catch(() => undefined);
        const minted = await expectStatus(
          await send('interrupt-ticket', { ...input, command: 'interrupt' }),
          201
        );
        let rawTicket: unknown;
        try {
          rawTicket = await readJsonWithinBudget(
            minted,
            CONTROL_PLANE_UPSTREAM_BUDGET_MS,
            CONTROL_PLANE_UPSTREAM_BUDGET_MS
          );
        } catch (error) {
          if (error instanceof ServiceFetchTimeoutError) logUpstreamTimeout(error, 'instances');
          throw bodyReadFailureError(error, 'Invalid interrupt ticket');
        }
        const ticket = z
          .object({ ticket: z.string().min(1).max(CONNECTION_TICKET_MAX_LENGTH) })
          .safeParse(rawTicket);
        if (!ticket.success)
          throw new TRPCError({ code: 'BAD_GATEWAY', message: 'Invalid interrupt ticket' });
        response = await send('interrupt', ticket.data);
      }
      await expectStatus(response, 204);
      return { interrupted: true };
    }),
});
