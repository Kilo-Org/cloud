/* eslint-disable drizzle/enforce-delete-with-where */
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { agent_configs, code_review_memory_proposals, kilocode_users } from '@kilocode/db/schema';
import { createCallerForUser } from '@/routers/test-utils';
import { setReviewMemoryEnabled } from '@/lib/code-reviews/review-memory/settings';
import { upsertScopeProposal } from '@/lib/code-reviews/review-memory/db';
import { REVIEW_MEMORY_FUNNEL_EVENTS } from '@/lib/code-reviews/review-memory/funnel-telemetry';

const mockIsSessionStartRateLimited = jest.fn();
const mockPreviewReviewMemoryGuidance = jest.fn();
const mockLogReviewMemoryFunnelEvent = jest.fn();
const mockIsReviewMemoryGuidancePreviewEnabled = jest.fn();

jest.mock('@/lib/code-reviews/core/session-start-rate-limit', () => ({
  isSessionStartRateLimited: (...args: unknown[]) => mockIsSessionStartRateLimited(...args),
}));

jest.mock('@/lib/code-reviews/review-memory/guidance-preview-feature', () => ({
  isReviewMemoryGuidancePreviewEnabled: (...args: unknown[]) =>
    mockIsReviewMemoryGuidancePreviewEnabled(...args),
}));

jest.mock('@/lib/code-reviews/review-memory/funnel-telemetry', () => {
  const actual = jest.requireActual<Record<string, unknown>>(
    '@/lib/code-reviews/review-memory/funnel-telemetry'
  );
  return {
    ...actual,
    logReviewMemoryFunnelEvent: (...args: unknown[]) => mockLogReviewMemoryFunnelEvent(...args),
  };
});

jest.mock('@/lib/code-reviews/review-memory/change-request', () => {
  const actual = jest.requireActual<Record<string, unknown>>(
    '@/lib/code-reviews/review-memory/change-request'
  );
  return {
    ...actual,
    previewReviewMemoryGuidance: (...args: unknown[]) => mockPreviewReviewMemoryGuidance(...args),
  };
});

