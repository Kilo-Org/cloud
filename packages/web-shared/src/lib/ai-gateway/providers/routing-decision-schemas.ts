import * as z from 'zod';
import { UserByokProviderIdSchema } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import {
  GatewayChatApiKindSchema,
  ProviderTypeSchema,
} from '@kilocode/web-shared/lib/ai-gateway/providers/types';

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

export const RoutingDecisionByokCandidateSchema = z.object({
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

export type RoutingDecisionByokCandidate = z.infer<typeof RoutingDecisionByokCandidateSchema>;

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
export const RoutingDecisionStepSchema = z.union([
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

export type SelectedRoute = z.infer<typeof SelectedRouteSchema>;

/** Whose account the upstream provider bills. */
const PayerSchema = z.enum([
  'none',
  'custom-llm-credential',
  'owner-byok-key',
  'chatgpt-subscription',
  'customer-claude-organization',
  'kilo',
]);

export type Payer = z.infer<typeof PayerSchema>;

export const RoutingDecisionResultSchema = z.discriminatedUnion('kind', [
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

export type RoutingDecisionResult = z.infer<typeof RoutingDecisionResultSchema>;

export const RouteFailoverAttemptSchema = z.object({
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
