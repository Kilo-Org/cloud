import { OPENAI_CHATGPT_PROVIDER_ID } from '@kilocode/app-shared/byok-credentials';
import { apiKindLabel } from '@/lib/api-kind-labels';
import { byokKeyLabel, getByokProviderDisplayName } from '@/lib/byok/provider-names';
import { isByokPrivateProviderId } from '@kilocode/db/schema-types';
import { ChatGptSharingLimitCodeSchema } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/usage-limit';
import type {
  ByokCandidateSkipReason,
  PartnerSkipReason,
  ProviderRoutingDecision,
  RoutingDecisionStep,
} from '@kilocode/web-shared/lib/ai-gateway/providers/routing-decision';
import type { ProviderType } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import { normalizePublicInferenceProvider } from '@/lib/public-inference-provider';
import type {
  RequestLogRouteFailoverAttempt,
  RequestLogKiloCreditsFallbackReason,
  RequestLogNotSentReason,
  RequestLogRoutingResult,
  RequestLogRoutingStep,
} from '@/lib/request-logs/routing-details';

export type StepTone = 'selected' | 'skipped' | 'rejected' | 'deferred' | 'info';

export function upstreamErrorLabel(provider: string | undefined, code: string): string {
  if (
    provider === OPENAI_CHATGPT_PROVIDER_ID &&
    ChatGptSharingLimitCodeSchema.safeParse(code).success
  ) {
    return 'ChatGPT usage limit reached';
  }
  return 'Provider error';
}

type DescribedStep = {
  title: string;
  detail: string;
  tone: StepTone;
};

type DescribedResult = {
  title: string;
  paidBy: string | null;
};

type DescribedUnsentResult = {
  title: string;
  detail: string | null;
};

type RoutingDecisionByokCandidate = ProviderRoutingDecision['byok_candidates'][number];
type RoutingDecisionResult = ProviderRoutingDecision['result'];
type Payer = NonNullable<Extract<RoutingDecisionResult, { kind: 'provider' }>['payer']>;
type RoutingGateway = Extract<RoutingDecisionStep, { step: 'kilo' }>['gateway'];
type ChatGptSkipOnlyReason = Extract<ChatGptSkipReason, 'disabled'>;
type ChatGptSkipReason = Extract<
  RoutingDecisionStep,
  { step: 'chatgpt'; outcome: 'skipped' }
>['reason'];
type PromotionalModelRejectionReason = Extract<
  RoutingDecisionStep,
  { step: 'custom-llm'; outcome: 'rejected' }
>['reason'];
type PrivateProviderRejectionReason = Exclude<
  Extract<RoutingDecisionStep, { step: 'direct-byok-model'; outcome: 'rejected' }>['reason'],
  'catalog-only'
>;
type RejectedResultKind = Exclude<RoutingDecisionResult['kind'], 'provider'>;

const GATEWAY_NAMES: Record<RoutingGateway, string> = {
  openrouter: 'OpenRouter',
  vercel: 'Vercel AI Gateway',
};

const BYOK_SKIP_REASON_LABELS: Record<ByokCandidateSkipReason, string> = {
  'unsupported-api-kind': 'Does not support this API',
  disabled: 'Key disabled',
  'not-catalog-mode': 'Key uses provider model IDs',
  'model-unavailable': 'Model not offered through this gateway',
  'provider-settings': 'Excluded by provider settings',
  'ignored-by-request': 'Provider ignored by the request',
  'unusable-credential': 'Credential unusable',
  'unreadable-credential': 'Credential could not be decrypted',
};

const PRIVATE_PROVIDER_SKIP_REASON_LABELS: Partial<Record<ByokCandidateSkipReason, string>> = {
  disabled: 'Private provider disabled',
  'not-catalog-mode': 'Private provider serves this model under its own model ID',
};

const BYOK_OUTCOME_LABELS: Record<RoutingDecisionByokCandidate['outcome'] | 'failed', string> = {
  selected: 'Selected',
  skipped: 'Skipped',
  unreached: 'Not reached',
  failed: 'Failed',
};

const PAYER_LABELS: Record<
  Exclude<Payer, 'kilo' | 'custom-llm-credential' | 'owner-byok-key'>,
  string
> = {
  none: 'Nobody',
  'chatgpt-subscription': 'ChatGPT account',
  'customer-claude-organization': 'Claude organization',
};

