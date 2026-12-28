import 'server-only';

import { createHmac } from 'crypto';
import type { CloudAgentCodeReview } from '@kilocode/db/schema';
import type {
  CodeReviewAgentConfig,
  CodeReviewCouncilConfig,
  CodeReviewCouncilResult,
  CouncilResultSpecialist,
} from '@kilocode/db/schema-types';
import {
  decideCouncilFromManifest,
  deriveSpecialistVote,
  enabledSpecialists,
  highestSeverityOf,
  parseCouncilResultManifest,
  resolveCouncilSpecialistSelection,
} from '@kilocode/worker-utils/code-review-council';
import { DEFAULT_CODE_REVIEW_MODEL } from '../core/constants';
import { getManualCodeReviewConfig } from '../manual-config';
import { setCodeReviewCouncilResult } from '../db/code-reviews';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';

/**
 * Derives the deterministic per-review manifest nonce embedded in the coordinator prompt's
 * marker header and required when parsing the completion callback. Uses HMAC-SHA256 keyed by
 * the callback token secret; refuses to derive a nonce without a configured secret.
 */
export function deriveCouncilManifestNonce(reviewId: string, callbackTokenSecret: string): string {
  if (!callbackTokenSecret) {
    throw new Error('CALLBACK_TOKEN_SECRET is not configured');
  }
  const material = `code-review-council-manifest:v1:${reviewId}`;
  return createHmac('sha256', callbackTokenSecret).update(material).digest('hex');
}

/**
 * Pure mapping: captures the council manifest from the final assistant message and joins each
 * configured specialist with its reported findings into the persisted `CodeReviewCouncilResult`.
 * The model reports findings only; this DERIVES each specialist's binary vote
 * (`deriveSpecialistVote`) and computes the aggregate decision.
 *
 * Decision semantics (v2):
 * - `advisory` governance always returns `decision: null` (no aggregate verdict, no gate),
 *   independent of whether the manifest was captured.
 * - `unanimous`/`majority` defer to `decideCouncilFromManifest`, which FAILS CLOSED to `block`
 *   on a missing/invalid manifest or on any missing specialist coverage.
 *
 * A specialist that did not return a reliable result is shown as `vote: null` ("no result"),
 * which is distinct from a `block` vote (a `block` vote means the specialist reported a critical).
 *
 * NOTE: the decision is not yet wired into the PR merge gate (`gateResult`), so a `block` does
 * not hard-block the PR today. Injecting the decision into the gate + PR summary is a follow-up.
 */
export function buildCouncilResult(params: {
  council: CodeReviewCouncilConfig;
  baseModel: string | null;
  baseThinkingEffort: string | null;
  lastAssistantMessageText: string | null | undefined;
  expectedNonce?: string | null;
}): CodeReviewCouncilResult {
  const { council, baseModel, baseThinkingEffort, lastAssistantMessageText, expectedNonce } =
    params;
  const members = enabledSpecialists(council);
  const strategy = council.aggregation_strategy;
  const configuredIds = members.map(member => member.id);
  const capture = parseCouncilResultManifest(
    lastAssistantMessageText,
    expectedNonce ? { expectedNonce } : undefined
  );

  const reportedById =
    capture.status === 'captured'
      ? new Map(
          capture.manifest.specialists.map(specialist => [specialist.specialistId, specialist])
        )
      : new Map();

  const resolvedBaseModel = baseModel || DEFAULT_CODE_REVIEW_MODEL;
  const specialists: CouncilResultSpecialist[] = members.map(member => {
    const reported = reportedById.get(member.id);
    const selection = resolveCouncilSpecialistSelection({
      specialist: member,
      baseModel: resolvedBaseModel,
      baseThinkingEffort,
    });
    return {
      id: member.id,
      role: member.role,
      name: member.name,
      // The model that actually ran this specialist, for display. Prefer the concrete model
      // the specialist REPORTED (resolves an "auto" slug to what really ran); fall back to
      // the model resolved for dispatch. The resolved value is what we hand cloud-agent-next
      // in `buildCouncilRuntimeAgents`, so the fallback still reflects the request even when
      // the specialist doesn't self-report.
      model: reported?.model ?? selection.model,
      // Same canonical fallback as `buildCouncilRuntimeAgents`: only inherit the base effort
      // when the specialist also inherits the base model (variants are model-specific).
      thinkingEffort: selection.thinkingEffort,
      // v2: vote + highest severity are DERIVED from the reported findings, never model-authored.
      // A specialist that did NOT report shows `vote: null` ("no result") — distinct from a
      // `block` vote (which means it reported a critical). The aggregate decision below still
      // fails closed on this missing coverage for enforcing modes.
      vote: reported ? deriveSpecialistVote(reported.findings) : null,
      highestSeverity: reported ? highestSeverityOf(reported.findings) : null,
      findings: reported?.findings ?? [],
    };
  });

  // Advisory → no aggregate verdict (null). Otherwise: a captured manifest decides via
  // `decideCouncilFromManifest` (coverage-checked, fail-closed); a missing/invalid manifest
  // (no coverage) fails closed to `block`.
  const decision =
    strategy === 'advisory'
      ? null
      : capture.status === 'captured'
        ? decideCouncilFromManifest(configuredIds, capture.manifest, strategy).decision
        : 'block';

  return { decision, aggregationStrategy: strategy, specialists };
}

