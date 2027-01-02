import { stsBrokerProof } from './secrets.js';
import { STS_WEBHOOK_AGENT_INGEST_RUNTIME_ADMISSION } from '@kilocode/sts-contracts';
import { fetchWithTimeout } from '@kilocode/worker-utils';
import { CONTROL_PLANE_SESSION_PREFIX } from '@kilocode/session-ingest-contracts';
import { TRPCError } from '@trpc/server';
import { decodeJwt } from 'jose';
import { z } from 'zod';
import {
  automationExecutionScope,
  AutomationRuntimeSourceSchema,
  automationWorkspaceId,
  readAutomationRuntimeSource,
  sameAutomationRun,
  UTS_AUTOMATION_RUNTIME_ADMISSION_PATH,
  UTS_AUTOMATION_RUNTIME_ADMISSION_SCOPE,
  UTS_BOT_RUNTIME_ISSUE_PATH,
  UTS_BOT_RUNTIME_ISSUE_SCOPE,
  BOT_WORK_GRANT_AUDIENCE,
  BotRuntimeLinkSchema,
  BotRuntimeSessionIdSchema,
  isBotSessionScope,
  parseBotSessionScope,
  UtsInstallationTargetSchema,
  type AutomationRepository,
  type AutomationRuntimeSource,
  type BotRuntimePlatform,
  DISCORD_RUN_STREAM_PATHS,
  discordStreamReference,
  discordStreamTarget,
  feedReaderSources,
  resourceOriginOf,
  KILO_GATEWAY_AUDIENCE,
  KILO_GATEWAY_INFERENCE_SCOPE,
  TokenExchangeResponseSchema,
  UTS_ENDPOINTS,
  UTS_REVIEW_SESSION_RESUME_SCOPE,
  UTS_REVIEW_SESSION_START_SCOPE,
  UTS_SECURITY_ANALYSIS_CONTROL_SCOPE,
} from '@kilocode/uts-contracts';
import { createVerifier, MAX_AUTHORIZATION_LENGTH, type Verifier } from '@kilocode/verify';
import { withTimeout } from '@kilocode/worker-utils';
import { runtimeAuthorizationMaximumLifetimeMs } from '@kilocode/worker-utils/runtime-authorization-contract';
import { readStsToken } from '@kilocode/worker-utils/sts-sender';
import { SECURITY_AGENT_PLATFORM } from '@kilocode/worker-utils/security-auto-analysis-policy';
import { WEB_PRODUCTION_ORIGINS } from '@kilocode/worker-utils/web-internal-credential';
import {
  runWithFeedAuthWaitUntil,
  userBearerFamily,
  utsEnvironmentOf,
} from '@kilocode/worker-uts-auth';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import type { Env } from './types.js';
import { cloudAgentFeedEnv } from './uts/feed-auth.js';
import { DEFAULT_BACKEND_URL } from './constants.js';
import {
  delegationCallerToken,
  readBoundedJson,
  renewRuntimeDelegation,
  revokeRuntimeDelegation,
} from './uts/runtime-delegation.js';

const workerAudience = BOT_WORK_GRANT_AUDIENCE;
const grantClaims = z.object({
  workflow_grant: z.literal(true),
  workflow_root: z.undefined().optional(),
  client_id: z.literal('kilo-web'),
  target: UtsInstallationTargetSchema,
  act: z.strictObject({ sub: z.literal('web') }),
  req: z.literal('web'),
  sid: z.uuid(),
  sub: z.string().min(1),
  org: z.uuid().optional(),
});
const grantBindingSchema = BotRuntimeLinkSchema;
type InstallationGrantBinding = z.infer<typeof grantBindingSchema>;
export type BotGrantBinding = InstallationGrantBinding | AutomationRuntimeSource;
export type BotWorkGrant = {
  binding: BotGrantBinding;
  platform: BotRuntimePlatform | typeof SECURITY_AGENT_PLATFORM | 'code-review' | 'webhook';
  token: string;
  launch?: { sessionId: z.infer<typeof BOT_SESSION_ID>; deadline: number };
};
export const BOT_SESSION_ID = BotRuntimeSessionIdSchema;
export const botReservationSchema = z.strictObject({
  binding: z.union([grantBindingSchema, AutomationRuntimeSourceSchema]),
  sessionId: BOT_SESSION_ID,
  deadline: z.number().int().positive(),
  kiloSessionId: z.string().min(1),
  initialMessageId: z.string().min(1),
  intentFingerprint: z.string().regex(/^[0-9a-f]{64}$/),
});
export type BotReservation = z.infer<typeof botReservationSchema>;
export const botLeaseSchema = z.strictObject({
  delegationId: z.uuid(),
  token: z.string().min(1),
  expiresAt: z.number().int().positive(),
  state: z.enum(['active', 'revoked']),
});
export type BotLease = z.infer<typeof botLeaseSchema>;