const PROMOTIONAL_MODEL_PROVIDER = "the promotional model's provider";

const SENT_TO_LABELS: Record<
  // Stored routing decisions can still name a removed route: Inception, and Mistral (autocomplete).
  Exclude<ProviderType, 'direct-byok' | 'partner'> | 'inception' | 'mistral',
  string
> = {
  openrouter: 'OpenRouter',
  vercel: 'Vercel AI Gateway',
  inception: 'Inception',
  mistral: 'Mistral',
  [OPENAI_CHATGPT_PROVIDER_ID]: 'OpenAI (ChatGPT)',
  'claude-billing': 'Anthropic (Claude organization)',
  custom: PROMOTIONAL_MODEL_PROVIDER,
  'custom-public': PROMOTIONAL_MODEL_PROVIDER,
  'dev-tools': 'Development tools',
};

const REJECTED_RESULT_LABELS: Record<RejectedResultKind, string> = {
  'chatgpt-reconnect': 'Rejected: the ChatGPT connection must be reconnected',
  'chatgpt-connection-unreadable': 'Rejected: the ChatGPT connection could not be decrypted',
  'byok-key-unreadable': 'Rejected: the BYOK key could not be decrypted',
  'claude-billing-unavailable': 'Rejected: Claude organization billing is unavailable',
  'claude-billing-reconnect': 'Rejected: the Claude organization must be linked again',
  'custom-llm-unavailable': 'Rejected: the promotional model is unavailable',
  'custom-llm-credential-unreadable':
    'Rejected: the promotional model credentials could not be decrypted',
  'byok-private-provider-unavailable': 'Rejected: the private provider is unavailable',
  'direct-byok-catalog-only':
    'Rejected: the key or private provider only serves Kilo catalog model IDs',
  'byok-kilo-credits-fallback-refused':
    'Rejected: BYOK could not serve the request and falling back to Kilo credits is off',
};

const NOT_SENT_LABELS: Record<RequestLogNotSentReason, string> = {
  'enkrypt-block': 'Not sent: blocked by the Enkrypt input guardrail',
  'enkrypt-unavailable': 'Not sent: the Enkrypt input guardrail was unavailable',
  'rejected-before-guardrail': 'Not sent: rejected before the Enkrypt input guardrail verdict',
};

const PROMOTIONAL_MODEL_REJECTION_LABELS: Record<PromotionalModelRejectionReason, string> = {
  'country-denied': 'This promotional model is not available in the country the request came from.',
  'not-eligible': 'This promotional model is not available to this user.',
  'invalid-credentials': 'This promotional model is temporarily unavailable.',
  'unreadable-credential': "This promotional model's credentials could not be decrypted.",
};

function lookup(labels: Record<string, string>, value: string): string {
  return Object.hasOwn(labels, value) ? labels[value] : value;
}

/** Only OpenRouter and Vercel AI Gateway are gateways; other providers are called directly. */
export function gatewayName(provider: string): string | null {
  return Object.hasOwn(GATEWAY_NAMES, provider) ? GATEWAY_NAMES[provider as RoutingGateway] : null;
}

/** A private provider is named by its provider id alone; every other BYOK provider is a key. */
function keyLabel(providerIds: string[]): string {
  const privateProviders = providerIds.filter(isByokPrivateProviderId);
  const keys = providerIds.filter(providerId => !isByokPrivateProviderId(providerId));
  const labels = privateProviders.map(getByokProviderDisplayName);
  if (keys.length > 0) labels.push(byokKeyLabel(keys.map(getByokProviderDisplayName)));
  return listOf(labels);
}

function listOf(names: string[]): string {
  return names.join(', ');
}

export function byokSkipReasonLabel(reason: string, providerId: string): string {
  if (
    isByokPrivateProviderId(providerId) &&
    Object.hasOwn(PRIVATE_PROVIDER_SKIP_REASON_LABELS, reason)
  ) {
    return (
      PRIVATE_PROVIDER_SKIP_REASON_LABELS[reason as ByokCandidateSkipReason] ??
      lookup(BYOK_SKIP_REASON_LABELS, reason)
    );
  }
  return lookup(BYOK_SKIP_REASON_LABELS, reason);
}

export function byokOutcomeLabel(outcome: string): string {
  return lookup(BYOK_OUTCOME_LABELS, outcome);
}

export function rejectedResultLabel(result: RequestLogRoutingResult): string {
  return lookup(REJECTED_RESULT_LABELS, result.kind);
}