/**
 * Pure: derives the council result for a completed review from its stored council config +
 * the final assistant message. Returns null when the review is not a council run or has no
 * council config (nothing to persist). No DB access. Requires a configured callback token
 * secret so the manifest nonce is always keyed; throws when it is absent.
 */
export function computeCouncilResultForReview(params: {
  review: CloudAgentCodeReview;
  lastAssistantMessageText: string | null | undefined;
  // Council-config source for AUTOMATED (webhook) reviews, which carry no `manual_config`.
  // Manual reviews resolve their council from `manual_config` and ignore this. Resolved + passed
  // by the caller (the status callback) because this function is pure/DB-free and also runs inside
  // the analytics completion transaction. Absent → automated council reviews persist no result.
  orgAgentConfig?: CodeReviewAgentConfig | null;
  callbackTokenSecret?: string | null;
}): CodeReviewCouncilResult | null {
  const { review, lastAssistantMessageText } = params;
  if (review.review_type !== 'council') return null;
  const agentConfig =
    getManualCodeReviewConfig(review)?.agentConfig ?? params.orgAgentConfig ?? null;
  const council = agentConfig?.council;
  if (!council) return null;

  const expectedNonce = deriveCouncilManifestNonce(review.id, params.callbackTokenSecret ?? '');

  return buildCouncilResult({
    council,
    baseModel: agentConfig.model_slug || DEFAULT_CODE_REVIEW_MODEL,
    baseThinkingEffort: agentConfig.thinking_effort ?? null,
    lastAssistantMessageText,
    expectedNonce,
  });
}

/**
 * Captures a completed council session's outcome and persists `council_result` for the
 * cloud UI. No-op when the review is not a council run or has no council config.
 *
 * Used only on the NON-analytics completion path — there this write runs BEFORE the review
 * is marked completed, so a thrown error fails the status callback and cloud-agent-next
 * redelivers it (retrying the write) rather than leaving a `completed` council run without a
 * result. `computeCouncilResultForReview` requires a configured callback token secret, and the
 * only failure after that is the DB write, which is exactly what we want to retry.
 *
 * The ANALYTICS completion path does NOT use this — it marks the parent completed inside a
 * transaction, so it persists `council_result` in that SAME transaction (atomic) instead;
 * otherwise a completed-but-council-write-failed run could never be repaired (redelivery
 * short-circuits on the already-terminal parent).
 */
export async function finalizeCouncilResultForReview(params: {
  review: CloudAgentCodeReview;
  lastAssistantMessageText: string | null | undefined;
  orgAgentConfig?: CodeReviewAgentConfig | null;
  callbackTokenSecret?: string | null;
}): Promise<CodeReviewCouncilResult | null> {
  const councilResult = computeCouncilResultForReview(params);
  if (!councilResult) return null;

  await setCodeReviewCouncilResult(params.review.id, councilResult);

  logExceptInTest('[finalize-council-result] Persisted council result', {
    reviewId: params.review.id,
    decision: councilResult.decision,
    specialistCount: councilResult.specialists.length,
  });

  return councilResult;
}
