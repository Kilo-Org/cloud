import { describe, expect, it } from 'vitest';
import {
  cloudAgentSessionIdSchema,
  cloudAgentWorktreeIdSchema,
  workspaceAnchorSessionIdSchema,
  workspaceSessionIdSchema,
  worktreeIdSchema,
} from '@kilocode/session-ingest-contracts';

import {
  sandboxPrepareCredentialsSchema,
  sandboxPrepareSpecSchema,
} from './control-plane-protocol.js';
import {
  workspaceSessionIdSchema as sharedWorkspaceSessionIdSchema,
  worktreeIdSchema as sharedWorktreeIdSchema,
} from './kilo-session-id.js';
import { SESSION_ID_RE } from './protocol.js';
import { worktreeDeletePayloadSchema } from './sandbox-control-protocol.js';
import { SandboxStatusSessionIdSchema } from './sandbox-status.js';

describe('workspace and worktree ID contract', () => {
  it('keeps cloud agent and anchor exports as aliases of the canonical schemas', () => {
    expect(cloudAgentSessionIdSchema).toBe(workspaceSessionIdSchema);
    expect(cloudAgentWorktreeIdSchema).toBe(worktreeIdSchema);
    expect(workspaceAnchorSessionIdSchema).toBe(workspaceSessionIdSchema);
  });

  it('reuses the canonical schemas across protocol boundaries', () => {
    expect(sandboxPrepareSpecSchema.shape.workspaceId).toBe(sharedWorktreeIdSchema);
    expect(sandboxPrepareSpecSchema.shape.sessionId).toBe(sharedWorkspaceSessionIdSchema);
    expect(sandboxPrepareCredentialsSchema.shape.sessionId).toBe(sharedWorkspaceSessionIdSchema);
    expect(worktreeDeletePayloadSchema.shape.worktreeId).toBe(sharedWorktreeIdSchema);
  });

  it('keeps the workspace session format shared by SESSION_ID_RE and sandbox status', () => {
    const valid = 'workspace_00000000-0000-4000-8000-000000000001';
    expect(SESSION_ID_RE.test(valid)).toBe(true);
    expect(SESSION_ID_RE.test('sess_00000000-0000-4000-8000-000000000001')).toBe(false);
    expect(SESSION_ID_RE.test('agent_00000000-0000-4000-8000-000000000001')).toBe(false);
    expect(SandboxStatusSessionIdSchema.safeParse(valid).success).toBe(true);
    expect(
      SandboxStatusSessionIdSchema.safeParse('ses_00000000-0000-4000-8000-000000000001').success
    ).toBe(false);
  });
});