/** Kilo bills both its gateway and promotional models, so their payer is Kilo credits or free. */
function paidByLabel(result: RequestLogRoutingResult): string | null {
  const payer = result.payer;
  if (!payer) return null;
  switch (payer) {
    case 'kilo':
    case 'custom-llm-credential':
      return result.is_free ? 'Free' : 'Kilo credits';
    case 'owner-byok-key': {
      const providerIds = result.byok_provider_ids ?? [];
      return providerIds.length > 0 ? keyLabel(providerIds) : 'BYOK key';
    }
    default:
      return lookup(PAYER_LABELS, payer);
  }
}

/** The partner a partner-first Kilo route sent the request to, from its `kilo` step. */
export function partnerInferenceProviderOf(
  steps: readonly RequestLogRoutingStep[]
): string | undefined {
  return steps.find(step => step.step === 'kilo')?.partner_inference_provider;
}

/** The display name of a partner, or a generic label when the routing record does not name it.
 * End users never see the word partner; the request log calls it a direct provider. */
export function partnerName(partnerInferenceProvider: string | undefined): string {
  return partnerInferenceProvider
    ? normalizePublicInferenceProvider(partnerInferenceProvider).name
    : 'the direct provider';
}

function selectedProviderName(
  result: RequestLogRoutingResult,
  partnerInferenceProvider: string | undefined
): string | null {
  const providerType = result.provider_type;
  if (!providerType) return null;
  if (providerType === 'partner') return partnerName(partnerInferenceProvider);
  if (providerType === 'direct-byok') {
    const providerIds = result.byok_provider_ids ?? [];
    return providerIds.length > 0
      ? listOf(providerIds.map(getByokProviderDisplayName))
      : 'the BYOK provider';
  }
  return lookup(SENT_TO_LABELS, providerType);
}

export function describeResult(
  result: RequestLogRoutingResult,
  partnerInferenceProvider?: string
): DescribedResult {
  const provider = selectedProviderName(result, partnerInferenceProvider);
  return {
    title: provider ? `Sent to ${provider}` : 'Provider selected',
    paidBy: paidByLabel(result),
  };
}

/** Nothing was sent, so nobody paid; the detail names the provider Kilo had selected. */
export function describeUnsentResult(
  result: RequestLogRoutingResult,
  reason: RequestLogNotSentReason,
  partnerInferenceProvider?: string
): DescribedUnsentResult {
  const provider = selectedProviderName(result, partnerInferenceProvider);
  return {
    title: NOT_SENT_LABELS[reason],
    detail: provider ? `Would have been sent to ${provider}.` : null,
  };
}

function toneOf(outcome: string | undefined): StepTone {
  switch (outcome) {
    case 'selected':
    case 'skipped':
    case 'rejected':
    case 'deferred':
      return outcome;
    default:
      return 'info';
  }
}

function describePromotionalModel(step: RequestLogRoutingStep): string {
  if (step.outcome === 'selected') return 'The requested model is a promotional model.';
  if (step.outcome === 'rejected' && step.reason) {
    return lookup(PROMOTIONAL_MODEL_REJECTION_LABELS, step.reason);
  }
  return 'The requested model is not a promotional model.';
}

/** Why an organization private provider could not serve its own model id, which no other route serves. */
const PRIVATE_PROVIDER_REJECTION_LABELS: Record<
  PrivateProviderRejectionReason,
  (privateProvider: string) => string
> = {
  'no-organization': () => 'Private providers are only available to organizations.',
  'no-key': privateProvider => `This organization has no ${privateProvider}.`,
  disabled: privateProvider => `The ${privateProvider} is disabled.`,
  'unknown-model': privateProvider => `The ${privateProvider} does not offer the requested model.`,
  'invalid-credentials': privateProvider =>
    `The ${privateProvider}'s credentials could not be used.`,
  'unreadable-credential': privateProvider =>
    `The ${privateProvider}'s credentials could not be decrypted.`,
};

function isPrivateProviderStep(step: RequestLogRoutingStep): boolean {
  return step.provider_id !== undefined && isByokPrivateProviderId(step.provider_id);
}

