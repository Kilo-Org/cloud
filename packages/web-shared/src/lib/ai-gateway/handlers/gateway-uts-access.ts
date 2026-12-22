import {
  inspectBearerScope,
  type BearerInspection,
  type Verifier,
  type VerifyContext,
  type VerifyResult,
} from '@kilocode/verify';
import {
  BOT_INFERENCE_SCOPES,
  BOT_RUNTIME_PROVIDER_BY_PURPOSE,
  BOT_SESSION_APPLICATIONS,
  BOUNCER_WATCH_BOT,
  BotRuntimePurposeSchema,
  BotRuntimeSessionIdSchema,
  GATEWAY_CI_BOTS,
  type InternalBotGrant,
  isInteractiveUserUtsGrant,
  KILO_CI_BOT_PAYER_ORGANIZATION_ID,
  KILO_GATEWAY_INFERENCE_SCOPE,
  KILO_GATEWAY_PROFILE_READ_SCOPE,
  KILO_WEB_CLIENT_ID,
  KWF_INFERENCE_GRANTS,
  isServiceAccountUserId,
  matchesInternalBotGrant,
  UTS_BOT_TOKEN_MAX_LIFETIME_SECONDS,
  UTS_RUNTIME_DELEGATION_ACTOR,
  UtsInstallationTargetSchema,
  THIRD_PARTY_CLIENTS,
  utsScopeEntry,
  webhookBotUserId,
  type BotRuntimePurpose,
  type BotSessionApplication,
} from '@kilocode/uts-contracts';
import { BENCHMARK_BOT_GRANT } from '../../user/benchmark-bot-grant';
import { WORKSPACE_SESSION_ID_PREFIX } from '@kilocode/worker-utils/cloud-agent-authority';
import type { GatewayInteractiveSso } from './gateway-interactive-sso';
import { z } from 'zod';

const SCOPE = KILO_GATEWAY_INFERENCE_SCOPE;
const scopeEntry = utsScopeEntry(SCOPE);
const PROFILE_SCOPE_ENTRY = utsScopeEntry(KILO_GATEWAY_PROFILE_READ_SCOPE);
const GATEWAY_INFERENCE_ACTORS: readonly string[] = [UTS_RUNTIME_DELEGATION_ACTOR];
const BOT_ROUTE = { actorWorkloads: ['web'] } as const;
const BOT_INFERENCE_BY_SCOPE = new Map<string, BotRuntimePurpose>(
  (Object.keys(BOT_SESSION_APPLICATIONS) as BotSessionApplication[]).flatMap(application => {
    const scope = BOT_INFERENCE_SCOPES[application];
    return scope === null ? [] : [[scope, BOT_SESSION_APPLICATIONS[application].purpose] as const];
  })
);
export type GatewayBotPurpose = BotRuntimePurpose;

function botRuntimePurpose(claims: {
  bot_purpose?: unknown;
  bot_provider?: unknown;
}): { valid: true; purpose: BotRuntimePurpose | undefined } | { valid: false } {
  if (claims.bot_purpose === undefined) {
    return claims.bot_provider === undefined
      ? { valid: true, purpose: undefined }
      : { valid: false };
  }
  const purpose = BotRuntimePurposeSchema.safeParse(claims.bot_purpose);
  if (!purpose.success) return { valid: false };
  return claims.bot_provider === BOT_RUNTIME_PROVIDER_BY_PURPOSE[purpose.data]
    ? { valid: true, purpose: purpose.data }
    : { valid: false };
}

/** A UUID in one spelling, so a token's organization and a request header compare equal. */
function canonicalUuid(value: string): string | null {
  const parsed = z.uuid().safeParse(value);
  return parsed.success ? parsed.data.toLowerCase() : null;
}

/**
 * The interactive user token's SSO facts: its `amr`, and the WorkOS organization it signed
 * through when the token carries one (`sso_org`). A token minted before that provenance was
 * recorded carries none and keeps the `amr`-only admission.
 */
