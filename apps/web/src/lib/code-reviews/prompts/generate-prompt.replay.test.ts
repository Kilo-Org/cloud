import type { CodeReviewAgentConfig, CodeReviewCouncilConfig } from '@kilocode/db/schema-types';
import {
  COUNCIL_SPECIALIST_PRESETS,
  presetToSpecialist,
} from '@kilocode/worker-utils/code-review-council';
import DEFAULT_PROMPT_TEMPLATE_GITHUB from './default-prompt-template.json';
import {
  FREE_MODEL_OUTPUT_BUDGET,
  composeProviderReviewPrompt,
  composeReplayReviewPrompt,
} from './generate-prompt';
import { formatRepositoryReviewInstructions } from './repository-review-instructions';
import { buildCodeReviewPlan, type FrozenReviewGuidance } from '../core/review-plan';

const baseConfig = {
  review_style: 'balanced' as const,
  focus_areas: ['security', 'testing'],
  custom_instructions: 'Check the auth boundary first.',
  model_slug: 'test-model',
} satisfies CodeReviewAgentConfig;

const guidanceContent =
  'The repository text wins on conflict.\n\n## Source: acme/guidelines:frontend.md\n\nShared frontend rules.\n\n## Source: acme/app:REVIEW.md\n\nRepository rules.';