function describeProviderModelId(step: RequestLogRoutingStep): string {
  const key = step.provider_id ? keyLabel([step.provider_id]) : 'BYOK key';
  if (step.outcome === 'selected') return `Served with the ${key}.`;
  if (step.outcome === 'rejected') {
    if (step.reason && Object.hasOwn(PRIVATE_PROVIDER_REJECTION_LABELS, step.reason)) {
      return PRIVATE_PROVIDER_REJECTION_LABELS[step.reason as PrivateProviderRejectionReason](key);
    }
    return step.catalog_model_id
      ? `The ${key} only serves Kilo catalog model IDs; request ${step.catalog_model_id} instead.`
      : `The ${key} only serves Kilo catalog model IDs.`;
  }
  if (step.reason === 'no-key') return `No ${key} is configured.`;
  if (step.reason === 'disabled') return `The ${key} is disabled.`;
  if (step.reason === 'unreadable-credential') {
    return `The ${key}'s credentials could not be decrypted.`;
  }
  return "The requested model is not a BYOK provider's own model ID.";
}

/** `disabled` is a skip reason only: a turned-off connection is never a fallback reason. */
const CHATGPT_SKIP_ONLY_REASON_LABELS: Record<ChatGptSkipOnlyReason, string> = {
  disabled: 'The ChatGPT connection is turned off or must be reconnected',
};

const CHATGPT_SKIP_REASON_LABELS: Record<
  Exclude<ChatGptSkipReason, ChatGptSkipOnlyReason | 'unavailable'>,
  string
> = {
  reconnect: 'The ChatGPT connection must be reconnected',
  'not-connected': 'The ChatGPT connection is not connected',
  'refresh-failed': 'The ChatGPT connection could not be refreshed',
  'connector-gone': 'The account that connected the ChatGPT connection is gone',
  'model-list-unavailable': 'Kilo could not check whether ChatGPT supports this model',
  'unsupported-api-kind': 'ChatGPT connections require the Responses API',
};

const CHATGPT_SKIP_LABELS: Partial<Record<ChatGptSkipReason, string>> = {
  ...CHATGPT_SKIP_ONLY_REASON_LABELS,
  ...CHATGPT_SKIP_REASON_LABELS,
};

function describeChatGpt(
  step: RequestLogRoutingStep,
  failure: FirstRouteFailure | undefined
): string {
  switch (step.outcome) {
    case 'selected':
      return failure?.providerType === OPENAI_CHATGPT_PROVIDER_ID
        ? failedFirstRouteDetail('ChatGPT connection', failure.next)
        : 'Served by the ChatGPT connection.';
    case 'rejected':
      return step.reason === 'unreadable-credential'
        ? 'The ChatGPT connection could not be decrypted.'
        : 'The ChatGPT connection must be reconnected.';
    case 'deferred':
      return 'A higher-ranked BYOK key serves this model, so the connection was not checked.';
    default:
      return step.reason && Object.hasOwn(CHATGPT_SKIP_LABELS, step.reason)
        ? `${CHATGPT_SKIP_LABELS[step.reason as ChatGptSkipReason]}.`
        : 'No ChatGPT connection is available.';
  }
}

function describeByokKey(step: RequestLogRoutingStep, failedOver: FailedOver): string {
  if (step.outcome === 'selected') {
    const key = step.provider_id ? keyLabel([step.provider_id]) : 'BYOK key';
    const through = step.route === 'vercel-byok' ? ' through Vercel AI Gateway' : '';
    if (failedOver === 'kilo-credits') {
      return `Tried the ${key}${through} first. It failed, so the request fell back to Kilo credits.`;
    }
    return failedOver
      ? `Tried the ${key}${through} first. It failed, so the request failed over to the next BYOK key.`
      : `Served with the ${key}${through}.`;
  }
  if (step.reason === 'unreadable-credential') {
    return 'None of the BYOK keys that serve this model could be decrypted.';
  }
  return step.reason === 'none-served'
    ? 'None of the BYOK keys could serve the request.'
    : 'No BYOK key can serve this model.';
}

const PARTNER_SKIP_REASON_LABELS: Record<PartnerSkipReason, string> = {
  'unsupported-api-kind': 'This API is not supported.',
  'server-features': 'The request uses plugins or server tools, which only the gateway runs.',
  'bounded-spending': 'The request carries a spend ceiling.',
  'openrouter-disabled': 'Excluded by the organization gateway settings.',
  'provider-settings': 'Excluded by provider settings.',
  'unsupported-reasoning-effort': 'The requested reasoning effort is not supported.',
  'invalid-credentials': "The direct provider's stored credentials could not be used.",
  'recent-upstream-error':
    'Kept session affinity with the fallback after an earlier error in this session.',
};