const verifiers = new WeakMap<ReturnType<typeof feedReaderSources>, Map<string, Verifier<false>>>();
function verifierFor(env: Env, audience: string): Verifier<false> {
  const environment = utsEnvironmentOf(env.ENVIRONMENT);
  if (!environment || !env.UTS_FEED) throw botDependencyUnavailable();
  const key = `${environment}:${audience}`;
  const sources = feedReaderSources(env.UTS_FEED, cloudAgentFeedEnv(env).feedAuth);
  let byAudience = verifiers.get(sources);
  if (byAudience === undefined) {
    byAudience = new Map();
    verifiers.set(sources, byAudience);
  }
  const cached = byAudience.get(key);
  if (cached) return cached;
  const resourceOrigin = resourceOriginOf(environment, audience);
  if (resourceOrigin === null) throw botDependencyUnavailable();
  const verifier = createVerifier({
    audience,
    environment,
    resourceMetadataUrl: `${resourceOrigin}/.well-known/oauth-protected-resource`,
    uts: {
      issuer: UTS_ENDPOINTS[environment].issuer,
      jwks: sources.jwks,
      bootstrap: sources.bootstrap,
      revocation: sources.feed,
      scopeRegistry: (aud, scope) => {
        const known =
          aud === KILO_GATEWAY_AUDIENCE
            ? scope === KILO_GATEWAY_INFERENCE_SCOPE
            : aud === workerAudience &&
              (isBotSessionScope(scope) || automationExecutionScope(scope) !== null);
        return known ? { requiresSession: true, patEligible: false } : null;
      },
    },
  });
  byAudience.set(key, verifier);
  return verifier;
}

export function botGrantDenied(): TRPCError {
  return new TRPCError({ code: 'FORBIDDEN', message: 'Bot work grant denied' });
}

export function botDependencyUnavailable(): TRPCError {
  return new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: 'Bot authorization unavailable' });
}

function cancelUnreadResponseBody(response: Response): void {
  try {
    // Best-effort teardown that must not change the authorization result or outlive the
    // bounded request: start the cancel but never wait on a source whose cancel() promise
    // does not settle.
    void response.body?.cancel().catch(() => undefined);
  } catch {
    // Body cancellation is best-effort teardown and must not change the authorization result.
  }
}

async function verifyLaunchClaims(
  env: Env,
  token: string,
  scope: string,
  ctx: SecretsExecutionContext | undefined
) {
  const verify = () =>
    verifierFor(env, workerAudience).verify(
      `Bearer ${token}`,
      { issuer: 'uts', scope, requiresSession: true },
      { waitUntil: promise => ctx?.waitUntil(promise) }
    );
  const result =
    ctx === undefined
      ? await verify()
      : await runWithFeedAuthWaitUntil(
          cloudAgentFeedEnv(env).feedAuth,
          promise => ctx.waitUntil(promise),
          verify
        );
  if (!result.ok) {
    if (result.status === 503) throw botDependencyUnavailable();
    throw botGrantDenied();
  }
  if (result.credential !== 'access_token') throw botGrantDenied();
  return result.claims;
}

