import type { CodeReviewAgentConfig } from '@/lib/agent-config/core/types';
import {
  COUNCIL_SPECIALIST_PRESETS,
  presetToSpecialist,
} from '@kilocode/worker-utils/code-review-council';
import type { CodeReviewThreadResolutionCandidate } from '@kilocode/db/schema-types';
import { isFreeModel } from '@kilocode/web-shared/lib/ai-gateway/is-free-model';
import {
  composeProviderReviewPrompt,
  type ExistingReviewState,
  type ProviderReviewPromptContext,
} from './generate-prompt';
import { buildCouncilOrchestratorPrompt } from './council-prompt';
import { resolveReviewGuidelines } from '../resolve-review-guidelines';
import { DEFAULT_CODE_REVIEW_MODEL } from '../core/constants';
import { buildCodeReviewPlan, type FrozenReviewGuidance } from '../core/review-plan';

jest.mock('@/lib/integrations/platforms/github/adapter', () => ({
  fetchGitHubRepositoryDefaultBranchSha: jest.fn(async () => 'a'.repeat(40)),
}));
jest.mock('@/lib/integrations/platforms/github/regular-file-at-commit', () => ({
  fetchGitHubRegularFileAtCommit: jest.fn(
    async ({ path }: { path: string }) => `Rules from ${path}.`
  ),
}));

const baseConfig = {
  review_style: 'balanced' as const,
  focus_areas: [],
  custom_instructions: '',
  model_slug: 'test-model',
} satisfies CodeReviewAgentConfig;

const councilConfig = {
  ...baseConfig,
  council: {
    enabled: true,
    aggregation_strategy: 'majority' as const,
    specialists: COUNCIL_SPECIALIST_PRESETS.map(presetToSpecialist),
  },
} satisfies CodeReviewAgentConfig;

const existingReviewState: ExistingReviewState = {
  summaryComment: {
    commentId: 123,
    body: '<!-- kilo-review -->\n## Code Review Summary\n\n**Status:** 1 Issue Found\n\n- `src/trusted.ts`',
  },
  inlineComments: [
    {
      id: 11,
      path: 'src/trusted.ts',
      line: 10,
      body: '**WARNING:** The retry loop drops the request id | when the queue is full',
      isOutdated: false,
      authoredByKilo: true,
    },
  ],
  previousStatus: 'issues-found',
  headCommitSha: 'head123',
};

const threadResolutionCandidates: CodeReviewThreadResolutionCandidate[] = [
  {
    threadId: 'thread-1',
    rootCommentId: '9001',
    path: 'src/trusted.ts',
    line: 10,
    issueExcerpt: 'The retry loop drops the request id',
    rootUpdatedAt: '2026-01-01T00:00:00.000Z',
    reviewedHeadSha: 'head123',
  },
];

type SnapshotOptions = Omit<ProviderReviewPromptContext, 'repository' | 'prNumber'> & {
  frozenGuidance?: FrozenReviewGuidance;
  reviewType?: 'standard' | 'council';
  repositoryReviewInstructions?: string | null;
};

async function composeLive(
  config: CodeReviewAgentConfig,
  repository: string,
  prNumber: number | undefined,
  options: SnapshotOptions = {}
) {
  const {
    frozenGuidance,
    reviewType = 'standard',
    repositoryReviewInstructions,
    ...context
  } = options;
  const guidance =
    frozenGuidance ??
    (repositoryReviewInstructions == null
      ? null
      : {
          content: repositoryReviewInstructions,
          used: repositoryReviewInstructions.length > 0,
          ref: null,
          truncated: false,
          imports: [],
        });
  const resolvedModel = config.model_slug || DEFAULT_CODE_REVIEW_MODEL;
  const freeModel = context.outputMode === 'kilo' ? false : await isFreeModel(resolvedModel);
  const plan = buildCodeReviewPlan({
    config,
    reviewType,
    frozenGuidance: guidance,
    freeModel,
  });
  return composeProviderReviewPrompt(plan, { ...context, repository, prNumber });
}

async function guidanceWithImports(): Promise<FrozenReviewGuidance> {
  const resolved = await resolveReviewGuidelines({
    rawContent:
      '---\nextends:\n  - acme/guidelines:frontend.md\n  - acme/guidelines:backend/api.md\n---\nRepository rules.',
    platform: 'github',
    repository: 'acme/app',
    baseRef: 'main',
    allowedRepositories: ['acme/guidelines'],
    githubToken: 'synthetic-token',
  });
  return {
    content: resolved.content,
    used: resolved.used,
    ref: resolved.ref,
    truncated: resolved.truncated,
    imports: resolved.imports,
  };
}

