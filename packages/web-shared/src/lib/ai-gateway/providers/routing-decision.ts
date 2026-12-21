import * as z from 'zod';
import { RoutingCandidateListSchema } from '@kilocode/usage-contracts';
import { ChatGptSharingLimitCodeSchema } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/usage-limit';
import {
  EnkryptGuardrailReportSchema,
  EnkryptOutputGuardrailReportSchema,
} from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/report';
import {
  UserByokProviderIdSchema,
  type UserByokProviderId,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import {
  GatewayChatApiKindSchema,
  ProviderTypeSchema,
  type ProviderType,
} from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import { KiloRequestFactsSchema } from '@kilocode/web-shared/lib/r2/upstream-id';
import { getByokKeyDefaultRank } from '@kilocode/web-shared/lib/ai-gateway/byok/route-order';
import type { KeyPlanStep } from '@kilocode/web-shared/lib/ai-gateway/providers/route-plan';

const ByokCandidateRouteSchema = z.enum(['direct-byok', 'vercel-byok', 'gateway-byok']);

const ByokCandidateSkipReasonSchema = z.enum([
  'unsupported-api-kind',
  'disabled',
  'not-catalog-mode',
  'model-unavailable',
  'provider-settings',
  'ignored-by-request',
  /** The key could not be decrypted, or authenticating with its upstream failed. */
  'unusable-credential',
  /** The KMS service did not open the key, such as during an outage. */
  'unreadable-credential',
]);

export type ByokCandidateSkipReason = z.infer<typeof ByokCandidateSkipReasonSchema>;

const RoutingDecisionByokCandidateSchema = z.object({
  route: ByokCandidateRouteSchema,
  provider_id: UserByokProviderIdSchema,
  /** The owner's chosen priority, or null when the key keeps its default order. */
  priority: z.number().nullable(),
  default_rank: z.number(),
  /** The key's position in the owner's whole key list, which orders the candidates. */
  route_order: z.number(),
  outcome: z.enum(['selected', 'skipped', 'unreached']),
  /**
   * Why the key was skipped. On a selected key, why it was used only as a fallback: the request
   * ignores its provider, or it does not serve the API kind and the request fails with that error.
   */
  reason: ByokCandidateSkipReasonSchema.optional(),
});

type RoutingDecisionByokCandidate = z.infer<typeof RoutingDecisionByokCandidateSchema>;

const PartnerSkipReasonSchema = z.enum([
  'unsupported-api-kind',
  'server-features',
  'bounded-spending',
  'openrouter-disabled',
  'provider-settings',
  'unsupported-reasoning-effort',
  'invalid-credentials',
  /** The partner's upstream failed earlier in the session; see `partner-upstream-error-cache.ts`. */
  'recent-upstream-error',
]);

export type PartnerSkipReason = z.infer<typeof PartnerSkipReasonSchema>;

const CustomLlmVisibilitySchema = z.enum(['public', 'private']);

/**
 * Why a BYOK route the owner configured for the request could not serve it, which makes the
 * request eligible for the owner's Kilo-credits fallback (see `kilo-credits-fallback.ts`).
 */
export const ByokUnservableReasonSchema = z.discriminatedUnion('route', [
  z.object({
    route: z.literal('byok-key'),
    provider_id: UserByokProviderIdSchema,
    /**
     * `provider-settings`: the request's or organization's provider settings keep a Vercel AI
     * Gateway key from serving the model. `unusable-credential`: authenticating with the key's
     * upstream failed before the request was sent.
     */
    reason: z.enum([
      'provider-settings',
      'unsupported-api-kind',
      'unreadable-credential',
      'unusable-credential',
    ]),
  }),
  z.object({
    route: z.literal('chatgpt'),
    /**
     * `not-connected`: the stored connection is not in the connected state. `refresh-failed`: a
     * transient token refresh failure. `connector-gone`: the account that connected the
     * organization's shared connection is gone. `unsupported-api-kind`: a connection is enabled
     * and the model is listed, but the API cannot use it. Credential health is not checked.
     * `model-list-unavailable`: the gateway could not verify whether the model is listed.
     */
    reason: z.enum([
      'not-connected',
      'reconnect',
      'unreadable-credential',
      'refresh-failed',
      'connector-gone',
      'unsupported-api-kind',
      'model-list-unavailable',
    ]),
  }),
  z.object({ route: z.literal('claude-billing'), reason: z.enum(['unavailable', 'reconnect']) }),
]);

export type ByokUnservableReason = z.infer<typeof ByokUnservableReasonSchema>;

/**
 * Steps in the order `getProvider` took them, ending at the one that decided the result. The local
 * fake LLM, organization policy and managed-routes-only steps are listed only when they applied.
 */
const RoutingDecisionStepSchema = z.union([
  z.object({ step: z.literal('local-fake-llm'), outcome: z.literal('selected') }),
  z.object({
    step: z.literal('custom-llm'),
    outcome: z.literal('skipped'),
    reason: z.literal('no-match'),
  }),
  z.object({
    step: z.literal('custom-llm'),
    outcome: z.literal('selected'),
    visibility: CustomLlmVisibilitySchema,
  }),
  z.object({
    step: z.literal('custom-llm'),
    outcome: z.literal('rejected'),
    visibility: CustomLlmVisibilitySchema,
    /** `unreadable-credential`: the KMS service did not open the stored credentials. */
    reason: z.enum([
      'country-denied',
      'not-eligible',
      'invalid-credentials',
      'unreadable-credential',
    ]),
  }),
  z.object({
    step: z.literal('direct-byok-model'),
    outcome: z.literal('skipped'),
    reason: z.literal('no-match'),
  }),
  /** `disabled`: the key exists but is disabled. */
  z.object({
    step: z.literal('direct-byok-model'),
    outcome: z.literal('skipped'),
    provider_id: z.string(),
    reason: z.enum(['no-key', 'disabled']),
  }),
  z.object({
    step: z.literal('direct-byok-model'),
    outcome: z.literal('selected'),
    provider_id: z.string(),
  }),
  z.object({
    step: z.literal('direct-byok-model'),
    outcome: z.literal('rejected'),
    provider_id: z.string(),
    reason: z.literal('catalog-only'),
    catalog_model_id: z.string().nullable(),
  }),
  /** An organization private provider's model id, which no other route serves, that its private provider cannot serve. */
  z.object({
    step: z.literal('direct-byok-model'),
    outcome: z.literal('rejected'),
    provider_id: z.string(),
    reason: z.enum([
      'no-organization',
      'no-key',
      'disabled',
      'unknown-model',
      'invalid-credentials',
    ]),
  }),
  /** The KMS service did not open the key of a direct BYOK model id, such as during an outage. */
  z.object({
    step: z.literal('direct-byok-model'),
    outcome: z.literal('rejected'),
    provider_id: z.string(),
    reason: z.literal('unreadable-credential'),
  }),
  z.object({ step: z.literal('organization-policy'), excluded_provider_ids: z.array(z.string()) }),
  /**
   * An auto-routing benchmark call (`managedRoutesOnly`): every route the owner pays for, and any
   * partner route, is passed over, and the `kilo` step follows.
   */
  z.object({ step: z.literal('managed-routes-only') }),
  z.object({ step: z.literal('chatgpt'), outcome: z.literal('selected') }),
  z.object({
    step: z.literal('chatgpt'),
    outcome: z.literal('rejected'),
    /**
     * `unreadable-credential`: the KMS service did not open the stored connection. `reconnect` is
     * only in older records; a terminally dead credential is now a skipped step.
     */
    reason: z.enum(['reconnect', 'unreadable-credential']),
  }),
  z.object({
    step: z.literal('chatgpt'),
    outcome: z.literal('skipped'),
    /**
     * `disabled`: the connection exists but its owner turned it off. Records written before
     * terminal failures stopped turning the row off also use it for those.
     * `reconnect`: the enabled connection's credential was terminally rejected.
     * The other reasons are those of `ByokUnservableReasonSchema`.
     */
    reason: z.enum([
      'unavailable',
      'disabled',
      'reconnect',
      'not-connected',
      'refresh-failed',
      'connector-gone',
      'unsupported-api-kind',
      'model-list-unavailable',
    ]),
  }),
  /** A catalog-mode key that serves ranks above the connection, so it is not checked. */
  z.object({
    step: z.literal('chatgpt'),
    outcome: z.literal('deferred'),
    reason: z.literal('catalog-key-serves'),
  }),
  z.object({ step: z.literal('claude-billing'), outcome: z.literal('selected') }),
  z.object({
    step: z.literal('claude-billing'),
    outcome: z.literal('rejected'),
    reason: z.enum(['unavailable', 'reconnect']),
  }),
  z.object({
    step: z.literal('claude-billing'),
    outcome: z.literal('skipped'),
    reason: z.literal('unavailable'),
  }),
  z.object({
    step: z.literal('byok-key'),
    outcome: z.literal('selected'),
    route: ByokCandidateRouteSchema,
    provider_id: UserByokProviderIdSchema,
  }),
  z.object({
    step: z.literal('byok-key'),
    outcome: z.literal('skipped'),
    reason: z.enum(['no-candidates', 'none-served']),
  }),
  /** The KMS service opened none of the keys that serve the request, such as during an outage. */
  z.object({
    step: z.literal('byok-key'),
    outcome: z.literal('rejected'),
    reason: z.literal('unreadable-credential'),
  }),
  z.object({
    step: z.literal('unsupported-api-kind'),
    outcome: z.literal('selected'),
    provider_id: UserByokProviderIdSchema,
    supported_api_kinds: z.array(GatewayChatApiKindSchema),
  }),
  /** A partner for the model exists but may not serve the request; see `CustomLlmPartnerSchema`. */
  z.object({
    step: z.literal('partner'),
    outcome: z.literal('skipped'),
    partner_inference_provider: z.string(),
    reason: PartnerSkipReasonSchema,
  }),
  /**
   * A BYOK route the owner configured could not serve the request. `fell-back`: the owner's
   * setting allows Kilo credits, so routing continued to Kilo's route. `refused`: it does not, so
   * the request failed.
   */
  z.object({
    step: z.literal('kilo-credits-fallback'),
    outcome: z.enum(['fell-back', 'refused']),
    reasons: z.array(ByokUnservableReasonSchema),
  }),
  z.object({
    step: z.literal('kilo'),
    outcome: z.literal('selected'),
    gateway: z.enum(['vercel', 'openrouter']),
    bounded_spending: z.boolean(),
    kilo_ignored_providers: z.array(z.string()),
    /** Set when a partner serves the request first, with the gateway as its failover. */
    partner_inference_provider: z.string().optional(),
  }),
]);

export type RoutingDecisionStep = z.infer<typeof RoutingDecisionStepSchema>;

const SelectedRouteSchema = z.enum([
  'local-fake-llm',
  'custom-llm',
  'direct-byok-model',
  'chatgpt',
  'claude-billing',
  ...ByokCandidateRouteSchema.options,
  'unsupported-api-kind',
  'kilo',
]);

type SelectedRoute = z.infer<typeof SelectedRouteSchema>;

/** Whose account the upstream provider bills. */
const PayerSchema = z.enum([
  'none',
  'custom-llm-credential',
  'owner-byok-key',
  'chatgpt-subscription',
  'customer-claude-organization',
  'kilo',
]);

type Payer = z.infer<typeof PayerSchema>;

const RoutingDecisionResultSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('provider'),
    route: SelectedRouteSchema.nullable(),
    provider_type: ProviderTypeSchema,
    byok_provider_ids: z.array(UserByokProviderIdSchema),
    payer: PayerSchema.nullable(),
    is_free: z.boolean(),
  }),
  z.object({
    kind: z.enum([
      /** Only in older records: a terminally dead ChatGPT credential is now unservable. */
      'chatgpt-reconnect',
      'chatgpt-connection-unreadable',
      'byok-key-unreadable',
      'claude-billing-unavailable',
      'claude-billing-reconnect',
      'custom-llm-unavailable',
      'custom-llm-credential-unreadable',
      'byok-private-provider-unavailable',
      'direct-byok-catalog-only',
      /** A BYOK route could not serve and the owner's setting does not allow Kilo credits. */
      'byok-kilo-credits-fallback-refused',
    ]),
  }),
]);