function interactiveSsoOf(claims: {
  readonly amr?: readonly string[];
  readonly sso_org?: string;
}): GatewayInteractiveSso {
  return {
    amr: claims.amr,
    ...(claims.sso_org !== undefined && { ssoOrganizationId: claims.sso_org }),
  };
}

function insufficientScope(reason: string, scope: string = SCOPE) {
  return {
    kind: 'refused',
    status: 403,
    error: 'insufficient_scope',
    reason,
    scope,
  } as const;
}

export type GatewayChatContext = {
  requestedOrganizationId: string | null;
  allowBot?: boolean;
  allowBotRuntime?: boolean;
  allowCi?: boolean;
  allowCiBot?: boolean;
  watch?: boolean;
  allowBenchmarkBot?: boolean;
  allowInternalBot?: boolean;
};

export type GatewayInternalBotBearer = {
  kind: 'uts-ci-bot' | 'uts-watch' | 'uts-benchmark' | 'uts-internal-bot';
  subject: string;
  organizationId: string;
};

type GatewayInternalBotPolicy = {
  grant: InternalBotGrant;
  kind: GatewayInternalBotBearer['kind'];
  orgMismatch: string;
  admits: (route: GatewayChatContext) => boolean;
};

const gatewayInternalBotPolicies = new Map<string, GatewayInternalBotPolicy>(
  (
    [
      {
        grant: {
          ...BOUNCER_WATCH_BOT,
          subjects: [BOUNCER_WATCH_BOT.userId],
          maxLifetimeSeconds: UTS_BOT_TOKEN_MAX_LIFETIME_SECONDS,
        },
        kind: 'uts-watch',
        orgMismatch: 'watch_org',
        admits: route => route.watch === true,
      },
      {
        grant: BENCHMARK_BOT_GRANT,
        kind: 'uts-benchmark',
        orgMismatch: 'benchmark_org',
        admits: route => route.allowBenchmarkBot !== false,
      },
      ...Object.entries(GATEWAY_CI_BOTS).map(([workload, bot]): GatewayInternalBotPolicy => ({
        grant: {
          workload,
          organizationId: KILO_CI_BOT_PAYER_ORGANIZATION_ID,
          subjects: [bot.accountId],
          maxLifetimeSeconds: bot.lifetimeSeconds,
        },
        kind: 'uts-ci-bot',
        orgMismatch: 'ci_payer',
        admits: route => route.allowCi === true || route.allowCiBot === true,
      })),
      ...KWF_INFERENCE_GRANTS.map((grant): GatewayInternalBotPolicy => ({
        grant,
        kind: 'uts-internal-bot',
        orgMismatch: 'internal_bot_payer',
        admits: route => route.allowInternalBot !== false,
      })),
    ] satisfies GatewayInternalBotPolicy[]
  ).map(policy => [policy.grant.workload, policy])
);

/**
 * The scope a request selects: the bot hints when the route admits them, else the inference scope.
 * A PAT carries no hint, so it always reaches the inference scope.
 */
export function gatewayUtsRequest(
  authorization: string,
  chat?: GatewayChatContext
): { scope: string; inspection: BearerInspection | null } {
  const inspection = chat?.allowBot ? inspectBearerScope(authorization) : null;
  const hint = inspection?.scopeHint;
  const scope = typeof hint === 'string' && BOT_INFERENCE_BY_SCOPE.has(hint) ? hint : SCOPE;
  return { scope, inspection };
}

export async function verifyGatewayUtsAccess(
  authorization: string,
  verifier: Verifier<false>,
  context: VerifyContext<false>,
  ci?: GatewayChatContext,
  automation?: {
    requestedOrganizationId: string | null;
    attest: (subject: string, delegationId: string, workspace: string) => Promise<boolean>;
  }
) {
  const { scope, inspection } = gatewayUtsRequest(authorization, ci);
  const result = await verifier.verify(
    authorization,
    { issuer: 'uts', scope },
    context,
    inspection ?? undefined
  );
  return decideGatewayUtsAccess(result, scope, ci, automation);
}