describe('review memory preview and view routes', () => {
  afterEach(async () => {
    jest.clearAllMocks();
    jest.restoreAllMocks();
    await db.delete(code_review_memory_proposals);
    await db.delete(agent_configs);
    await db.delete(kilocode_users);
  });

  async function setup() {
    const user = await insertTestUser();
    const owner = { type: 'user' as const, id: user.id };
    await setReviewMemoryEnabled({
      owner,
      platform: 'github',
      enabled: true,
      createdBy: user.id,
    });
    const proposal = await upsertScopeProposal({
      owner,
      platform: 'github',
      repoFullName: 'acme/widgets',
      title: 'Generated fixtures',
      rationale: 'Maintainers corrected repeated generated fixture comments.',
      proposedMarkdown: '## Generated fixtures\n\nDo not flag generated fixtures.',
      evidence: [{ excerpt: 'Generated fixture feedback.', prNumber: 10 }],
      positiveCount: 0,
      negativeCount: 1,
      neutralCount: 0,
    });
    const caller = await createCallerForUser(user.id);
    mockIsSessionStartRateLimited.mockResolvedValue(false);
    mockIsReviewMemoryGuidancePreviewEnabled.mockResolvedValue(true);
    return { user, owner, proposal, caller };
  }

  it('exposes guidancePreviewEnabled from the organization feature flag', async () => {
    const { caller } = await setup();
    mockIsReviewMemoryGuidancePreviewEnabled
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);

    await expect(
      caller.reviewMemory.getDashboardSummary({ platform: 'github' })
    ).resolves.toMatchObject({ enabled: true, guidancePreviewEnabled: true });
    await expect(
      caller.reviewMemory.getDashboardSummary({ platform: 'github' })
    ).resolves.toMatchObject({ guidancePreviewEnabled: false });
  });

  it('rejects previewGuidance with FORBIDDEN and logs a fixed reason when the feature flag is off', async () => {
    const { caller, proposal } = await setup();
    mockIsReviewMemoryGuidancePreviewEnabled.mockResolvedValue(false);
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);

    await expect(
      caller.reviewMemory.previewGuidance({ platform: 'github', proposalId: proposal.id })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mockIsSessionStartRateLimited).not.toHaveBeenCalled();
    expect(mockPreviewReviewMemoryGuidance).not.toHaveBeenCalled();
    expect(mockLogReviewMemoryFunnelEvent).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith('[review-memory] guidance preview disabled', {
      proposalId: proposal.id,
      ownerType: 'user',
      platform: 'github',
      reason: 'guidance_preview_disabled',
    });
  });

  it('rejects a preview approval payload with FORBIDDEN and logs a fixed reason when the feature flag is off', async () => {
    const { caller, proposal } = await setup();
    mockIsReviewMemoryGuidancePreviewEnabled.mockResolvedValue(false);
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);

    await expect(
      caller.reviewMemory.approveAndOpenChangeRequest({
        platform: 'github',
        proposalId: proposal.id,
        preview: { token: 'signed-token', content: '# Guide' },
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mockIsSessionStartRateLimited).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith('[review-memory] guidance preview disabled', {
      proposalId: proposal.id,
      ownerType: 'user',
      platform: 'github',
      reason: 'guidance_preview_disabled',
    });
    const logged = JSON.stringify(errorSpy.mock.calls);
    expect(logged).not.toContain('signed-token');
    expect(logged).not.toContain('# Guide');
  });

  it('rate-limits previewGuidance before running the integration model', async () => {
    const { caller, proposal } = await setup();
    mockIsSessionStartRateLimited.mockResolvedValue(true);
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);

    await expect(
      caller.reviewMemory.previewGuidance({ platform: 'github', proposalId: proposal.id })
    ).rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS' });

    expect(mockIsSessionStartRateLimited).toHaveBeenCalledWith({
      keyPrefix: 'review-memory-preview',
      limit: 5,
      windowSeconds: 300,
      ownerScope: 'personal',
      userId: expect.any(String),
    });
    expect(errorSpy).toHaveBeenCalledWith(
      '[review-memory] rate limited',
      expect.objectContaining({
        reason: 'preview_rate_limited',
        proposalId: proposal.id,
        platform: 'github',
      })
    );
    expect(mockPreviewReviewMemoryGuidance).not.toHaveBeenCalled();
    expect(mockLogReviewMemoryFunnelEvent).not.toHaveBeenCalled();
  });

  it('returns the preview and records the funnel event', async () => {
    const { caller, user, proposal } = await setup();
    mockIsSessionStartRateLimited.mockResolvedValue(false);
    mockPreviewReviewMemoryGuidance.mockResolvedValue({
      status: 'updated',
      proposalId: proposal.id,
      proposalUpdatedAt: proposal.updated_at,
      previewToken: 'signed-token',
    });

    const preview = await caller.reviewMemory.previewGuidance({
      platform: 'github',
      proposalId: proposal.id,
    });

    expect(preview).toMatchObject({ status: 'updated', previewToken: 'signed-token' });
    expect(mockLogReviewMemoryFunnelEvent).toHaveBeenCalledWith({
      event: REVIEW_MEMORY_FUNNEL_EVENTS.previewRequested,
      ownerType: 'user',
      platform: 'github',
      proposalId: proposal.id,
      outcome: 'updated',
    });
    expect(mockPreviewReviewMemoryGuidance).toHaveBeenCalledWith(
      expect.objectContaining({ proposal })
    );
    expect(mockIsSessionStartRateLimited).toHaveBeenCalledWith(
      expect.objectContaining({ userId: user.id, ownerScope: 'personal' })
    );
  });

  it('records a failed preview request and returns a stable error', async () => {
    const { caller, proposal } = await setup();
    mockIsSessionStartRateLimited.mockResolvedValue(false);
    mockPreviewReviewMemoryGuidance.mockRejectedValue(new Error('gateway unavailable'));

    await expect(
      caller.reviewMemory.previewGuidance({ platform: 'github', proposalId: proposal.id })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockLogReviewMemoryFunnelEvent).toHaveBeenCalledWith({
      event: REVIEW_MEMORY_FUNNEL_EVENTS.previewRequested,
      ownerType: 'user',
      platform: 'github',
      proposalId: proposal.id,
      outcome: 'failed',
    });
  });

  it('records proposal_viewed for an owned proposal', async () => {
    const { caller, proposal } = await setup();

    await expect(
      caller.reviewMemory.recordProposalViewed({
        platform: 'github',
        proposalId: proposal.id,
      })
    ).resolves.toEqual({ recorded: true });
    expect(mockLogReviewMemoryFunnelEvent).toHaveBeenCalledWith({
      event: REVIEW_MEMORY_FUNNEL_EVENTS.proposalViewed,
      ownerType: 'user',
      platform: 'github',
      proposalId: proposal.id,
    });
    expect(mockIsSessionStartRateLimited).toHaveBeenCalledWith({
      keyPrefix: 'review-memory-proposal-viewed',
      limit: 60,
      windowSeconds: 300,
      ownerScope: 'personal',
      userId: expect.any(String),
    });
    expect(mockPreviewReviewMemoryGuidance).not.toHaveBeenCalled();
  });

  it('rate-limits proposal_viewed events without logging them', async () => {
    const { caller, proposal } = await setup();
    mockIsSessionStartRateLimited.mockResolvedValue(true);

    await expect(
      caller.reviewMemory.recordProposalViewed({
        platform: 'github',
        proposalId: proposal.id,
      })
    ).resolves.toEqual({ recorded: false });
    expect(mockLogReviewMemoryFunnelEvent).not.toHaveBeenCalled();
  });

  it('rate-limits the no-preview approve path before running the model', async () => {
    const { caller, proposal } = await setup();
    mockIsSessionStartRateLimited.mockResolvedValue(true);
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);

    await expect(
      caller.reviewMemory.approveAndOpenChangeRequest({
        platform: 'github',
        proposalId: proposal.id,
      })
    ).rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS' });
    expect(mockIsSessionStartRateLimited).toHaveBeenCalledWith({
      keyPrefix: 'review-memory-preview',
      limit: 5,
      windowSeconds: 300,
      ownerScope: 'personal',
      userId: expect.any(String),
    });
    expect(errorSpy).toHaveBeenCalledWith(
      '[review-memory] rate limited',
      expect.objectContaining({ reason: 'approve_rate_limited', proposalId: proposal.id })
    );
    expect(mockPreviewReviewMemoryGuidance).not.toHaveBeenCalled();
  });

  it('rate-limits preview-bearing approvals with a separate per-actor budget', async () => {
    const { caller, proposal } = await setup();
    mockIsSessionStartRateLimited.mockResolvedValue(true);

    await expect(
      caller.reviewMemory.approveAndOpenChangeRequest({
        platform: 'github',
        proposalId: proposal.id,
        preview: { token: 'not-a-valid-token', content: '# Guide' },
      })
    ).rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS' });
    expect(mockIsSessionStartRateLimited).toHaveBeenCalledWith({
      keyPrefix: 'review-memory-approve',
      limit: 30,
      windowSeconds: 300,
      ownerScope: 'personal',
      userId: expect.any(String),
    });
  });

  it('charges the approve budget before validating a preview token', async () => {
    const { caller, proposal } = await setup();

    await expect(
      caller.reviewMemory.approveAndOpenChangeRequest({
        platform: 'github',
        proposalId: proposal.id,
        preview: { token: 'not-a-valid-token', content: '# Guide' },
      })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(mockIsSessionStartRateLimited).toHaveBeenCalledWith(
      expect.objectContaining({ keyPrefix: 'review-memory-approve', limit: 30 })
    );
  });

  it('rejects a preview token longer than 4096 characters', async () => {
    const { caller, proposal } = await setup();

    await expect(
      caller.reviewMemory.approveAndOpenChangeRequest({
        platform: 'github',
        proposalId: proposal.id,
        preview: { token: 'x'.repeat(4097), content: '# Guide' },
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockIsSessionStartRateLimited).not.toHaveBeenCalled();
  });
});
