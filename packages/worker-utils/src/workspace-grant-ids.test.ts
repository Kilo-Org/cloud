import { randomUUID } from 'node:crypto';
import { UTS_RUNTIME_DELEGATION_ACTOR } from '@kilocode/sts-contracts/service-names';
import { describe, expect, it } from 'vitest';
import { WorkspaceParentBindingSchema } from './workspace-sidebar-grant';
import {
  WORKTREE_GRANT_ACTOR,
  WorktreeGrantBindingSchema,
  WorktreeGrantRequestSchema,
} from './worktree-runtime-grant';

const owner = 'user-1';

function worktreeBinding(overrides: Record<string, unknown> = {}) {
  return {
    grantId: randomUUID(),
    destinationSessionId: `workspace_${randomUUID()}`,
    destinationKiloSessionId: 'ses_destination',
    ownerId: owner,
    organizationId: null,
    sourceSessionId: `workspace_${randomUUID()}`,
    sourceKiloSessionId: 'ses_source',
    worktreeId: `worktree_${randomUUID()}`,
    operationKey: randomUUID(),
    allocationId: 'allocation',
    payer: { type: 'personal', userId: owner },
    ...overrides,
  };
}

function sidebarParent(overrides: Record<string, unknown> = {}) {
  return {
    grantId: randomUUID(),
    authorizationId: randomUUID(),
    workspaceSessionId: `workspace_${randomUUID()}`,
    worktreeId: `worktree_${randomUUID()}`,
    ownerId: owner,
    organizationId: null,
    deadline: 1_800_000_000,
    ...overrides,
  };
}

// The stored JSONB binding and a token's `sid` compare as text, while the `uuid` column matches
// either case: an uppercase id would find the row its revoke then misses.
describe('workspace grant ids', () => {
  it('shares the canonical runtime delegation actor for worktree grant requests', () => {
    expect(WORKTREE_GRANT_ACTOR).toBe(UTS_RUNTIME_DELEGATION_ACTOR);
    expect(WORKTREE_GRANT_ACTOR).toBe('cloud-agent-next');
    const request = {
      action: 'renew',
      binding: worktreeBinding(),
      audience: WORKTREE_GRANT_ACTOR,
    };
    expect(WorktreeGrantRequestSchema.safeParse(request).success).toBe(true);
    expect(
      WorktreeGrantRequestSchema.safeParse({ ...request, audience: 'cloud-agent-next-drifted' })
        .success
    ).toBe(false);
  });
  it('accept lowercase ids only in a worktree grant binding', () => {
    expect(WorktreeGrantBindingSchema.safeParse(worktreeBinding()).success).toBe(true);
    const upper = randomUUID().toUpperCase();
    for (const overrides of [
      { grantId: upper },
      { operationKey: upper },
      { destinationSessionId: `workspace_${upper}` },
      { worktreeId: `worktree_${upper}` },
      { organizationId: upper, payer: { type: 'organization', organizationId: upper } },
    ]) {
      expect(WorktreeGrantBindingSchema.safeParse(worktreeBinding(overrides)).success).toBe(false);
    }
  });

  it('accept lowercase ids only in a sidebar parent binding', () => {
    expect(WorkspaceParentBindingSchema.safeParse(sidebarParent()).success).toBe(true);
    const upper = randomUUID().toUpperCase();
    for (const overrides of [
      { grantId: upper },
      { authorizationId: upper },
      { organizationId: upper },
      { workspaceSessionId: `workspace_${upper}` },
    ]) {
      expect(WorkspaceParentBindingSchema.safeParse(sidebarParent(overrides)).success).toBe(false);
    }
  });
});