type RoutingDecisionResult = z.infer<typeof RoutingDecisionResultSchema>;

const ProviderRoutingDecisionSchema = z.object({
  requested_model: z.string(),
  api_kind: GatewayChatApiKindSchema,
  owner_type: z.enum(['user', 'organization', 'anonymous']),
  /**
   * The owner's "fall back to Kilo credits when BYOK cannot serve" setting as the request applied
   * it. Absent for anonymous requests and for records written before the setting existed.
   */
  byok_kilo_credits_fallback: z.boolean().optional(),
  /**
   * Why falling back was allowed or not: the owner's `setting`, or an `auto-model` request, which
   * always may fall back. Absent on records written before auto models were exempt.
   */
  byok_kilo_credits_fallback_source: z.enum(['setting', 'auto-model']).optional(),
  steps: z.array(RoutingDecisionStepSchema),
  byok_candidates: z.array(RoutingDecisionByokCandidateSchema),
  result: RoutingDecisionResultSchema,
});

export type ProviderRoutingDecision = z.infer<typeof ProviderRoutingDecisionSchema>;

const RouteFailoverAttemptSchema = z.object({
  provider_type: ProviderTypeSchema,
  byok_provider_ids: z.array(UserByokProviderIdSchema),
  status: z.number().int(),
  /** A machine-readable code from the error body, such as `rate_limit_error`; never its message. */
  error_code: z.string().optional(),
  /** Until the attempt returned, including any bounded check for a streamed refusal. */
  duration_ms: z.number().int().nonnegative(),
  /** `failed-over`: another route was tried. The last attempt is `served` or `failed`. */
  outcome: z.enum(['failed-over', 'served', 'failed']),
  /**
   * On a final `failed` attempt, why no further route was tried. `no-keys-left` means no
   * remaining route could serve the request.
   */
  stop_reason: z
    .enum(['no-keys-left', 'budget-exhausted', 'client-disconnected', 'model-unavailable'])
    .optional(),
  /**
   * The attempt ran on Kilo's own route, paid with Kilo credits, because every BYOK attempt before
   * it failed and the owner's setting allows the fallback.
   */
  kilo_credits_fallback: z.literal(true).optional(),
});