/**
 * The access-token policy over one verification result, for a verifier that has already decided
 * whether the credential is its own kind (a PAT is decided before this runs).
 */
export async function decideGatewayUtsAccess(
  result: VerifyResult,
  scope: string,
  ci?: GatewayChatContext,
  automation?: {
    requestedOrganizationId: string | null;
    attest: (subject: string, delegationId: string, workspace: string) => Promise<boolean>;
  }
) {
  if (!result.ok) {
    return {
      kind: 'refused',
      status: result.status,
      error: result.error ?? 'invalid_token',
      reason: result.reason,
      scope: result.body?.scope,
      retryAfter: result.headers['retry-after'],
    } as const;
  }
  // An org bot key belongs to its organization, not to a person: the organization the request
  // names must be the key's, and it is the payer. The scope stays the one inference scope.
  if (result.credential === 'bot_key') {
    if (result.caller.kind !== 'bot_key') {
      return {
        kind: 'refused',
        status: 401,
        error: 'invalid_token',
        reason: 'caller_kind',
      } as const;
    }
    if (scope !== SCOPE) return insufficientScope('bot_key_scope', scope);
    const organizationId = canonicalUuid(result.caller.org);
    if (organizationId === null) {
      return {
        kind: 'refused',
        status: 401,
        error: 'invalid_token',
        reason: 'bot_key_org',
      } as const;
    }
    const requested = ci?.requestedOrganizationId;
    if (
      requested !== null &&
      requested !== undefined &&
      canonicalUuid(requested) !== organizationId
    ) {
      return {
        kind: 'refused',
        status: 403,
        error: 'org_mismatch',
        reason: 'bot_key_org',
      } as const;
    }
    const botUserId =
      typeof result.caller.botUserId === 'string' && result.caller.botUserId.length > 0
        ? result.caller.botUserId
        : undefined;
    return {
      kind: 'uts-org-bot',
      organizationId,
      ...(botUserId !== undefined ? { botUserId } : {}),
    } as const;
  }
  if (result.credential === 'pat') {
    if (result.caller.kind !== 'pat') {
      return {
        kind: 'refused',
        status: 401,
        error: 'invalid_token',
        reason: 'caller_kind',
      } as const;
    }
    if (scope !== SCOPE) return insufficientScope('pat_scope', scope);
    const boundOrg = result.caller.org === null ? null : canonicalUuid(result.caller.org);
    if (result.caller.org !== null && boundOrg === null) {
      return {
        kind: 'refused',
        status: 401,
        error: 'invalid_token',
        reason: 'pat_org',
      } as const;
    }
    return {
      kind: 'uts',
      subject: result.caller.subject,
      // Unified PAT context rule: a personal PAT (`org === null`) acts only on personal scope
      // (refusing any organization header); an org-bound PAT acts only on its bound organization
      // (defaulting the payer when the header is omitted) and answers to live SSO via `ssoOrg`.
      boundOrganizationId: boundOrg,
      interactiveSso: {
        kind: 'pat',
        tokenOrganizationId: boundOrg,
        ssoOrganizationId: result.caller.ssoOrg ?? null,
      },
    } as const;
  }
  if (result.credential !== 'access_token' || result.caller.kind !== 'user') {
    return { kind: 'refused', status: 401, error: 'invalid_token', reason: 'caller_kind' } as const;
  }
  const { actor, clientId, org, subject } = result.caller;
  const { claims } = result;
  if (claims.automation_runtime === true) {
    const workspace =
      claims.sid === undefined ? undefined : `${WORKSPACE_SESSION_ID_PREFIX}${claims.sid}`;
    if (
      !automation ||
      scope !== SCOPE ||
      actor?.sub !== 'cloud-agent-next' ||
      actor.act !== undefined ||
      claims.req !== 'cloud-agent-next' ||
      clientId !== 'kilo-web' ||
      claims.workflow_grant !== true ||
      claims.workflow_root === undefined ||
      claims.sid === undefined ||
      workspace === undefined ||
      claims.target !== workspace ||
      claims.bot_purpose !== undefined ||
      claims.bot_provider !== undefined ||
      claims.exp - claims.iat > 300 ||
      (claims.bot_user !== undefined &&
        (claims.bot_user !== true || org === null || subject !== webhookBotUserId(org)))
    )
      return insufficientScope('automation_grant_shape');
    const requested = automation.requestedOrganizationId;
    if (
      (requested === null ? null : canonicalUuid(requested)) !== org ||
      (requested !== null && org === null)
    ) {
      return {
        kind: 'refused',
        status: 403,
        error: 'org_mismatch',
        reason: 'automation_payer',
      } as const;
    }
    let attested: boolean;
    try {
      attested = await automation.attest(subject, claims.sid, workspace);
    } catch {
      return {
        kind: 'refused',
        status: 503,
        error: 'temporarily_unavailable',
        reason: 'automation_attestation_unavailable',
        retryAfter: '60',
      } as const;
    }
    if (!attested) {
      return {
        kind: 'refused',
        status: 401,
        error: 'invalid_token',
        reason: 'automation_attestation',
      } as const;
    }
    return { kind: 'uts', subject, ...(org === null ? {} : { boundOrganizationId: org }) } as const;
  }
  if (claims.bot_user === true) {
    const policy = gatewayInternalBotPolicies.get(clientId);
    if (policy !== undefined || scope === SCOPE) {
      if (
        ci === undefined ||
        policy === undefined ||
        !policy.admits(ci) ||
        scope !== SCOPE ||
        claims.scope !== SCOPE ||
        !matchesInternalBotGrant(claims, policy.grant)
      ) {
        return insufficientScope(policy?.kind === 'uts-ci-bot' ? 'ci_bot_grant' : 'non_user_grant');
      }
      if (claims.exp * 1000 <= Date.now()) {
        return { kind: 'refused', status: 401, error: 'invalid_token', reason: 'expired' } as const;
      }
      const { organizationId } = policy.grant;
      const requested = ci.requestedOrganizationId;
      if (requested !== null && canonicalUuid(requested) !== organizationId) {
        return {
          kind: 'refused',
          status: 403,
          error: 'org_mismatch',
          reason: policy.orgMismatch,
        } as const;
      }
      return { kind: policy.kind, subject, organizationId } as const;
    }
  }
  if (scope !== SCOPE) {
    const target = UtsInstallationTargetSchema.safeParse(claims.target);
    const bot = BOT_INFERENCE_BY_SCOPE.get(scope);
    if (
      !ci?.allowBot ||
      clientId !== KILO_WEB_CLIENT_ID ||
      !actor ||
      !BOT_ROUTE.actorWorkloads.some(workload => workload === actor.sub) ||
      actor.act !== undefined ||
      claims.req !== actor.sub ||
      claims.workflow_grant !== true ||
      claims.workflow_root !== undefined ||
      claims.sandbox_grant !== undefined ||
      !claims.sid ||
      !target.success ||
      !bot
    ) {
      return insufficientScope('bot_grant_shape', scope);
    }
    const entry = utsScopeEntry(scope);
    if (!entry || claims.exp - claims.iat > entry.maxLifetimeSeconds) {
      return insufficientScope('lifetime', scope);
    }
    if (claims.exp * 1000 <= Date.now()) {
      return { kind: 'refused', status: 401, error: 'invalid_token', reason: 'expired' } as const;
    }
    if (ci.requestedOrganizationId?.toLowerCase() !== (org ?? undefined)) {
      return { kind: 'refused', status: 403, error: 'org_mismatch', reason: 'bot_payer' } as const;
    }
    return {
      kind: 'uts-bot',
      subject,
      organizationId: org,
      target: target.data,
      grantId: claims.sid,
      purpose: bot,
    } as const;
  }
  // The bot runtime lease UTS mints for a Cloud Agent session: the linked user stays the
  // subject, the runtime workload is both actor and requester, the installation grant is
  // the workflow root, and the target names the exact workspace (session) the lease runs
  // in. It serves the inference endpoints the runtime proxy forwards (selector on), and
  // the request must bill the lease's signed tenant: its organization, or the personal
  // account when it carries none. UTS revalidates the installation link at every renewal.
  if (claims.req === UTS_RUNTIME_DELEGATION_ACTOR && claims.workflow_root !== undefined) {
    const workspace = BotRuntimeSessionIdSchema.safeParse(claims.target);
    if (
      !ci?.allowBotRuntime ||
      clientId !== KILO_WEB_CLIENT_ID ||
      !actor ||
      actor.sub !== UTS_RUNTIME_DELEGATION_ACTOR ||
      actor.act !== undefined ||
      claims.workflow_grant !== true ||
      claims.sandbox_grant !== undefined ||
      'bot_user' in claims ||
      !claims.sid ||
      !z.uuid().safeParse(claims.workflow_root).success ||
      claims.workflow_root === claims.sid ||
      !workspace.success ||
      claims.target !== `${WORKSPACE_SESSION_ID_PREFIX}${claims.sid}`
    ) {
      return insufficientScope('bot_runtime_shape');
    }
    // The issuer signs the bot purpose/provider pair from the validated link. Both
    // absent if a lease predates the pair; a partial or mismatched pair is not a
    // lease this branch serves.
    const purpose = botRuntimePurpose(claims);
    if (!purpose.valid) return insufficientScope('bot_runtime_shape');
    if (!scopeEntry || claims.exp - claims.iat > scopeEntry.maxLifetimeSeconds) {
      return insufficientScope('lifetime');
    }
    if (claims.exp * 1000 <= Date.now()) {
      return { kind: 'refused', status: 401, error: 'invalid_token', reason: 'expired' } as const;
    }
    if (ci.requestedOrganizationId?.toLowerCase() !== (org ?? undefined)) {
      return { kind: 'refused', status: 403, error: 'org_mismatch', reason: 'bot_payer' } as const;
    }
    return {
      kind: 'uts-bot-runtime',
      subject,
      organizationId: org,
      leaseId: claims.sid,
      target: workspace.data,
      ...(purpose.purpose === undefined ? {} : { purpose: purpose.purpose }),
    } as const;
  }
  if (
    (actor !== null && !GATEWAY_INFERENCE_ACTORS.includes(actor.sub)) ||
    claims.req !== undefined ||
    'bot_user' in claims
  ) {
    return insufficientScope('non_user_grant');
  }
  // Workload OIDC tokens minted via RFC 8693 for a managed service account (`bot-sa-*`).
  if (
    actor === null &&
    clientId === 'workload-oidc' &&
    org !== null &&
    isServiceAccountUserId(subject) &&
    scopeEntry &&
    claims.exp - claims.iat <= scopeEntry.maxLifetimeSeconds
  ) {
    return {
      kind: 'uts-org-bot',
      organizationId: org,
      botUserId: subject,
    } as const;
  }
  // The issuer's canonical HTTPS client IDs name consent-based CIMD clients.
  const cimd = actor === null && clientId.startsWith('https://');
  if (
    !scopeEntry ||
    (actor === null && !scopeEntry.allowedClients.includes(cimd ? THIRD_PARTY_CLIENTS : clientId))
  ) {
    return insufficientScope('client_not_allowed');
  }
  if (claims.exp - claims.iat > scopeEntry.maxLifetimeSeconds) return insufficientScope('lifetime');
  if (cimd) {
    return {
      kind: 'uts-cimd',
      subject,
      organizationId: org,
      ...(isInteractiveUserUtsGrant(claims) ? { interactiveSso: interactiveSsoOf(claims) } : {}),
    } as const;
  }
  // A first-party client mints this scope from a signed-in session for one organization, after
  // comparing that organization's live SSO authority with the session. It is the organization's
  // credential: it pins the payer, and the bearer refuses any other organization in the header.
  if (
    actor === null &&
    org !== null &&
    claims.sid !== undefined &&
    isInteractiveUserUtsGrant(claims)
  ) {
    return {
      kind: 'uts',
      subject,
      boundOrganizationId: org,
      interactiveSso: interactiveSsoOf(claims),
    } as const;
  }
  if (actor === null && org !== null) {
    return { kind: 'refused', status: 403, error: 'org_mismatch', reason: 'org_in_token' } as const;
  }
  // A renewable runtime delegation bills the tenant it was minted for, personal included: a
  // personal lease pins `null`, which refuses any organization header. Only a first-party
  // personal token without an actor may select its payer through the header. A delegation that
  // binds an organization must repeat it in the header, so a lease never bills a payer the
  // request did not name.
  return {
    kind: 'uts',
    subject,
    ...(actor !== null ? { boundOrganizationId: org } : {}),
    ...(actor !== null && org !== null ? { requireOrganizationHeader: true } : {}),
    ...(actor?.sub === UTS_RUNTIME_DELEGATION_ACTOR ? { runtimeDelegated: true as const } : {}),
    // Only a person acting in their own session answers to the organization's live SSO policy.
    // A renewable runtime delegation carries `actor` and reaches this branch without `amr`; it
    // keeps its grant-based admission and must not be read as an interactive user token.
    ...(isInteractiveUserUtsGrant(claims) ? { interactiveSso: interactiveSsoOf(claims) } : {}),
  } as const;
}

