import * as z from 'zod';
import { ChatGptSharingLimitCodeSchema } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/usage-limit';
import {
  EnkryptGuardrailReportSchema,
  EnkryptOutputGuardrailReportSchema,
} from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/report';
import type { UserByokProviderId } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import {
  GatewayChatApiKindSchema,
  type ProviderType,
} from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import {
  ByokUnservableReasonSchema,
  RoutingDecisionByokCandidateSchema,
  RoutingDecisionResultSchema,
  RoutingDecisionStepSchema,
  RouteFailoverAttemptSchema,
  type ByokCandidateSkipReason,
  type Payer,
  type RoutingDecisionByokCandidate,
  type RoutingDecisionResult,
  type RoutingDecisionStep,
  type SelectedRoute,
} from '@kilocode/web-shared/lib/ai-gateway/providers/routing-decision-schemas';
import { KiloRequestFactsSchema } from '@kilocode/web-shared/lib/r2/upstream-id';
import { getByokKeyDefaultRank } from '@kilocode/web-shared/lib/ai-gateway/byok/route-order';
import type { KeyPlanStep } from '@kilocode/web-shared/lib/ai-gateway/providers/route-plan';

export {
  ByokUnservableReasonSchema,
  RoutingDecisionByokCandidateSchema,
  RoutingDecisionResultSchema,
  RoutingDecisionStepSchema,
  RouteFailoverAttemptSchema,
};
export type {
  ByokCandidateSkipReason,
  ByokUnservableReason,
  PartnerSkipReason,
  RouteFailoverAttempt,
  RoutingDecisionStep,
} from '@kilocode/web-shared/lib/ai-gateway/providers/routing-decision-schemas';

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
  kilo: KiloRequestFactsSchema.optional(),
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
