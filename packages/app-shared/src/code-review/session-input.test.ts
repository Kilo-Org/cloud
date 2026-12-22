import { describe, expect, it } from 'vitest';
import { CodeReviewSessionInputSchema } from './session-input';

const baseInput = {
  prompt: 'review this change',
  mode: 'code',
  model: 'test-model',
  upstreamBranch: 'main',
  platform: 'github',
};

describe('CodeReviewSessionInputSchema', () => {
  it('accepts the full wire shape and keeps unknown loose-object fields', () => {
    const parsed = CodeReviewSessionInputSchema.parse({
      ...baseInput,
      githubRepo: 'o/r',
      reviewBaseBranch: 'release/2.x',
      gateThreshold: 'warning',
      envVars: { FOO: 'bar' },
      mcpServers: {
        docs: { type: 'sse', url: 'https://mcp.example', headers: { X: '1' }, timeout: 30 },
      },
      runtimeAgents: [
        {
          slug: 'security',
          name: 'Security',
          config: { mode: 'subagent', model: 'test-model', variant: 'high' },
        },
      ],
      sandboxAllocation: 'aws-ec2-8g',
      futureField: 'kept',
    });

    expect(parsed).toMatchObject({
      githubRepo: 'o/r',
      reviewBaseBranch: 'release/2.x',
      gateThreshold: 'warning',
      sandboxAllocation: 'aws-ec2-8g',
    });
    expect(parsed.futureField).toBe('kept');
  });

  it.each(['', 'x'.repeat(256), 42])(
    'falls back to an omitted reviewBaseBranch for invalid value %j',
    reviewBaseBranch => {
      const parsed = CodeReviewSessionInputSchema.parse({ ...baseInput, reviewBaseBranch });
      expect(parsed.reviewBaseBranch).toBeUndefined();
    }
  );

  const invalidCases: Array<{ field: string; override: Record<string, unknown> }> = [
    { field: 'prompt', override: { prompt: undefined } },
    { field: 'model', override: { model: undefined } },
    { field: 'upstreamBranch', override: { upstreamBranch: undefined } },
    { field: 'mode', override: { mode: 'chat' } },
    { field: 'platform', override: { platform: 'unknown' } },
    { field: 'githubAccessPurpose', override: { githubAccessPurpose: 'unknown' } },
    { field: 'gateThreshold', override: { gateThreshold: 'unknown' } },
    { field: 'sandboxAllocation', override: { sandboxAllocation: 'unknown-allocation' } },
    {
      field: 'mcpServers',
      override: { mcpServers: { docs: { url: 'https://mcp.example' } } },
    },
    {
      field: 'runtimeAgents',
      override: { runtimeAgents: [{ slug: 's', name: 'S', config: { mode: 'unknown' } }] },
    },
  ];

  it.each(invalidCases)('rejects invalid $field', ({ override }) => {
    const result = CodeReviewSessionInputSchema.safeParse({ ...baseInput, ...override });
    expect(result.success).toBe(false);
  });
});