function readScope(token: string): string {
  if (token.length > MAX_AUTHORIZATION_LENGTH || userBearerFamily(token) !== 'uts') {
    throw botGrantDenied();
  }
  try {
    const { scope } = decodeJwt(token);
    if (typeof scope === 'string') return scope;
  } catch {
    throw botGrantDenied();
  }
  throw botGrantDenied();
}

export async function verifyBotWorkGrant(
  env: Env,
  token: string,
  operation: 'session.launch' | 'session.continue',
  ctx: SecretsExecutionContext | undefined
): Promise<BotWorkGrant> {
  // An unverified scope only selects the exact verifier policy.
  const scope = readScope(token);
  const parsedScope = parseBotSessionScope(scope);
  if (parsedScope === null || parsedScope.operation !== operation) throw botGrantDenied();
  const claims = await verifyLaunchClaims(env, token, scope, ctx);
  const launch =
    operation === 'session.launch'
      ? z.object({ jti: z.uuid(), iat: z.number().int().positive() }).safeParse(claims)
      : undefined;
  if (launch && !launch.success) throw botGrantDenied();
  const parsed = grantClaims.safeParse(claims);
  if (!parsed.success) throw botGrantDenied();
  const { sub, sid, org, target } = parsed.data;
  const { platform, purpose } = parsedScope;
  return {
    ...(launch && {
      launch: {
        sessionId: BOT_SESSION_ID.parse(
          `${CONTROL_PLANE_SESSION_PREFIX}${launch.data.jti.toLowerCase()}`
        ),
        deadline: launch.data.iat + runtimeAuthorizationMaximumLifetimeMs(workerAudience) / 1000,
      },
    }),
    binding: { grantId: sid, subject: sub, target, organizationId: org ?? null, purpose },
    platform,
    token,
  };
}

export async function verifyAutomationWorkGrant(
  env: Env,
  token: string,
  phase: 'credit' | 'prepare' | 'initiate' | 'continue' | 'health' | 'stop',
  requestId: string | undefined,
  ctx: SecretsExecutionContext | undefined
): Promise<BotWorkGrant | null> {
  const scope = automationExecutionScope(readScope(token));
  if (scope === null) return null;
  const claims = await verifyLaunchClaims(env, token, scope, ctx);
  const parsed = readAutomationRuntimeSource(claims, requestId);
  if (parsed === null) throw botGrantDenied();
  const { source: binding, issuedAt } = parsed;
  switch (binding.scope) {
    case UTS_SECURITY_ANALYSIS_CONTROL_SCOPE:
      if (phase === 'continue' || phase === 'health') throw botGrantDenied();
      break;
    case UTS_REVIEW_SESSION_START_SCOPE:
      if (phase !== 'prepare' && phase !== 'initiate' && phase !== 'stop') throw botGrantDenied();
      break;
    case UTS_REVIEW_SESSION_RESUME_SCOPE:
      if (phase !== 'continue' && phase !== 'stop' && phase !== 'health') throw botGrantDenied();
      break;
    default:
      if (phase === 'credit' || phase === 'health' || phase === 'stop') throw botGrantDenied();
  }
  const platform =
    binding.scope === UTS_SECURITY_ANALYSIS_CONTROL_SCOPE
      ? SECURITY_AGENT_PLATFORM
      : 'requestId' in binding
        ? 'webhook'
        : 'code-review';
  return {
    binding,
    platform,
    token,
    launch: {
      sessionId: BOT_SESSION_ID.parse(await automationWorkspaceId(binding)),
      deadline: issuedAt + runtimeAuthorizationMaximumLifetimeMs(workerAudience) / 1000,
    },
  };
}

export function sameBotGrant(left: BotGrantBinding, right: BotGrantBinding): boolean {
  if ('scope' in left || 'scope' in right) {
    return 'scope' in left && 'scope' in right && sameAutomationRun(left, right);
  }
  return (
    left.grantId === right.grantId &&
    left.subject === right.subject &&
    left.target === right.target &&
    left.organizationId === right.organizationId &&
    left.purpose === right.purpose
  );
}

