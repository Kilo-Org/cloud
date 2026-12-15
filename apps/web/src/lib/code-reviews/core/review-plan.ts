import { createHash } from 'node:crypto';
import type {
  CodeReviewAgentConfig,
  CodeReviewCouncilConfig,
  CodeReviewType,
  CouncilAggregationStrategy,
  CouncilSpecialist,
  ReviewGuidelineImport,
} from '@kilocode/db/schema-types';
import { DEFAULT_COUNCIL_AGGREGATION_STRATEGY } from '@kilocode/db/schema-types';
import { enabledSpecialists, isCouncilActive } from '@kilocode/worker-utils/code-review-council';
import { DEFAULT_CODE_REVIEW_MODEL } from './constants';

export type FrozenReviewGuidance = {
  content: string | null;
  used: boolean;
  ref: string | null;
  truncated: boolean;
  imports: ReviewGuidelineImport[];
};

export type BuildCodeReviewPlanInput = {
  config: Pick<
    CodeReviewAgentConfig,
    | 'review_style'
    | 'focus_areas'
    | 'custom_instructions'
    | 'model_slug'
    | 'thinking_effort'
    | 'council'
  >;
  /** The run's review type; council policy applies only when this is 'council' and the council config is active. */
  reviewType?: CodeReviewType | null;
  /**
   * Frozen REVIEW.md guidance resolved before planning. The builder never fetches branch heads or
   * expands extends imports itself.
   */
  frozenGuidance?: FrozenReviewGuidance | null;
  /** Whether the resolved model is free. The caller resolves this with the shared isFreeModel check. */
  freeModel: boolean;
};

export type CodeReviewPlan = {
  resolvedModel: string;
  thinkingEffort: string | null;
  reviewStyle: CodeReviewAgentConfig['review_style'];
  focusAreas: string[];
  customInstructions: string | null;
  council: {
    active: boolean;
    specialists: CouncilSpecialist[];
    aggregationStrategy: CouncilAggregationStrategy;
  };
  freeModel: boolean;
  guidance: FrozenReviewGuidance;
  planHash: string;
};

function normalizeFrozenGuidance(
  guidance: FrozenReviewGuidance | null | undefined
): FrozenReviewGuidance {
  if (!guidance) {
    return { content: null, used: false, ref: null, truncated: false, imports: [] };
  }
  return {
    content: guidance.content,
    used: guidance.used,
    ref: guidance.ref,
    truncated: guidance.truncated,
    imports: guidance.imports.map(entry => ({
      source: entry.source,
      sha: entry.sha,
      status: entry.status,
    })),
  };
}

function cloneSpecialist(specialist: CouncilSpecialist): CouncilSpecialist {
  return {
    id: specialist.id,
    role: specialist.role,
    name: specialist.name,
    enabled: specialist.enabled,
    required: specialist.required,
    lens: specialist.lens,
    instructions: specialist.instructions ?? null,
    model_slug: specialist.model_slug,
    thinking_effort: specialist.thinking_effort ?? null,
  };
}

export function buildCodeReviewPlan(input: BuildCodeReviewPlanInput): CodeReviewPlan {
  const config = input.config;
  const resolvedModel = config.model_slug || DEFAULT_CODE_REVIEW_MODEL;
  const thinkingEffort = config.thinking_effort ?? null;
  const reviewStyle = config.review_style;
  const focusAreas = [...config.focus_areas];
  const customInstructions = config.custom_instructions ?? null;
  const councilActive = input.reviewType === 'council' && isCouncilActive(config.council);
  const councilConfig: CodeReviewCouncilConfig | undefined = config.council;
  const councilSpecialists: CouncilSpecialist[] = councilActive
    ? enabledSpecialists(councilConfig as CodeReviewCouncilConfig).map(cloneSpecialist)
    : [];
  const aggregationStrategy =
    councilConfig?.aggregation_strategy ?? DEFAULT_COUNCIL_AGGREGATION_STRATEGY;
  const guidance = normalizeFrozenGuidance(input.frozenGuidance);

  const hashInput = {
    version: 1,
    resolvedModel,
    thinkingEffort,
    reviewStyle,
    focusAreas,
    customInstructions,
    council: {
      active: councilActive,
      aggregationStrategy,
      specialists: councilSpecialists,
    },
    freeModel: input.freeModel,
    guidance,
  };
  const planHash = createHash('sha256').update(JSON.stringify(hashInput)).digest('hex');

  return {
    resolvedModel,
    thinkingEffort,
    reviewStyle,
    focusAreas,
    customInstructions,
    council: {
      active: councilActive,
      specialists: councilSpecialists,
      aggregationStrategy,
    },
    freeModel: input.freeModel,
    guidance,
    planHash,
  };
}