const frozenGuidance: FrozenReviewGuidance = {
  content: guidanceContent,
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

const replayContext = {
  repository: 'acme/app',
  prNumber: 42,
  prTitle: 'Bound the retry queue',
  prBody: 'Adds a bounded retry queue and drops stale entries.',
  baseSha: 'a'.repeat(40),
  headSha: 'b'.repeat(40),
};

const providerContext = {
  repository: 'acme/app',
  prNumber: 42,
};

function extractHardConstraints(prompt: string): string {
  const start = prompt.indexOf('# HARD CONSTRAINTS (READ FIRST)');
  const endMarker = '**If you violate ANY constraint, the review is invalid.**';
  const end = prompt.indexOf(endMarker);
  if (start === -1 || end === -1) throw new Error('hard constraints section not found');
  return prompt.slice(start, end + endMarker.length);
}

function severityDefinitionsFor(commentFormat: string): string {
  const line = commentFormat
    .split('\n')
    .find(
      candidate =>
        candidate.startsWith('**Severities:**') ||
        candidate.startsWith('**Severity mapping for API:**')
    );
  if (!line) throw new Error('severity definitions not found');
  return line;
}

describe('composeReplayReviewPrompt', () => {
  it('shares policy sections byte-for-byte with the provider prompt', () => {
    const plan = buildCodeReviewPlan({
      config: baseConfig,
      reviewType: 'standard',
      frozenGuidance,
      freeModel: true,
    });
    const provider = composeProviderReviewPrompt(plan, providerContext);
    const replay = composeReplayReviewPrompt(plan, replayContext);
    const severityDefinitions = severityDefinitionsFor(
      DEFAULT_PROMPT_TEMPLATE_GITHUB.commentFormat
    );

    expect(provider.version).toBe(`${DEFAULT_PROMPT_TEMPLATE_GITHUB.version}-free`);
    expect(replay.version).toBe(`${DEFAULT_PROMPT_TEMPLATE_GITHUB.version}-replay`);

    for (const block of [
      DEFAULT_PROMPT_TEMPLATE_GITHUB.systemRole,
      '# CUSTOM INSTRUCTIONS\n\nCheck the auth boundary first.\n\n',
      DEFAULT_PROMPT_TEMPLATE_GITHUB.subAgentGuidance,
      FREE_MODEL_OUTPUT_BUDGET,
      formatRepositoryReviewInstructions(guidanceContent),
      '# FOCUS AREAS\n\nPay special attention to: security, testing\n\n',
      severityDefinitions,
    ]) {
      expect(provider.prompt).toContain(block);
      expect(replay.prompt).toContain(block);
    }
    expect(provider.prompt.startsWith(DEFAULT_PROMPT_TEMPLATE_GITHUB.systemRole + '\n\n')).toBe(
      true
    );
    expect(replay.prompt.startsWith(DEFAULT_PROMPT_TEMPLATE_GITHUB.systemRole + '\n\n')).toBe(true);
  });

  it('shares style guidance and severity definitions for every review style', () => {
    for (const reviewStyle of ['strict', 'balanced', 'lenient', 'roast'] as const) {
      const plan = buildCodeReviewPlan({
        config: { ...baseConfig, review_style: reviewStyle },
        reviewType: 'standard',
        frozenGuidance: null,
        freeModel: false,
      });
      const provider = composeProviderReviewPrompt(plan, providerContext);
      const replay = composeReplayReviewPrompt(plan, replayContext);
      const styleGuidance = (
        DEFAULT_PROMPT_TEMPLATE_GITHUB.styleGuidance as Record<string, string> | undefined
      )?.[reviewStyle];
      const commentFormat =
        (
          DEFAULT_PROMPT_TEMPLATE_GITHUB.commentFormatOverrides as
            | Record<string, string>
            | undefined
        )?.[reviewStyle] ?? DEFAULT_PROMPT_TEMPLATE_GITHUB.commentFormat;
      const severityDefinitions = severityDefinitionsFor(commentFormat);

      expect(provider.prompt).toContain(DEFAULT_PROMPT_TEMPLATE_GITHUB.whatToReview);
      expect(replay.prompt).toContain(DEFAULT_PROMPT_TEMPLATE_GITHUB.whatToReview);
      if (styleGuidance) {
        expect(provider.prompt).toContain(styleGuidance);
        expect(replay.prompt).toContain(styleGuidance);
      }
      expect(provider.prompt).toContain(severityDefinitions);
      expect(replay.prompt).toContain(severityDefinitions);
    }
  });

  it('copies only non-publication hard constraints verbatim from the live template', () => {
    const plan = buildCodeReviewPlan({
      config: baseConfig,
      reviewType: 'standard',
      frozenGuidance,
      freeModel: false,
    });
    const replay = composeReplayReviewPrompt(plan, replayContext);
    const replayHardConstraints = extractHardConstraints(replay.prompt);
    const replayItems = replayHardConstraints.split('\n').filter(line => /^\d+\. \*\*/.test(line));

    expect(replayItems.length).toBeGreaterThan(0);
    for (const item of replayItems) {
      expect(DEFAULT_PROMPT_TEMPLATE_GITHUB.hardConstraints).toContain(item);
    }
    for (const publicationTitle of [
      'READ-ONLY MODE',
      'CONTINUE AFTER REJECTIONS',
      'NEVER duplicate comments',
      'ONE summary only',
      'Atomic comments',
    ]) {
      expect(replayHardConstraints).not.toContain(`**${publicationTitle}**`);
    }
    for (const policyTitle of [
      'NON-INTERACTIVE MODE',
      'NO INTERACTIVE PROCESSES',
      'NEVER suggest X → X',
      'Changed lines only',
      'ALL changed-code issues in ONE pass',
      'NEVER invent filesystem paths',
    ]) {
      expect(replayHardConstraints).toContain(`**${policyTitle}**`);
    }
  });

  it('replaces provider publication sections with local diff and submit_eval_review instructions', () => {
    const plan = buildCodeReviewPlan({
      config: baseConfig,
      reviewType: 'standard',
      frozenGuidance,
      freeModel: false,
    });
    const provider = composeProviderReviewPrompt(plan, providerContext);
    const replay = composeReplayReviewPrompt(plan, replayContext);

    expect(replay.prompt).toContain(`git diff ${replayContext.baseSha}..${replayContext.headSha}`);
    expect(replay.prompt).toContain('submit_eval_review');
    expect(replay.prompt).toContain('No provider CLI (`gh`, `glab`, `bb`) is permitted');
    expect(replay.prompt).toContain('no command may use the network or fetch from a remote');
    expect(replay.prompt).toContain(replayContext.prTitle);
    expect(replay.prompt).toContain(replayContext.prBody);
    expect(provider.prompt).toContain('gh api repos/acme/app/pulls/42/reviews');

    for (const providerOnly of [
      'gh api repos/acme/app/pulls/42/reviews',
      '## Summary Command:',
      '## Fix Link',
      '## Existing Inline Comments',
      '# RESOLVING FIXED REVIEW THREADS',
      '## Summary Format',
      '## Inline Comments API Call',
      '# GITHUB DIFF LINE RULES',
    ]) {
      expect(replay.prompt).not.toContain(providerOnly);
    }
  });

  it('omits sub-agent guidance and the free-model budget for council runs', () => {
    const council: CodeReviewCouncilConfig = {
      enabled: true,
      aggregation_strategy: 'majority',
      specialists: COUNCIL_SPECIALIST_PRESETS.map(presetToSpecialist),
    };
    const plan = buildCodeReviewPlan({
      config: { ...baseConfig, model_slug: 'kilo-auto/free', council },
      reviewType: 'council',
      frozenGuidance: null,
      freeModel: true,
    });
    const replay = composeReplayReviewPrompt(plan, replayContext);

    expect(replay.prompt).not.toContain('# SUB-AGENT USAGE');
    expect(replay.prompt).not.toContain(FREE_MODEL_OUTPUT_BUDGET);
    expect(replay.prompt).toContain('# WORKFLOW');
  });
});
