import type { NextRequest, NextResponse } from 'next/server';
import type { User } from '@kilocode/db/schema';
import { FEATURE_HEADER, validateFeatureHeader } from '@kilocode/web-shared/lib/feature-detection';
import type { MicrodollarUsageContext } from '@kilocode/web-shared/lib/ai-gateway/processUsage.types';
import {
  createAnonymousContext,
  getAnonymousUserId,
  type AnonymousUserContext,
} from '@kilocode/web-shared/lib/anonymous';
import { canSpendPaidUsage } from '@kilocode/worker-utils/account-access';
import { extractBearerToken } from '@kilocode/worker-utils/extract-bearer-token';
import { readKiloBearerSecret } from '@kilocode/web-shared/lib/tokens';
import { gatewayBalanceRead } from '@kilocode/web-shared/lib/ai-gateway/benchmark-balance-policy';
import type { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { db, readDb } from '@kilocode/web-shared/lib/drizzle';
import {
  getBalanceAndOrgSettings,
  type BalanceAndOrgSettings,
} from '@kilocode/web-shared/lib/organizations/organization-usage';
import {
  isDeniedByProviderPrivacy,
  isFreeModel,
} from '@kilocode/web-shared/lib/ai-gateway/is-free-model';
import { isOwnerByokModelId } from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok/owner-byok-model-id';
import type { AdmissionModel } from '@kilocode/web-shared/lib/ai-gateway/model-admission';
import { isCustomLlm } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/custom-llm-catalog';
import type { OrganizationSettings } from '@kilocode/web-shared/lib/organizations/organization-types';
import type { EffectiveModelDecision } from '@kilocode/web-shared/lib/organizations/group-policies/model-access/model-access.server';
import {
  composeProviderPreferences,
  getEffectiveProviderPrivacy,
} from '@kilocode/web-shared/lib/ai-gateway/provider-privacy';
import type { OpenRouterProviderConfig } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import type { ProviderType } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import { withoutVirtualProvider } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/virtual-models';
import {
  invalidTokenResponse,
  paidModelAuthRequiredResponse,
  temporarilyUnavailableResponse,
} from '@kilocode/web-shared/lib/ai-gateway/proxy-error-responses';
import { creditsBlockedResponse } from '@kilocode/web-shared/lib/ai-gateway/credits-blocked-responses';
import {
  dataCollectionRequiredResponse,
  zeroDataRetentionUnavailableResponse,
  inferenceRegionRefusedResponse,
  managedGatewayDisabledResponse,
  modelNotAllowedResponse,
} from '@kilocode/web-shared/lib/ai-gateway/model-routing-responses';
import {
  accountFreeModelLimitResponse,
  anonymousFreeModelLimitResponse,
  gatewayAccountRateLimitResponse,
} from '@kilocode/web-shared/lib/ai-gateway/access-limit-responses';
import {
  extractFraudAndProjectHeaders,
  extractHeaderAndLimitLength,
  extractParentSessionId,
} from '@kilocode/web-shared/lib/ai-gateway/request-headers';
import { getOrganizationProviderPrivacy } from '@kilocode/web-shared/lib/ai-gateway/provider-privacy';
import {
  gatewayRateLimitKey,
  isGatewayAccountRateLimited,
} from '@kilocode/web-shared/lib/ai-gateway/gateway-account-rate-limit';
import type { GatewayBearer } from '@kilocode/web-shared/lib/ai-gateway/handlers/gateway-bearer';
import {
  freeModelRateLimitKey,
  isFreeModelRateLimited,
  type FreeModelRateLimitSubject,
} from '@kilocode/web-shared/lib/ai-gateway/free-model-rate-limit';
import { DEFAULT_BENCHMARK_USER_ID } from '@kilocode/auto-routing-contracts';
import type { BenchmarkGatewayAssignment } from '@kilocode/auto-routing-contracts';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { isUserBlacklistedByDomain } from '@kilocode/web-shared/lib/user/domain-gates';
import { benchmarkRefusalResponse } from '@kilocode/web-shared/lib/ai-gateway/benchmark-case-admission';
import {
  isOrganizationBot,
  organizationBotUsageUserId,
} from '@kilocode/web-shared/lib/ai-gateway/organization-bot';
import {
  getGatewaySettingsRefusal,
  type GatewayPolicyRoute,
  type OrganizationGatewaySettings,
} from '@kilocode/web-shared/lib/ai-gateway/providers/organization-gateway-settings';

type GatewayAuthResult = Awaited<ReturnType<typeof getUserFromAuth>>;

export type SignedInGatewayCaller = {
  kind: 'signed-in';
  user: User;
  organizationId: string | undefined;
  botId?: string;
  /** The request came through the Cloud Agent runtime credential proxy (verified attestation). */
  cloudAgentRuntimeProxied: boolean;
};
export type AnonymousGatewayCaller = { kind: 'anonymous'; user: AnonymousUserContext };
export type RejectedGatewayCaller = { kind: 'rejected'; response: NextResponse };
export type GatewayCaller = SignedInGatewayCaller | AnonymousGatewayCaller | RejectedGatewayCaller;

/**
 * Caps one account's inference request rate across every source address. Routes
 * call this before reading the account. The key comes from the signed legacy
 * token or the verified UTS subject, so a flooded request costs no database query.
 * A bot grant or bot runtime lease counts against the source address here, not
 * the linked account: its live link is only rechecked during authorization, so
 * until that passes a revoked grant must not spend the account's allowance.
 * `gatewayValidatedBotRateLimitRejection` charges the account afterwards.
 */
export async function gatewayAccountRateLimitRejection(
  request: Pick<Request, 'headers' | 'url'>,
  ipAddress: string | undefined,
  gatewayBearer?: GatewayBearer
): Promise<NextResponse | null> {
  let accountKey: string;
  try {
    if (gatewayBearer?.kind === 'uts-org-bot') {
      accountKey = gatewayBearer.botUserId
        ? `${gatewayBearer.organizationId}:${gatewayBearer.botUserId}`
        : gatewayBearer.organizationId;
    } else if (
      gatewayBearer?.kind === 'uts' ||
      gatewayBearer?.kind === 'uts-cimd' ||
      gatewayBearer?.kind === 'uts-watch' ||
      gatewayBearer?.kind === 'uts-ci-bot' ||
      gatewayBearer?.kind === 'uts-benchmark' ||
      gatewayBearer?.kind === 'uts-internal-bot'
    ) {
      accountKey = gatewayBearer.subject;
    } else if (
      gatewayBearer?.kind === 'refused' ||
      gatewayBearer?.kind === 'uts-bot' ||
      gatewayBearer?.kind === 'uts-bot-runtime'
    )
      accountKey = getAnonymousUserId(ipAddress ?? '');
    else {
      const bearer = extractBearerToken(request.headers.get('authorization'));
      accountKey = await (bearer === null
        ? gatewayRateLimitKey(request.headers, ipAddress)
        : gatewayRateLimitKey(request.headers, ipAddress, await readKiloBearerSecret(bearer)));
    }
  } catch {
    return temporarilyUnavailableResponse();
  }
  const rateLimited = await gatewayAccountRateLimitExceeded(request, accountKey);
  if (rateLimited === null) return temporarilyUnavailableResponse();
  if (!rateLimited) return null;
  console.warn(`Gateway account rate limit exceeded, user: ${accountKey}`);
  return gatewayAccountRateLimitResponse();
}

async function gatewayAccountRateLimitExceeded(
  request: Pick<Request, 'headers' | 'url'>,
  accountKey: string
): Promise<boolean | null> {
  try {
    return await isGatewayAccountRateLimited(request, accountKey);
  } catch {
    console.warn('Gateway account rate limit check failed');
    return null;
  }
}

/**
 * The account charge for a bot bearer whose authorization already passed (live
 * link rechecked, or a runtime lease's account resolved). Bot bearers were
 * IP-capped by `gatewayAccountRateLimitRejection` before that check, so this
 * is the only subject charge they take. Null for every other bearer.
 */
export async function gatewayValidatedBotRateLimitRejection(
  request: NextRequest,
  gatewayBearer?: GatewayBearer
): Promise<NextResponse | null> {
  if (gatewayBearer?.kind !== 'uts-bot' && gatewayBearer?.kind !== 'uts-bot-runtime') return null;
  const rateLimited = await gatewayAccountRateLimitExceeded(request, gatewayBearer.subject);
  if (rateLimited === null) return temporarilyUnavailableResponse();
  if (!rateLimited) return null;
  console.warn(`Gateway account rate limit exceeded, user: ${gatewayBearer.subject}`);
  return gatewayAccountRateLimitResponse();
}

/** Check the alias before spending the caller's free-model allowance. */
export async function modelAdmissionRejection(params: {
  request: NextRequest;
  caller: SignedInGatewayCaller | AnonymousGatewayCaller;
  model: AdmissionModel;
  feature: string | null;
}): Promise<NextResponse | null> {
  const { model } = params;
  if (model.rejection || !model.isFree) return model.rejection;
  return freeModelRateLimitRejection({ ...params, model: model.requestedModel });
}

/**
 * The anti-abuse limit for free models. Signed-in callers count per account,
 * anonymous callers per IP. Takes the resolved caller rather than the token's
 * claims, so a revoked token cannot spend its account's allowance.
 */
export async function freeModelRateLimitRejection(params: {
  request: NextRequest;
  caller: SignedInGatewayCaller | AnonymousGatewayCaller;
  model: string;
  feature: string | null;
}): Promise<NextResponse | null> {
  const { caller } = params;
  // An organization bot key counts against the organization's bot bucket, never a member's.
  const accountId =
    caller.kind === 'signed-in'
      ? isOrganizationBot(caller.botId) && caller.organizationId
        ? organizationBotUsageUserId(caller.organizationId)
        : caller.user.id
      : undefined;
  const subject: FreeModelRateLimitSubject =
    caller.kind === 'signed-in'
      ? { kind: 'account', kiloUserId: accountId ?? caller.user.id }
      : { kind: 'ip', ipAddress: caller.user.ipAddress };

  // The default internal benchmark user is exempt: a run sends every case of
  // every free model it measures, and the anti-abuse limit would otherwise
  // throttle the measurement itself. A benchmark user override is not exempt.
  const isExempt = subject.kind === 'account' && subject.kiloUserId === DEFAULT_BENCHMARK_USER_ID;
  if (isExempt) return null;
  let rateLimited: boolean;
  try {
    rateLimited = await isFreeModelRateLimited(params.request, subject);
  } catch {
    console.warn('Free model rate limit check failed');
    return temporarilyUnavailableResponse();
  }
  if (!rateLimited) return null;
  console.warn(
    `Model rate limit exceeded, ${freeModelRateLimitKey(subject)}, model: ${params.model}, feature: ${params.feature ?? 'none'}`
  );
  return subject.kind === 'account'
    ? accountFreeModelLimitResponse()
    : anonymousFreeModelLimitResponse();
}

/**
 * Null when the organization's gateway settings admit the route, otherwise the response that
 * explains which setting refuses it. See `getGatewaySettingsRefusal`.
 */
export function gatewaySettingsRejection(
  settings: OrganizationGatewaySettings,
  route: GatewayPolicyRoute
): NextResponse | null {
  const refusal = getGatewaySettingsRefusal(settings, route);
  if (!refusal) return null;
  return refusal.kind === 'inference-region'
    ? inferenceRegionRefusedResponse(refusal.region)
    : managedGatewayDisabledResponse(refusal.kind);
}

/**
 * Who an inference request runs as. A presented credential that failed
 * verification is never downgraded to anonymous; see `invalidTokenResponse`.
 *
 * Flag-off public catalogs keep their legacy fallback to public data. Opted-in
 * catalogs use `getGatewayCatalogAuth` to refuse a presented bearer explicitly.
 *
 * A refused authorization always returns the authentication layer's response,
 * whether or not `passThroughAuthFailure` is set. That covers a blocked
 * account, a blacklisted domain, a non-member organization, and an admin-only
 * route. `passThroughAuthFailure` returns any other auth failure as is, instead
 * of the sign-in prompt.
 */
export function resolveGatewayCaller(
  auth: GatewayAuthResult,
  opts: { allowAnonymous: false; passThroughAuthFailure?: boolean }
): SignedInGatewayCaller | RejectedGatewayCaller;
export function resolveGatewayCaller(
  auth: GatewayAuthResult,
  opts: { allowAnonymous: boolean; ipAddress: string | undefined }
): GatewayCaller;
export function resolveGatewayCaller(
  auth: GatewayAuthResult,
  opts: { allowAnonymous: boolean; ipAddress?: string; passThroughAuthFailure?: boolean }
): GatewayCaller {
  if (!auth.authFailedResponse) {
    return {
      kind: 'signed-in',
      user: auth.user,
      organizationId: auth.organizationId,
      botId: auth.botId,
      cloudAgentRuntimeProxied: auth.cloudAgentRuntimeProxied === true,
    };
  }
  if (auth.utsRefusal) return { kind: 'rejected', response: auth.authFailedResponse };
  if (auth.rejectionReason === 'empty_organization_context') {
    return { kind: 'rejected', response: auth.authFailedResponse };
  }
  if (auth.credentialsRejected) return { kind: 'rejected', response: invalidTokenResponse() };
  if (auth.authorizationRefused) return { kind: 'rejected', response: auth.authFailedResponse };
  if (opts.passThroughAuthFailure) return { kind: 'rejected', response: auth.authFailedResponse };
  if (opts.allowAnonymous && opts.ipAddress) {
    return { kind: 'anonymous', user: createAnonymousContext(opts.ipAddress) };
  }
  return { kind: 'rejected', response: paidModelAuthRequiredResponse() };
}

/** Free models are not usage-funded, so reading their balance skips auto top-up. */
export async function readGatewayBalance(
  user: User,
  organizationId: string | undefined,
  model: string,
  /** Either benchmark flag selects both protections in `gatewayBalanceRead`. */
  options: { noAutoTopUp?: boolean; fresh?: boolean; organizationBot?: boolean } = {}
): Promise<BalanceAndOrgSettings> {
  const read = gatewayBalanceRead({
    isFreeModel: await isFreeModel(model),
    benchmark: Boolean(options.fresh || options.noAutoTopUp),
  });
  return getBalanceAndOrgSettings(
    organizationId,
    user,
    read.fresh ? db : readDb,
    read.fundUsage ? 'usage' : undefined,
    options.organizationBot === true
  );
}

/**
 * The account a benchmark case request runs as. The Worker signed the payer and the actor;
 * this loads the actor row and, for an organization payer, the actor's membership is what
 * `readGatewayBalance` needs. A payer that does not resolve fails closed: a case request is
 * never served unbilled.
 *
 * This is not a user credential. It cannot be produced by a caller of the public proxy,
 * because the assignment HMAC is verified before this runs.
 */
export async function resolveBenchmarkCaller(
  assignment: BenchmarkGatewayAssignment
): Promise<GatewayCaller> {
  const subjectId =
    assignment.payer?.type === 'user' ? assignment.payer.id : assignment.actorUserId;
  const user = await findUserById(subjectId);
  // An unresolvable payer is an identity refusal, never a payment one: the Worker keeps the
  // account and pauses rather than rotating to someone the run never signed.
  if (!user)
    return { kind: 'rejected', response: benchmarkRefusalResponse('payer_unavailable', false) };
  // Ordinary user/server auth refuses a blocked account and an audit-flagged blacklisted domain
  // before serving a request; a balance read does not, so a personal payer would otherwise
  // spend while blocked. Fail closed for both.
  if (isBlockedAccount(user)) {
    return { kind: 'rejected', response: benchmarkRefusalResponse('payer_unavailable', false) };
  }
  if (await isUserBlacklistedByDomain(user, readDb)) {
    return { kind: 'rejected', response: benchmarkRefusalResponse('payer_unavailable', false) };
  }
  // A platform-covered call bills the signed benchmark organization; a paid call bills its
  // signed payer (the organization, or nobody for a personal payer).
  const organizationId =
    assignment.payer?.type === 'organization'
      ? assignment.payer.id
      : assignment.payer === null
        ? (assignment.platformOrganizationId ?? undefined)
        : undefined;
  if (assignment.payer === null && !organizationId) {
    // The schema already refuses this; failing closed here keeps a future caller safe.
    return { kind: 'rejected', response: benchmarkRefusalResponse('payer_unavailable', false) };
  }
  return {
    kind: 'signed-in',
    user,
    organizationId,
    botId: undefined,
    cloudAgentRuntimeProxied: false,
  };
}

/**
 * Null when the account can spend or the request is exempt from paid usage.
 * Otherwise a builder for the credits-blocked response, which is lazy because
 * that response reads payment and top-up state.
 */
export function paidUsageRejection(params: {
  user: User;
  organizationId: string | undefined;
  account: Pick<
    BalanceAndOrgSettings,
    'balance' | 'balanceLimitedByUserAllowance' | 'byokIncludedInUserAllowance'
  >;
  funding: 'credits' | 'tracked-byok' | 'exempt';
  organizationBot?: boolean;
}): (() => Promise<NextResponse>) | null {
  const { user, organizationId, account, funding, organizationBot } = params;
  if (funding === 'exempt' || canSpendPaidUsage(account.balance)) return null;
  // External spend can exhaust a member allowance, but never requires a funded Kilo wallet.
  if (
    funding === 'tracked-byok' &&
    (!account.byokIncludedInUserAllowance || !account.balanceLimitedByUserAllowance)
  ) {
    return null;
  }
  return () =>
    creditsBlockedResponse({
      user,
      balance: account.balance,
      organizationId,
      balanceLimitedByUserAllowance: account.balanceLimitedByUserAllowance,
      ...(organizationBot === true && { organizationBot: true }),
    });
}

/**
 * The provider preferences the organization requires: its data collection
 * policy and the member decision's provider routes, applied over the request's
 * own provider object. `provider` is undefined when the organization requires
 * neither, so the request's provider preferences stand.
 */
export function organizationProviderPreferences(params: {
  decision: EffectiveModelDecision | undefined;
  settings: OrganizationSettings | undefined;
  requestProvider: OpenRouterProviderConfig | undefined;
}):
  | { kind: 'rejected'; response: NextResponse }
  | { kind: 'allowed'; provider: OpenRouterProviderConfig | undefined } {
  const { decision, settings, requestProvider } = params;
  if (decision && !decision.allowed) {
    return { kind: 'rejected', response: modelNotAllowedResponse() };
  }
  const only = decision?.eligibleProviderRoutes
    ? withoutVirtualProvider([...decision.eligibleProviderRoutes])
    : undefined;
  if (only?.length === 0) return { kind: 'rejected', response: modelNotAllowedResponse() };
  const organizationPrivacy = getOrganizationProviderPrivacy(settings);
  if (!organizationPrivacy && !only) return { kind: 'allowed', provider: undefined };
  const composed = composeProviderPreferences({
    requestProvider,
    organizationOnly: only,
    effectivePrivacy: getEffectiveProviderPrivacy(requestProvider, settings?.data_collection),
  });
  if (composed.kind === 'none') return { kind: 'rejected', response: modelNotAllowedResponse() };
  return { kind: 'allowed', provider: composed.provider };
}

/**
 * Rejects a model the effective provider privacy policy rules out; see `isDeniedByProviderPrivacy`.
 * `providerType` is the route that will serve the request, not one the model id suggests.
 */
export async function dataCollectionPolicyRejection(
  model: string,
  effectiveProviderPolicy: OpenRouterProviderConfig | undefined,
  providerType: ProviderType
): Promise<NextResponse | null> {
  const customLlm = await isCustomLlm(model);
  // Kilo does not vouch for zero data retention on any custom LLM.
  if (effectiveProviderPolicy?.zdr === true && customLlm) {
    return zeroDataRetentionUnavailableResponse();
  }
  // An organization's own upstream is not a free model whatever its id ends with, and Kilo has no
  // data-collection knowledge of it. Without that key an id of the same shape is served by Kilo's
  // gateways, so the id alone never exempts a request.
  if (!customLlm && providerType === 'direct-byok' && (await isOwnerByokModelId(model))) {
    return null;
  }
  if (await isDeniedByProviderPrivacy(model, effectiveProviderPolicy)) {
    return dataCollectionRequiredResponse();
  }
  return null;
}

/**
 * The usage context fields every inference route derives the same way, from the
 * request headers and the caller. Routes add their own fields on top.
 *
 * `clientAttributed` marks a Kilo client for bouncer. It reads only the client's
 * own feature or version header, never a route's fallback feature.
 */
export function gatewayUsageContextBase(
  request: NextRequest,
  caller: SignedInGatewayCaller | AnonymousGatewayCaller,
  opts: { requestStartedAt: number }
) {
  const { fraudHeaders, projectId, xKiloCodeVersion } = extractFraudAndProjectHeaders(request);
  // An organization bot key is not a person: publish under the organization's own bot usage id so
  // the member-allowance upsert finds no membership. The organization row still pays.
  const organizationBot = caller.kind === 'signed-in' && isOrganizationBot(caller.botId);
  const context = {
    kiloUserId:
      organizationBot && caller.kind === 'signed-in' && caller.organizationId
        ? organizationBotUsageUserId(caller.organizationId)
        : caller.user.id,
    organizationId: caller.kind === 'signed-in' ? caller.organizationId : undefined,
    fraudHeaders,
    project_id: projectId,
    editor_name: extractHeaderAndLimitLength(request, 'x-kilocode-editorname'),
    machine_id: extractHeaderAndLimitLength(request, 'x-kilocode-machineid'),
    mode: extractHeaderAndLimitLength(request, 'x-kilocode-mode'),
    session_id:
      extractHeaderAndLimitLength(request, 'x-kilocode-taskid') ??
      extractHeaderAndLimitLength(request, 'x-kilo-session'),
    parent_session_id: extractParentSessionId(request),
    posthog_distinct_id:
      caller.kind === 'signed-in' && !organizationBot ? caller.user.google_user_email : undefined,
    prior_microdollar_usage: organizationBot ? 0 : caller.user.microdollars_used,
    requestStartedAt: opts.requestStartedAt,
    pricing: null,
    promptInfo: { system_prompt_kind: null },
    reasoning_setting: null,
    inference_region: null,
    status_code: null,
    auto_model: null,
    ttfb_ms: null,
  } satisfies Partial<MicrodollarUsageContext>;
  const clientAttributed =
    validateFeatureHeader(request.headers.get(FEATURE_HEADER)) !== null ||
    Boolean(xKiloCodeVersion);
  return { context, clientAttributed };
}