/**
 * Access-token policy for `GET /api/v1/profile`: admits only direct interactive user tokens
 * carrying `kilo-gateway:profile.read` (no PATs, bot keys, delegations, or internal bots).
 */
export function decideGatewayProfileUtsAccess(result: VerifyResult) {
  if (!result.ok) {
    return {
      kind: 'refused',
      status: result.status,
      error: result.error ?? 'invalid_token',
      reason: result.reason,
      scope: result.body?.scope,
      retryAfter: result.headers['retry-after'],
    } as const;
  }
  if (result.credential !== 'access_token' || result.caller.kind !== 'user') {
    return { kind: 'refused', status: 401, error: 'invalid_token', reason: 'caller_kind' } as const;
  }
  const { actor, clientId, org, subject } = result.caller;
  const { claims } = result;
  if (
    actor !== null ||
    claims.req !== undefined ||
    'bot_user' in claims ||
    claims.automation_runtime === true ||
    !isInteractiveUserUtsGrant(claims)
  ) {
    return insufficientScope('non_user_grant', KILO_GATEWAY_PROFILE_READ_SCOPE);
  }
  const cimd = clientId.startsWith('https://');
  if (
    !PROFILE_SCOPE_ENTRY ||
    !PROFILE_SCOPE_ENTRY.allowedClients.includes(cimd ? THIRD_PARTY_CLIENTS : clientId)
  ) {
    return insufficientScope('client_not_allowed', KILO_GATEWAY_PROFILE_READ_SCOPE);
  }
  if (claims.exp - claims.iat > PROFILE_SCOPE_ENTRY.maxLifetimeSeconds) {
    return insufficientScope('lifetime', KILO_GATEWAY_PROFILE_READ_SCOPE);
  }
  if (cimd) {
    return {
      kind: 'uts-cimd',
      subject,
      organizationId: org,
      interactiveSso: interactiveSsoOf(claims),
    } as const;
  }
  if (org !== null && claims.sid === undefined) {
    return { kind: 'refused', status: 403, error: 'org_mismatch', reason: 'org_in_token' } as const;
  }
  return {
    kind: 'uts',
    subject,
    boundOrganizationId: org,
    interactiveSso: interactiveSsoOf(claims),
  } as const;
}