async function post(
  env: Env,
  ctx: SecretsExecutionContext | undefined,
  url: URL,
  audience: 'web' | 'uts',
  scope: string,
  body: object
): Promise<Response> {
  const auth = await readStsToken(env.STS, { audience, scope }, ctx, {
    brokerProof: stsBrokerProof(env),
  });
  if (auth.kind !== 'token') throw botDependencyUnavailable();
  // Workerd rejects `redirect: 'error'` ("Invalid redirect value") before sending, so a
  // redirect is surfaced as a 3xx response and refused like any other non-success.
  const response = await fetchWithTimeout(
    fetch,
    url,
    {
      method: 'POST',
      redirect: 'manual',
      headers: { authorization: `Bearer ${auth.token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    },
    4_000
  ).catch(() => {
    throw botDependencyUnavailable();
  });
  if (response.status >= 300 && response.status < 400) {
    cancelUnreadResponseBody(response);
    throw botDependencyUnavailable();
  }
  return response;
}

async function authorizeWebSession(input: {
  env: Env;
  ctx?: SecretsExecutionContext;
  binding: BotGrantBinding;
  sessionId: string;
  phase: 'credit' | 'prepare' | 'initiate' | 'continue' | 'health';
  modelId?: string;
  repository?: AutomationRepository;
}): Promise<void> {
  const { env } = input;
  const automation = 'scope' in input.binding;
  const url = new URL(
    automation
      ? UTS_AUTOMATION_RUNTIME_ADMISSION_PATH
      : '/api/internal/work-grants/authorize-cloud-agent-bot',
    env.KILOCODE_BACKEND_BASE_URL ?? DEFAULT_BACKEND_URL
  );
  const development =
    env.ENVIRONMENT === 'development' &&
    url.protocol === 'http:' &&
    ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  const production =
    env.ENVIRONMENT === 'production' && WEB_PRODUCTION_ORIGINS.includes(url.origin);
  if ((!development && !production) || url.username || url.password) {
    throw botDependencyUnavailable();
  }
  const scope = automation
    ? UTS_AUTOMATION_RUNTIME_ADMISSION_SCOPE
    : 'web:cloud-agent-bot.authorize';
  const response = await post(env, input.ctx, url, 'web', scope, {
    ...(automation ? { source: input.binding } : input.binding),
    phase: input.phase,
    cloudAgentSessionId: input.sessionId,
    ...(input.modelId === undefined ? {} : { modelId: input.modelId }),
    ...(input.repository === undefined ? {} : { repository: input.repository }),
  });
  try {
    if (response.status === 204) return;
    if (response.status === 402) {
      throw new TRPCError({ code: 'PAYMENT_REQUIRED', message: 'Insufficient credits' });
    }
    if (response.status === 403) throw botGrantDenied();
    throw botDependencyUnavailable();
  } finally {
    cancelUnreadResponseBody(response);
  }
}

export async function authorizeBotSession(input: {
  env: Env;
  ctx?: SecretsExecutionContext;
  binding: BotGrantBinding;
  sessionId: string;
  phase: 'credit' | 'prepare' | 'initiate' | 'continue' | 'health';
  modelId?: string;
  repository?: AutomationRepository;
}): Promise<void> {
  const { env } = input;
  if (!('requestId' in input.binding)) {
    await authorizeWebSession(input);
    return;
  }
  const binding = env.WEBHOOK_RUNTIME_ADMISSION;
  if (!binding) throw botDependencyUnavailable();
  const source = input.binding;
  let admissionAuth: string | undefined;
  if (env.STS !== undefined) {
    const read = await readStsToken(
      env.STS,
      STS_WEBHOOK_AGENT_INGEST_RUNTIME_ADMISSION,
      input.ctx,
      { brokerProof: stsBrokerProof(env) }
    );
    if (read.kind !== 'token') throw botDependencyUnavailable();
    admissionAuth = read.token;
  }
  const webhook = (async () => {
    const allowed = await withTimeout(
      binding.authorizeDispatch(
        {
          source,
          cloudAgentSessionId: BOT_SESSION_ID.parse(input.sessionId),
          phase: input.phase,
          ...(input.repository === undefined ? {} : { repository: input.repository }),
        },
        admissionAuth
      ),
      4_000,
      'Webhook runtime admission timed out'
    ).catch(() => {
      throw botDependencyUnavailable();
    });
    if (!allowed) throw botGrantDenied();
  })();
  const web = authorizeWebSession(input);
  // A webhook denial is already final: reject without waiting for the web admission. Suppress
  // the in-flight web rejection so it cannot surface as unhandled when the webhook wins.
  web.catch(() => {});
  // Await the webhook first to preserve its error precedence when the web check rejects first.
  await webhook;
  await web;
}

const runtimeResponseSchema = TokenExchangeResponseSchema.extend({
  scope: z.literal(KILO_GATEWAY_INFERENCE_SCOPE),
  delegation_id: z.uuid().optional(),
});
const runtimeClaimsSchema = z.object({
  workflow_grant: z.literal(true),
  workflow_root: z.uuid(),
  workflow_source: z.uuid().optional(),
  client_id: z.literal('kilo-web'),
  target: BOT_SESSION_ID,
  act: z.strictObject({ sub: z.literal(workerAudience) }),
  req: z.literal(workerAudience),
  sid: z.uuid(),
  sub: z.string().min(1),
  org: z.uuid().optional(),
  exp: z.number().int(),
});

function botDelegationId(sessionId: BotReservation['sessionId']): string {
  return sessionId.slice(CONTROL_PLANE_SESSION_PREFIX.length);
}

export async function registerDiscordRunStream(env: Env, reservation: BotReservation) {
  const environment = utsEnvironmentOf(env.ENVIRONMENT);
  if (!environment) throw botDependencyUnavailable();
  const path = '/internal/discord-stream/register';
  const { binding, sessionId, kiloSessionId, deadline } = reservation;
  const response = await post(
    env,
    undefined,
    new URL(path, UTS_ENDPOINTS[environment].issuer),
    'uts',
    DISCORD_RUN_STREAM_PATHS[path],
    {
      runId: botDelegationId(sessionId),
      kiloSessionId,
      subject: binding.subject,
      organizationId: binding.organizationId,
      payerId: binding.subject,
      payerOrganizationId: binding.organizationId,
      rootId: binding.grantId,
      deadline,
    }
  );
  if (response.status === 403) {
    cancelUnreadResponseBody(response);
    throw botGrantDenied();
  }
  if (!response.ok) {
    cancelUnreadResponseBody(response);
    throw botDependencyUnavailable();
  }
  const receipt = discordStreamReference.safeParse(await readBoundedJson(response));
  if (!receipt.success) throw botDependencyUnavailable();
  return receipt.data.reference;
}

export async function redeemDiscordRunStream(
  env: Env,
  ctx: SecretsExecutionContext | undefined,
  sessionId: string,
  ticket: string
) {
  const workspace = BOT_SESSION_ID.safeParse(sessionId);
  if (!workspace.success) return null;
  const environment = utsEnvironmentOf(env.ENVIRONMENT);
  if (!environment) throw botDependencyUnavailable();
  const runId = botDelegationId(workspace.data);
  const path = '/internal/discord-stream/redeem';
  const response = await post(
    env,
    ctx,
    new URL(path, UTS_ENDPOINTS[environment].issuer),
    'uts',
    DISCORD_RUN_STREAM_PATHS[path],
    { runId, ticket }
  );
  if (response.status === 403 || response.status === 400) {
    cancelUnreadResponseBody(response);
    return null;
  }
  if (!response.ok) {
    cancelUnreadResponseBody(response);
    throw botDependencyUnavailable();
  }
  const target = discordStreamTarget.safeParse(await readBoundedJson(response));
  if (!target.success || target.data.runId !== runId) throw botDependencyUnavailable();
  return target.data;
}

export async function revokeBotRuntime(
  env: Env,
  ctx: SecretsExecutionContext,
  sessionId: BotReservation['sessionId']
): Promise<void> {
  const environment = utsEnvironmentOf(env.ENVIRONMENT);
  if (!environment) throw botDependencyUnavailable();
  const revoked = await revokeRuntimeDelegation(
    {
      environment,
      callerToken: delegationCallerToken(
        env.STS,
        promise => ctx.waitUntil(promise),
        stsBrokerProof(env)
      ),
    },
    { delegationId: botDelegationId(sessionId), fetchTimeoutMs: 4_000 }
  );
  if (revoked.status !== 'revoked') throw botDependencyUnavailable();
}

export async function requestBotRuntime(input: {
  env: Env;
  ctx?: SecretsExecutionContext;
  reservation: BotReservation;
  request: { launchToken: string } | { delegationId: string };
}): Promise<BotLease> {
  const { env, ctx, reservation, request } = input;
  const environment = utsEnvironmentOf(env.ENVIRONMENT);
  if (!environment) throw botDependencyUnavailable();
  const binding = reservation.binding;
  const delegationId = botDelegationId(reservation.sessionId);
  let accessToken: string;
  if ('launchToken' in request) {
    const response = await post(
      env,
      ctx,
      new URL(UTS_BOT_RUNTIME_ISSUE_PATH, UTS_ENDPOINTS[environment].issuer),
      'uts',
      UTS_BOT_RUNTIME_ISSUE_SCOPE,
      {
        launch_token: request.launchToken,
        session_id: reservation.sessionId,
        session_deadline: reservation.deadline,
        ...('requestId' in binding ? { request_id: binding.requestId } : {}),
      }
    );
    if (response.status === 400) {
      const error = z
        .object({ error: z.literal('invalid_grant') })
        .safeParse(await readBoundedJson(response));
      if (error.success) throw botGrantDenied();
    }
    if (response.status !== 200) {
      cancelUnreadResponseBody(response);
      throw botDependencyUnavailable();
    }
    const envelope = runtimeResponseSchema.safeParse(await readBoundedJson(response));
    if (!envelope.success || envelope.data.delegation_id !== delegationId) {
      throw botDependencyUnavailable();
    }
    accessToken = envelope.data.access_token;
  } else {
    const renewed = await renewRuntimeDelegation(
      {
        environment,
        callerToken: delegationCallerToken(
          env.STS,
          ctx === undefined ? undefined : promise => ctx.waitUntil(promise),
          stsBrokerProof(env)
        ),
      },
      { delegationId: request.delegationId, fetchTimeoutMs: 4_000 }
    );
    if (renewed.status === 'refused') {
      if (renewed.reason === 'invalid_grant') throw botGrantDenied();
      throw botDependencyUnavailable();
    }
    accessToken = renewed.accessToken;
  }
  const result = await verifierFor(env, KILO_GATEWAY_AUDIENCE).verify(
    `Bearer ${accessToken}`,
    { issuer: 'uts', scope: KILO_GATEWAY_INFERENCE_SCOPE, requiresSession: true },
    { waitUntil: promise => ctx?.waitUntil(promise) }
  );
  if (!result.ok || result.credential !== 'access_token') throw botDependencyUnavailable();
  const parsed = runtimeClaimsSchema.safeParse(result.claims);
  if (
    !parsed.success ||
    parsed.data.sid !== delegationId ||
    parsed.data.workflow_root !==
      ('rootGrantId' in binding ? binding.rootGrantId : binding.grantId) ||
    parsed.data.workflow_source !== ('rootGrantId' in binding ? binding.grantId : undefined) ||
    parsed.data.target !== reservation.sessionId ||
    parsed.data.sub !== reservation.binding.subject ||
    (parsed.data.org ?? null) !== reservation.binding.organizationId ||
    parsed.data.exp <= Math.floor(Date.now() / 1000) ||
    parsed.data.exp > reservation.deadline
  )
    throw botDependencyUnavailable();
  return {
    delegationId,
    token: accessToken,
    expiresAt: parsed.data.exp,
    state: 'active',
  };
}