function describePartnerSkip(step: RequestLogRoutingStep): string {
  const reason = step.reason ? lookup(PARTNER_SKIP_REASON_LABELS, step.reason) : '';
  if (!step.partner_inference_provider) return reason;
  const partner = partnerName(step.partner_inference_provider);
  const lowered = reason.charAt(0).toLowerCase() + reason.slice(1);
  return `${partner} was skipped: ${lowered}`;
}

function describeKilo(step: RequestLogRoutingStep): string {
  const gateway = (step.gateway ? gatewayName(step.gateway) : null) ?? 'a Kilo gateway';
  if (step.partner_inference_provider) {
    const partner = partnerName(step.partner_inference_provider);
    return `Paid with Kilo credits, with ${partner} as the direct provider and ${gateway} as the fallback.`;
  }
  return `Paid with Kilo credits and routed through ${gateway}.`;
}

function describeUnservableReason(reason: RequestLogKiloCreditsFallbackReason): string {
  switch (reason.route) {
    case 'byok-key':
    case 'direct-byok-model': {
      const key = reason.provider_id ? keyLabel([reason.provider_id]) : 'BYOK key';
      switch (reason.reason) {
        case 'provider-settings':
          return `The ${key} is excluded by provider settings`;
        case 'unsupported-api-kind':
          return `The ${key} does not support this API`;
        case 'unreadable-credential':
          return `The ${key} could not be decrypted`;
        case 'unusable-credential':
          return `The ${key}'s credentials could not be used`;
      }
      break;
    }
    case 'chatgpt':
      switch (reason.reason) {
        case 'reconnect':
          return 'The ChatGPT connection must be reconnected';
        case 'unreadable-credential':
          return 'The ChatGPT connection could not be decrypted';
        default:
          if (Object.hasOwn(CHATGPT_SKIP_REASON_LABELS, reason.reason)) {
            return CHATGPT_SKIP_REASON_LABELS[
              reason.reason as Exclude<ChatGptSkipReason, ChatGptSkipOnlyReason | 'unavailable'>
            ];
          }
      }
      break;
    case 'claude-billing':
      if (reason.reason === 'unavailable') return 'The Claude organization link cannot bill';
      if (reason.reason === 'reconnect') return 'The Claude organization must be linked again';
      break;
  }
  return `${reason.route}: ${reason.reason}`;
}

/**
 * The same details render for organization and personal request logs, so the setting is named after
 * the record's owner; a record without a readable owner type gets neutral wording.
 */
function fallbackOwnerWording(ownerType: string | null | undefined): {
  scope: string;
  allows: string;
} {
  switch (ownerType) {
    case 'organization':
      return { scope: 'for this organization', allows: 'The organization allows' };
    case 'user':
      return { scope: 'for your account', allows: 'Your account allows' };
    default:
      return { scope: "in the owner's settings", allows: "The owner's setting allows" };
  }
}

/** Where the fall-back-to-Kilo-credits setting lives, such as "for this organization". */
export function kiloCreditsFallbackScope(ownerType: string | null | undefined): string {
  return fallbackOwnerWording(ownerType).scope;
}

/**
 * The clause that says why falling back to Kilo credits was allowed, for "because ...". Records
 * written before auto models were exempt carry no source and read as the owner's setting.
 */
export function kiloCreditsFallbackBecause(
  source: string | undefined,
  ownerType?: string | null
): string {
  return source === 'auto-model'
    ? 'auto models always fall back to Kilo credits'
    : `falling back is on ${kiloCreditsFallbackScope(ownerType)}`;
}

/** What a failover attempt ran on, which is not a BYOK key for a ChatGPT or Claude billing attempt. */
export function attemptRouteNoun(attempt: Pick<RequestLogRouteFailoverAttempt, 'provider_type'>): {
  singular: string;
  plural: string;
} {
  switch (attempt.provider_type) {
    case OPENAI_CHATGPT_PROVIDER_ID:
      return { singular: 'ChatGPT connection', plural: 'ChatGPT connections' };
    case 'claude-billing':
      return { singular: 'Claude organization link', plural: 'Claude organization links' };
    default:
      return { singular: 'BYOK key', plural: 'BYOK keys' };
  }
}

