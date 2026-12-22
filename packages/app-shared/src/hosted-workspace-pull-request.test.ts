import { describe, expect, it } from 'vitest';
import {
  hostedWorkspacePullRequestRefreshRequestSchema,
  hostedWorkspacePullRequestRefreshResultSchema,
  hostedWorkspacePullRequestRefreshSchema,
  hostedWorkspacePullRequestRefreshStatusSchema,
} from './cloud-agent';

const workspaceId = 'worktree_11111111-1111-4111-8111-111111111111';
const organizationId = '11111111-1111-4111-8111-111111111111';

describe('hosted workspace pull request refresh contract', () => {
  it('keeps the refresh status enum pinned', () => {
    expect(hostedWorkspacePullRequestRefreshStatusSchema.options).toEqual([
      'refreshed',
      'no_pr',
      'no_integration',
      'rate_limited',
      'throttled',
      'unavailable',
      'failed',
    ]);
  });

  it('accepts only the strict internal refresh request fields', () => {
    expect(
      hostedWorkspacePullRequestRefreshRequestSchema.parse({
        workspaceId,
        userId: 'oauth/google:owner',
        organizationId,
      })
    ).toEqual({ workspaceId, userId: 'oauth/google:owner', organizationId });

    expect(
      hostedWorkspacePullRequestRefreshRequestSchema.safeParse({
        workspaceId,
        userId: 'oauth/google:owner',
        organizationId: null,
        extra: true,
      }).success
    ).toBe(false);
    expect(
      hostedWorkspacePullRequestRefreshRequestSchema.safeParse({
        workspaceId,
        userId: '',
        organizationId: null,
      }).success
    ).toBe(false);
  });

  it('rejects an empty retryAt on the internal response but allows it publicly', () => {
    expect(
      hostedWorkspacePullRequestRefreshResultSchema.safeParse({
        status: 'failed',
        retryAt: '',
      }).success
    ).toBe(false);
    expect(
      hostedWorkspacePullRequestRefreshResultSchema.safeParse({
        status: 'no_integration',
        retryAt: null,
      }).success
    ).toBe(true);

    expect(
      hostedWorkspacePullRequestRefreshSchema.parse({
        status: 'failed',
        retryAt: '',
      })
    ).toEqual({ status: 'failed', retryAt: '' });
  });
});
