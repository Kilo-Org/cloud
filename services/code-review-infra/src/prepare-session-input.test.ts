import { describe, expect, it } from 'vitest';
import { buildPrepareSessionInput } from './prepare-session-input';
import { SessionInputSchema, type SessionInput } from './types';

const callbackTarget = {
  url: 'https://kilo.example/api/internal/code-review-status/review-1',
  headers: { 'X-Code-Review-Attempt-Proof': 'proof' },
};

const EXPECTED_HEAD_SHA = '0123456789abcdef0123456789abcdef01234567';

const sessionInput: SessionInput = {
  githubRepo: 'o/r',
  githubToken: 'installation-token',
  githubExpectedHeadSha: EXPECTED_HEAD_SHA,
  prompt: 'base prompt',
  mode: 'code',
  model: 'test-model',
  upstreamBranch: 'main',
  platform: 'github',
};

describe('buildPrepareSessionInput', () => {
  it('forwards the review target separately from the synthetic checkout ref', () => {
    const input = buildPrepareSessionInput({
      sessionInput: SessionInputSchema.parse({
        ...sessionInput,
        upstreamBranch: 'refs/pull/24/head',
        reviewBaseBranch: 'release/2.x',
      }),
      prompt: 'attempt prompt',
      callbackTarget,
    });
    expect(input).toMatchObject({
      upstreamBranch: 'refs/pull/24/head',
      reviewBaseBranch: 'release/2.x',
    });
    expect(input).not.toHaveProperty('baseBranch');
  });

  it('forwards the saved compute allocation', () => {
    const input = buildPrepareSessionInput({
      sessionInput: { ...sessionInput, sandboxAllocation: 'aws-ec2-8g' },
      prompt: 'attempt prompt',
      runtimeSkills: [{ name: 'skill', rawMarkdown: '# skill' }],
      callbackTarget,
    });

    expect(input).toMatchObject({
      sandboxAllocation: 'aws-ec2-8g',
      prompt: 'attempt prompt',
      createdOnPlatform: 'code-review',
      callbackTarget,
      runtimeSkills: [{ name: 'skill', rawMarkdown: '# skill' }],
    });
    expect(input.sandboxAllocation).toBe('aws-ec2-8g');
  });

  it('keeps the no-choice request unchanged', () => {
    const input = buildPrepareSessionInput({
      sessionInput,
      prompt: 'attempt prompt',
      callbackTarget,
    });

    expect(input).not.toHaveProperty('sandboxAllocation');
    expect(input).not.toHaveProperty('runtimeSkills');
    expect(input).toMatchObject({
      githubRepo: 'o/r',
      githubToken: 'installation-token',
      githubExpectedHeadSha: EXPECTED_HEAD_SHA,
      prompt: 'attempt prompt',
      mode: 'code',
      model: 'test-model',
      upstreamBranch: 'main',
      createdOnPlatform: 'code-review',
      callbackTarget,
    });
  });
});