/** "The BYOK key failed", "2 BYOK keys failed", or "2 routes failed" for a mix, before the fallback. */
export function failedRoutesBeforeFallback(
  attempts: readonly RequestLogRouteFailoverAttempt[]
): string {
  const failed = attempts.filter(
    attempt => attempt.outcome !== 'served' && !isKiloCreditsFallbackAttempt(attempt)
  );
  const nouns = new Set(failed.map(attempt => attemptRouteNoun(attempt).singular));
  const [first] = failed;
  if (failed.length === 1 && first) return `The ${attemptRouteNoun(first).singular} failed`;
  if (nouns.size === 1 && first) return `${failed.length} ${attemptRouteNoun(first).plural} failed`;
  return `${failed.length} routes failed`;
}

function describeKiloCreditsFallback(
  step: RequestLogRoutingStep,
  fallbackSource: string | undefined,
  ownerType: string | null | undefined
): DescribedStep {
  const owner = fallbackOwnerWording(ownerType);
  const reasons = (step.reasons ?? []).map(describeUnservableReason);
  const cause = `BYOK could not serve this request${reasons.length > 0 ? `: ${reasons.join('; ')}` : ''}.`;
  if (step.outcome === 'refused') {
    return {
      title: 'Kilo credits fallback',
      detail: `${cause} Falling back to Kilo credits is off ${owner.scope}, so the request failed and Kilo credits were not used.`,
      tone: 'rejected',
    };
  }
  return {
    title: 'Kilo credits fallback',
    detail:
      fallbackSource === 'auto-model'
        ? `${cause} The request names an auto model, which always falls back to Kilo credits, so it continued on Kilo's route.`
        : `${cause} ${owner.allows} falling back to Kilo credits, so it continued on Kilo's route.`,
    tone: 'info',
  };
}

/** Whether the attempt ran on Kilo's route after every BYOK attempt failed, because the setting is on. */
export function isKiloCreditsFallbackAttempt(
  attempt: Pick<RequestLogRouteFailoverAttempt, 'kilo_credits_fallback'> | undefined
): boolean {
  return attempt?.kilo_credits_fallback === true;
}

/**
 * The result as the final attempt left it: that attempt's provider and keys, and Kilo credits as
 * payer when it ran on Kilo's route as the fallback.
 */
export function resultOfFinalAttempt(
  result: RequestLogRoutingResult,
  finalAttempt: RequestLogRouteFailoverAttempt | undefined
): RequestLogRoutingResult {
  if (!finalAttempt) return result;
  const served = {
    ...result,
    provider_type: finalAttempt.provider_type ?? result.provider_type,
    byok_provider_ids: finalAttempt.byok_provider_ids,
  };
  if (isKiloCreditsFallbackAttempt(finalAttempt)) {
    return { ...served, route: 'kilo', payer: 'kilo', is_free: false };
  }
  // A ChatGPT or Claude billing route that failed over to an owner key no longer bills its payer.
  const leftSubscription =
    (result.payer === 'chatgpt-subscription' || result.payer === 'customer-claude-organization') &&
    finalAttempt.byok_provider_ids.length > 0 &&
    finalAttempt.provider_type !== OPENAI_CHATGPT_PROVIDER_ID &&
    finalAttempt.provider_type !== 'claude-billing';
  return leftSubscription ? { ...served, payer: 'owner-byok-key' } : served;
}

/** The route that took the request after a ChatGPT or Claude billing route failed upstream. */
export type NextRouteAfterFailure = 'kilo-credits' | 'byok-key' | 'route' | 'none';

export type FirstRouteFailure = {
  /** The `provider_type` of the first attempt, which did not serve. */
  providerType: string;
  next: NextRouteAfterFailure;
};

/**
 * Whether the first attempt, on the ChatGPT connection or the Claude organization, failed, and
 * where the request went next. Null when the first attempt served or is neither of those.
 */
export function firstRouteFailureOf(
  attempts: readonly RequestLogRouteFailoverAttempt[]
): FirstRouteFailure | null {
  const [first, next] = attempts;
  if (!first || first.outcome === 'served') return null;
  if (
    first.provider_type !== OPENAI_CHATGPT_PROVIDER_ID &&
    first.provider_type !== 'claude-billing'
  ) {
    return null;
  }
  let after: NextRouteAfterFailure = 'none';
  if (next) {
    if (isKiloCreditsFallbackAttempt(next)) after = 'kilo-credits';
    else after = next.byok_provider_ids.length > 0 ? 'byok-key' : 'route';
  }
  return { providerType: first.provider_type, next: after };
}

