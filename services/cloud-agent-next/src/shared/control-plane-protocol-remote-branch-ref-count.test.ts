import { describe, expect, it } from 'vitest';
import {
  CONTROL_PLANE_REMOTE_BRANCH_REF_COUNT_MAX,
  controlPlaneWrapperFrameSchema,
} from './control-plane-protocol.js';

describe('missing requested branch ref count', () => {
  it('keeps a bounded count on the failure frame', () => {
    const frame = controlPlaneWrapperFrameSchema.parse({
      type: 'session.failed',
      sessionId: 'session-1',
      reason: 'workspace_setup_failed',
      step: 'checkout',
      subtype: 'git_branch_missing',
      remoteBranchRefCount: 12,
    });

    expect(frame).toMatchObject({ subtype: 'git_branch_missing', remoteBranchRefCount: 12 });
  });

  it('drops an unbounded count without dropping the failure', () => {
    for (const value of [CONTROL_PLANE_REMOTE_BRANCH_REF_COUNT_MAX + 1, -1, 1.5, '12']) {
      const frame = controlPlaneWrapperFrameSchema.parse({
        type: 'session.failed',
        sessionId: 'session-1',
        reason: 'workspace_setup_failed',
        step: 'checkout',
        subtype: 'git_branch_missing',
        remoteBranchRefCount: value,
      });

      expect(frame).toEqual({
        type: 'session.failed',
        sessionId: 'session-1',
        reason: 'workspace_setup_failed',
        step: 'checkout',
        subtype: 'git_branch_missing',
      });
    }
  });
});
