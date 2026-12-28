import { describe, expect, it } from 'vitest';
import { previewTargetSchema } from './preview-target.js';

const WORKSPACE_ID = 'workspace_12345678-1234-4234-9234-123456789abc';
const WORKTREE_ID = 'worktree_12345678-1234-4234-9234-123456789abc';

describe('previewTargetSchema', () => {
  it('accepts a canonical workspace or worktree target', () => {
    expect(previewTargetSchema.parse({ cloudAgentSessionId: WORKSPACE_ID })).toEqual({
      cloudAgentSessionId: WORKSPACE_ID,
    });
    expect(previewTargetSchema.parse({ worktreeId: WORKTREE_ID })).toEqual({
      worktreeId: WORKTREE_ID,
    });
  });

  it('accepts canonical lowercase ids regardless of UUID version and variant digits', () => {
    expect(
      previewTargetSchema.safeParse({
        cloudAgentSessionId: 'workspace_12345678-1234-0234-1234-123456789abc',
      }).success
    ).toBe(true);
  });

  it('rejects non-canonical, uppercase, or mismatched targets', () => {
    for (const input of [
      {},
      { worktreeId: WORKSPACE_ID },
      { cloudAgentSessionId: WORKTREE_ID },
      { worktreeId: 'worktree_BBBBBBBB-BBBB-4BBB-8BBB-BBBBBBBBBB' },
      { cloudAgentSessionId: 'agent_12345678-1234-4234-9234-123456789abc' },
      { worktreeId: WORKTREE_ID, cloudAgentSessionId: WORKSPACE_ID },
    ]) {
      expect(previewTargetSchema.safeParse(input).success).toBe(false);
    }
  });
});