describe('composeProviderReviewPrompt snapshots', () => {
  const originalNextAuthUrl = process.env.NEXTAUTH_URL;

  beforeAll(() => {
    process.env.NEXTAUTH_URL = 'https://kilo.ai';
  });

  afterAll(() => {
    if (originalNextAuthUrl === undefined) {
      delete process.env.NEXTAUTH_URL;
    } else {
      process.env.NEXTAUTH_URL = originalNextAuthUrl;
    }
  });

  it('standard GitHub prompt', async () => {
    expect(await composeLive(baseConfig, 'owner/repo', 42)).toMatchSnapshot();
  });

  it('standard GitHub prompt with manual instructions and fix link', async () => {
    expect(
      await composeLive(baseConfig, 'owner/repo', 42, {
        reviewId: 'review-123',
        expectedHeadSha: 'b'.repeat(40),
        manualInstructions: 'Focus on the retry path only.\nIgnore formatting.',
      })
    ).toMatchSnapshot();
  });

  it('custom instructions and focus areas', async () => {
    const config = {
      ...baseConfig,
      custom_instructions: 'Also consider account-level policy.\nNever ignore the auth boundary.',
      focus_areas: ['security', 'testing'],
    } satisfies CodeReviewAgentConfig;
    expect(await composeLive(config, 'owner/repo', 7)).toMatchSnapshot();
  });

  it('strict review style', async () => {
    const config = {
      ...baseConfig,
      review_style: 'strict' as const,
    } satisfies CodeReviewAgentConfig;
    expect(await composeLive(config, 'owner/repo', 42)).toMatchSnapshot();
  });

  it('lenient review style', async () => {
    const config = {
      ...baseConfig,
      review_style: 'lenient' as const,
    } satisfies CodeReviewAgentConfig;
    expect(await composeLive(config, 'owner/repo', 42)).toMatchSnapshot();
  });

  it('roast review style', async () => {
    const config = {
      ...baseConfig,
      review_style: 'roast' as const,
    } satisfies CodeReviewAgentConfig;
    expect(await composeLive(config, 'owner/repo', 42)).toMatchSnapshot();
  });

  it('council base prompt', async () => {
    expect(
      await composeLive(councilConfig, 'owner/repo', 42, { reviewType: 'council' })
    ).toMatchSnapshot();
  });

  it('council orchestrator prompt', async () => {
    const base = await composeLive(councilConfig, 'owner/repo', 42, {
      reviewType: 'council',
    });
    expect(
      buildCouncilOrchestratorPrompt({
        basePrompt: base.prompt,
        specialists: COUNCIL_SPECIALIST_PRESETS.map(presetToSpecialist),
        aggregationStrategy: 'majority',
      })
    ).toMatchSnapshot();
  });

  it('REVIEW.md with imports guidance', async () => {
    const frozenGuidance = await guidanceWithImports();
    expect(await composeLive(baseConfig, 'acme/app', 42, { frozenGuidance })).toMatchSnapshot();
  });

  it('free-model output budget', async () => {
    const config = { ...baseConfig, model_slug: 'kilo-auto/free' } satisfies CodeReviewAgentConfig;
    expect(await composeLive(config, 'owner/repo', 42)).toMatchSnapshot();
  });

  it('incremental follow-up with existing comments and thread resolution', async () => {
    expect(
      await composeLive(baseConfig, 'owner/repo', 42, {
        reviewId: 'review-123',
        existingReviewState,
        previousHeadSha: 'abc123prev',
        threadResolutionCandidates,
      })
    ).toMatchSnapshot();
  });

  it('GitLab prompt with diff context', async () => {
    expect(
      await composeLive(baseConfig, 'group/project', 10, {
        platform: 'gitlab',
        gitlabContext: { baseSha: 'base123', startSha: 'start123', headSha: 'head123' },
      })
    ).toMatchSnapshot();
  });

  it('Bitbucket prompt with expected head SHA', async () => {
    expect(
      await composeLive(baseConfig, 'workspace/repo', 42, {
        platform: 'bitbucket',
        expectedHeadSha: 'c'.repeat(40),
      })
    ).toMatchSnapshot();
  });

  it('local output mode prompt', async () => {
    const config = {
      ...baseConfig,
      custom_instructions: 'Check the public API only.',
      focus_areas: ['bugs'],
    } satisfies CodeReviewAgentConfig;
    expect(
      await composeLive(config, 'owner/repo', 42, {
        outputMode: 'kilo',
        expectedHeadSha: 'd'.repeat(40),
      })
    ).toMatchSnapshot();
  });
});