export type RouteFailoverAttempt = z.infer<typeof RouteFailoverAttemptSchema>;

/** A `<usage_id>.json` object in the AI provider metadata bucket. */
export const KiloRoutingDecisionRecordSchema = ProviderRoutingDecisionSchema.extend({
  schema_version: z.literal(1),
  /** The `microdollar_usage` and `microdollar_usage_metadata` id of the request. */
  usage_id: z.uuid(),
  created_at: z.iso.datetime(),
  vercel: z
    .object({
      metadata: z.record(z.string(), z.unknown()),
    })
    .optional(),
  /** The organization's Enkrypt input guardrail, when it applied to the request. */
  enkrypt: EnkryptGuardrailReportSchema.optional(),
  /**
   * The organization's Enkrypt output guardrail, when it applied to the response. Gateways no
   * longer write it since output guardrail support was removed, but records archived before then
   * carry it, and support may be re-added in the future.
   */
  enkrypt_output: EnkryptOutputGuardrailReportSchema.optional(),
  /** Ordered attempts for all route failovers, including partner fallback. The v1 field name predates partner routes. */
  byok_failover_attempts: z.array(RouteFailoverAttemptSchema).optional(),
  /** Allowlisted error from the final response. Recovered errors belong only to their attempt. */
  upstream_error_code: ChatGptSharingLimitCodeSchema.optional(),
  /** Kilo's own facts about the request, such as the upstream response id. Absent on older records. */
  kilo: KiloRequestFactsSchema.extend({
    /** Auto model ranking in engine order, distinct from BYOK routes. */
    routing_candidates: RoutingCandidateListSchema.optional(),
  }).optional(),
});