const NEXT_ROUTE_LABELS: Record<Exclude<NextRouteAfterFailure, 'none'>, string> = {
  'kilo-credits': 'Kilo credits',
  'byok-key': 'the next BYOK key',
  route: 'the next route',
};

function failedFirstRouteDetail(route: string, next: NextRouteAfterFailure): string {
  return next === 'none'
    ? `Tried the ${route} first. It failed, and no other route took the request.`
    : `Tried the ${route} first. It failed, so the request moved on to ${NEXT_ROUTE_LABELS[next]}.`;
}

/** A partner route failed over to Kilo's gateway route, which Kilo also pays for. */
export function isPartnerFailover(attempts: readonly { provider_type?: string }[]): boolean {
  return attempts[0]?.provider_type === 'partner';
}

/**
 * `failedOver`: the selected BYOK key failed and the request moved on to the owner's next key, or
 * to Kilo credits when it is `'kilo-credits'` (the key was the only BYOK attempt).
 */
type FailedOver = boolean | 'kilo-credits';

export function describeStep(
  step: RequestLogRoutingStep,
  {
    failedOver = false,
    fallbackSource,
    ownerType,
    firstRouteFailure,
  }: {
    failedOver?: FailedOver;
    /** The first attempt, when it ran on the ChatGPT connection or Claude organization and failed. */
    firstRouteFailure?: FirstRouteFailure | null;
    /** Why falling back to Kilo credits was allowed, from the routing record. */
    fallbackSource?: string;
    /** The record's `owner_type`, which decides whose setting the fallback wording names. */
    ownerType?: string | null;
  } = {}
): DescribedStep {
  const tone = toneOf(step.outcome);
  switch (step.step) {
    case 'local-fake-llm':
      return { title: 'Local fake LLM', detail: 'Served by the local development model.', tone };
    case 'custom-llm':
      return { title: 'Promotional model', detail: describePromotionalModel(step), tone };
    case 'direct-byok-model':
      return {
        title: isPrivateProviderStep(step) ? 'Private provider model ID' : 'Provider model ID',
        detail: describeProviderModelId(step),
        tone,
      };
    case 'organization-policy': {
      const excluded = step.excluded_provider_ids ?? [];
      return {
        title: 'Organization policy',
        detail:
          excluded.length > 0
            ? `Excluded BYOK providers: ${listOf(excluded.map(getByokProviderDisplayName))}.`
            : 'No providers excluded.',
        tone: 'info',
      };
    }
    case 'managed-routes-only':
      return {
        title: 'Auto-routing benchmark',
        detail: 'BYOK and partner providers are not allowed for auto-routing benchmarks.',
        tone: 'info',
      };
    case 'chatgpt':
      return {
        title: 'ChatGPT connection',
        detail: describeChatGpt(step, firstRouteFailure ?? undefined),
        tone,
      };
    case 'claude-billing':
      return {
        title: 'Claude organization',
        detail:
          step.outcome === 'selected'
            ? firstRouteFailure?.providerType === 'claude-billing'
              ? failedFirstRouteDetail('linked Claude organization', firstRouteFailure.next)
              : 'Paid by the linked Claude organization.'
            : 'Claude organization billing is unavailable.',
        tone,
      };
    case 'byok-key':
      return { title: 'BYOK keys', detail: describeByokKey(step, failedOver), tone };
    case 'unsupported-api-kind': {
      const key = step.provider_id ? keyLabel([step.provider_id]) : 'BYOK key';
      const supported = step.supported_api_kinds?.map(apiKindLabel).join(' and ');
      return {
        title: 'BYOK key over another API',
        detail: `No key serves this API, so the request went to the ${key}${supported ? `, which supports ${supported}` : ''}.`,
        tone,
      };
    }
    case 'partner':
      return { title: 'Direct provider', detail: describePartnerSkip(step), tone };
    case 'kilo-credits-fallback':
      return describeKiloCreditsFallback(step, fallbackSource, ownerType);
    case 'kilo':
      return { title: 'Kilo credits', detail: describeKilo(step), tone };
    default:
      return {
        title: step.step,
        detail: [step.outcome, step.reason].filter(Boolean).join(': '),
        tone,
      };
  }
}
