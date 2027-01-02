import { describe, expect, it, vi } from 'vitest';
import { recordWorkspaceCheckout } from './workspace-checkout';

function failingDb(failure: unknown) {
  return {
    update: () => ({
      set: () => ({
        where: () => Promise.reject(failure),
      }),
    }),
  } as unknown as Parameters<typeof recordWorkspaceCheckout>[0];
}

describe('recordWorkspaceCheckout', () => {
  it('logs bounded failure fields without the bound repository or branch', async () => {
    const canaryUrl = 'https://git.example.com/canary/repository.git';
    const canaryBranch = 'canary-branch-marker';
    const failure = Object.assign(
      new Error(`Failed query: update worktrees\nparams: ${canaryUrl}, ${canaryBranch}`),
      {
        name: 'DrizzleQueryError',
        cause: Object.assign(new Error('duplicate key'), { code: '23505' }),
      }
    );
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(
        recordWorkspaceCheckout(failingDb(failure), 'user-canary', {
          worktreeId: 'worktree-canary',
          gitUrl: canaryUrl,
          gitBranch: canaryBranch,
        })
      ).resolves.toBeUndefined();

      expect(consoleError).toHaveBeenCalledWith({
        event: 'workspace_checkout_write_failed',
        kiloUserId: 'user-canary',
        worktreeId: 'worktree-canary',
        operation: 'workspace_checkout_write',
        errorClass: 'DrizzleQueryError',
        sqlState: '23505',
        reason: 'driver_error',
      });
      const output = JSON.stringify(consoleError.mock.calls);
      expect(output).not.toContain(canaryUrl);
      expect(output).not.toContain(canaryBranch);
      expect(output).not.toContain('Failed query');
    } finally {
      consoleError.mockRestore();
    }
  });
});