export type KiloRoutingDecisionRecord = z.infer<typeof KiloRoutingDecisionRecordSchema>;

/** The parts of a `getProvider` result the decision reports. */
type DecidedProviderResult =
  | {
      kind: 'provider';
      provider: { type: ProviderType };
      userByok: { providerId: UserByokProviderId }[] | null;
      isFree: boolean;
    }
  | Exclude<RoutingDecisionResult, { kind: 'provider' }>;

type SelectedStep = Extract<RoutingDecisionStep, { outcome: 'selected' }>;

function isSelectedStep(step: RoutingDecisionStep): step is SelectedStep {
  return 'outcome' in step && step.outcome === 'selected';
}

function selectedRouteOf(step: SelectedStep): SelectedRoute {
  return step.step === 'byok-key' ? step.route : step.step;
}

function payerOf(route: SelectedRoute): Payer {
  switch (route) {
    case 'local-fake-llm':
      return 'none';
    case 'custom-llm':
      return 'custom-llm-credential';
    case 'chatgpt':
      return 'chatgpt-subscription';
    case 'claude-billing':
      return 'customer-claude-organization';
    case 'kilo':
      return 'kilo';
    case 'direct-byok-model':
    case 'direct-byok':
    case 'vercel-byok':
    case 'gateway-byok':
    case 'unsupported-api-kind':
      return 'owner-byok-key';
  }
}

