import { describe, expect, it } from 'vitest';
import { controlPlaneWrapperFrameSchema } from './control-plane-protocol.js';

describe('review checkout diagnostics frame field', () => {
  it('drops invalid diagnostics without dropping the ready frame', () => {
    const frame = controlPlaneWrapperFrameSchema.parse({
      type: 'session.ready',
      sessionId: 'session-1',
      workspace: 'cloned',
      reviewCheckout: {
        rootLfsRule: 'declared',
        reviewRefFetchMs: -1,
        checkoutMs: 100,
      },
    });

    expect(frame).toEqual({ type: 'session.ready', sessionId: 'session-1', workspace: 'cloned' });
  });

  it('drops invalid diagnostics without dropping the failed frame', () => {
    const frame = controlPlaneWrapperFrameSchema.parse({
      type: 'session.failed',
      sessionId: 'session-1',
      reason: 'workspace_setup_failed',
      step: 'checkout',
      subtype: 'git_checkout_timeout',
      reviewCheckout: {
        rootLfsRule: 'unknown',
        reviewRefFetchMs: 1,
        checkoutMs: -5,
      },
    });

    expect(frame).toEqual({
      type: 'session.failed',
      sessionId: 'session-1',
      reason: 'workspace_setup_failed',
      step: 'checkout',
      subtype: 'git_checkout_timeout',
    });
  });

  it('keeps valid diagnostics', () => {
    const reviewCheckout = {
      treeEntryCount: 12,
      rootLfsRule: 'not_declared' as const,
      reviewRefFetchMs: 20,
      checkoutMs: 300_000,
      checkoutPhase: 'receiving_objects' as const,
      expectedHeadFallback: 'used' as const,
    };
    const frame = controlPlaneWrapperFrameSchema.parse({
      type: 'session.ready',
      sessionId: 'session-1',
      reviewCheckout,
    });

    expect(frame).toMatchObject({ reviewCheckout });
  });

  it('keeps fallback verification diagnostics on a failed frame', () => {
    const reviewCheckout = {
      rootLfsRule: 'unknown' as const,
      reviewRefFetchMs: 20,
      checkoutMs: 0,
      expectedHeadFallback: 'verification_failed' as const,
    };
    const frame = controlPlaneWrapperFrameSchema.parse({
      type: 'session.failed',
      sessionId: 'session-1',
      reason: 'workspace_setup_failed',
      step: 'checkout',
      subtype: 'git_branch_missing',
      reviewCheckout,
    });

    expect(frame).toMatchObject({
      type: 'session.failed',
      subtype: 'git_branch_missing',
      reviewCheckout,
    });
  });
});
