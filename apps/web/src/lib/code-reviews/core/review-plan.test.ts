import type { CodeReviewAgentConfig, CodeReviewCouncilConfig } from '@kilocode/db/schema-types';
import {
  COUNCIL_SPECIALIST_PRESETS,
  presetToSpecialist,
} from '@kilocode/worker-utils/code-review-council';
import { buildCodeReviewPlan, type FrozenReviewGuidance } from './review-plan';

const council: CodeReviewCouncilConfig = {
  enabled: true,
  aggregation_strategy: 'majority',
  specialists: COUNCIL_SPECIALIST_PRESETS.map(presetToSpecialist),
};

const baseConfig = {
  review_style: 'balanced' as const,
  focus_areas: ['security', 'testing'],
  custom_instructions: 'Check the auth boundary first.',
  model_slug: 'test-model',
  thinking_effort: 'high',
} satisfies CodeReviewAgentConfig;

const frozenGuidance: FrozenReviewGuidance = {
  content: '# Repository policy\n\nFlag verified regressions only.',
  used: true,
  ref: 'main',
  truncated: false,
  imports: [
    {
      source: 'acme/guidelines:frontend.md',
      sha: 'a'.repeat(40),
      status: 'imported',
    },
  ],
};

describe('buildCodeReviewPlan', () => {
  it('resolves policy fields and a deterministic planHash', () => {
    const input = {
      config: { ...baseConfig, council },
      reviewType: 'council' as const,
      frozenGuidance,
      freeModel: false,
    };
    const first = buildCodeReviewPlan(input);
    const second = buildCodeReviewPlan({
      ...input,
      config: { ...baseConfig, council: { ...council } },
      frozenGuidance: {
        ...frozenGuidance,
        imports: frozenGuidance.imports.map(entry => ({ ...entry })),
      },
    });

    expect(first.resolvedModel).toBe('test-model');
    expect(first.thinkingEffort).toBe('high');
    expect(first.reviewStyle).toBe('balanced');
    expect(first.focusAreas).toEqual(['security', 'testing']);
    expect(first.customInstructions).toBe('Check the auth boundary first.');
    expect(first.council).toEqual({
      active: true,
      specialists: COUNCIL_SPECIALIST_PRESETS.map(presetToSpecialist).map(specialist => ({
        ...specialist,
        instructions: null,
        thinking_effort: null,
      })),
      aggregationStrategy: 'majority',
    });
    expect(first.guidance).toEqual(frozenGuidance);
    expect(first.freeModel).toBe(false);
    expect(first.planHash).toMatch(/^[0-9a-f]{64}$/);
    expect(second.planHash).toBe(first.planHash);
  });

  it('falls back to the default model and keeps council inactive outside council runs', () => {
    const plan = buildCodeReviewPlan({
      config: {
        ...baseConfig,
        model_slug: '',
        thinking_effort: null,
        council,
      },
      reviewType: 'standard',
      frozenGuidance,
      freeModel: false,
    });

    expect(plan.resolvedModel).toBe('anthropic/claude-sonnet-4.6');
    expect(plan.thinkingEffort).toBeNull();
    expect(plan.council.active).toBe(false);
    expect(plan.council.specialists).toEqual([]);
  });

  it('changes planHash when frozen guidance content or metadata changes', () => {
    const base = buildCodeReviewPlan({
      config: baseConfig,
      reviewType: 'standard',
      frozenGuidance,
      freeModel: false,
    });
    const changedContent = buildCodeReviewPlan({
      config: baseConfig,
      reviewType: 'standard',
      frozenGuidance: { ...frozenGuidance, content: '# Changed policy' },
      freeModel: false,
    });
    const changedMetadata = buildCodeReviewPlan({
      config: baseConfig,
      reviewType: 'standard',
      frozenGuidance: { ...frozenGuidance, ref: 'release' },
      freeModel: false,
    });
    const changedFreeModel = buildCodeReviewPlan({
      config: baseConfig,
      reviewType: 'standard',
      frozenGuidance,
      freeModel: true,
    });

    expect(changedContent.planHash).not.toBe(base.planHash);
    expect(changedMetadata.planHash).not.toBe(base.planHash);
    expect(changedFreeModel.planHash).not.toBe(base.planHash);
  });

  it('copies frozen guidance and focus areas so later input mutation cannot change the plan', () => {
    const inputGuidance: FrozenReviewGuidance = {
      ...frozenGuidance,
      imports: frozenGuidance.imports.map(entry => ({ ...entry })),
    };
    const inputFocus = ['security'];
    const plan = buildCodeReviewPlan({
      config: { ...baseConfig, focus_areas: inputFocus },
      reviewType: 'standard',
      frozenGuidance: inputGuidance,
      freeModel: false,
    });
    const originalHash = plan.planHash;

    inputFocus.push('performance');
    inputGuidance.content = '# Mutated';
    inputGuidance.imports[0].status = 'not_found';

    expect(plan.focusAreas).toEqual(['security']);
    expect(plan.guidance.content).toBe(frozenGuidance.content);
    expect(plan.guidance.imports[0].status).toBe('imported');
    expect(plan.planHash).toBe(originalHash);
  });
});