/**
 * Collects the steps and BYOK candidates of one `getProvider` call. It holds provider and route
 * identifiers only, never key material, credentials, or request content.
 */
export function createRoutingDecisionRecorder(
  request: Pick<
    ProviderRoutingDecision,
    | 'requested_model'
    | 'api_kind'
    | 'owner_type'
    | 'byok_kilo_credits_fallback'
    | 'byok_kilo_credits_fallback_source'
  >
) {
  const steps: RoutingDecisionStep[] = [];
  let keySteps: KeyPlanStep[] = [];
  let candidates: RoutingDecisionByokCandidate[] = [];

  return {
    step(step: RoutingDecisionStep) {
      steps.push(step);
    },
    /** Lists the key steps of the route plan as candidates, none reached yet. */
    recordByokCandidates(planKeySteps: readonly KeyPlanStep[]) {
      keySteps = [...planKeySteps];
      candidates = keySteps.map(({ route, key, routeOrder }) => ({
        route,
        provider_id: key.providerId,
        priority: key.priority ?? null,
        default_rank: getByokKeyDefaultRank(key.providerId),
        route_order: routeOrder,
        outcome: 'unreached',
      }));
    },
    /** A selected key keeps the reason it was skipped at its own rank. */
    markByokCandidate(
      step: KeyPlanStep,
      outcome: RoutingDecisionByokCandidate['outcome'],
      reason?: ByokCandidateSkipReason
    ) {
      const index = keySteps.indexOf(step);
      const candidate = candidates[index];
      if (!candidate) return;
      candidates[index] = { ...candidate, outcome, ...(reason ? { reason } : {}) };
    },
    finish(result: DecidedProviderResult): ProviderRoutingDecision {
      let decisionResult: RoutingDecisionResult;
      if (result.kind === 'provider') {
        const selected = steps.findLast(isSelectedStep);
        const route = selected ? selectedRouteOf(selected) : null;
        decisionResult = {
          kind: 'provider',
          route,
          provider_type: result.provider.type,
          byok_provider_ids: result.userByok?.map(byok => byok.providerId) ?? [],
          payer: route ? payerOf(route) : null,
          is_free: result.isFree,
        };
      } else {
        decisionResult = { kind: result.kind };
      }
      return { ...request, steps, byok_candidates: candidates, result: decisionResult };
    },
  };
}

export type RoutingDecisionRecorder = ReturnType<typeof createRoutingDecisionRecorder>;
