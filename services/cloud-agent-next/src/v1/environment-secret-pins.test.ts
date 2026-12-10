import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkerDb } from '@kilocode/db/client';

const pins = vi.fn();
vi.mock('../sandbox-control/stub.js', () => ({
  getSandboxControlStub: () => ({ workspaceNetworkSecretPins: pins }),
}));
vi.mock('../sandbox-id.js', () => ({
  hashToSandboxId: async (input: string) => `ses-${input}`,
}));
vi.mock('../sandbox-control/diagnostics.js', () => ({
  logControlDiagnostic: vi.fn(),
}));

const { collectEnvironmentSecretPins, environmentSecretPins } =
  await import('./environment-secret-pins.js');

const environmentId = '00000000-0000-4000-8000-000000000001';

function dbOf(
  rows: Array<{ worktreeId: string; version: number }>,
  standalone: Array<{ id: string }> = [],
  secretReads: Array<{ id: string }> = []
): WorkerDb {
  let query = 0;
  return {
    select: () => {
      const index = query++;
      const result = index === 0 ? standalone : index === 1 ? secretReads : rows;
      return {
        from: () => ({
          where: () => ({ limit: async () => result }),
        }),
      };
    },
  } as never;
}

const env = {} as never;
const owner = { type: 'user' as const, id: 'user-1' };

beforeEach(() => {
  vi.clearAllMocks();
});

describe('environmentSecretPins', () => {
  it('keeps only the parameters a live workspace of this environment pins', async () => {
    pins.mockResolvedValue({
      environmentId,
      parameters: ['/kilo/i/secrets/a'],
    });
    const result = await collectEnvironmentSecretPins(
      env,
      dbOf([{ worktreeId: 'worktree_1', version: 2 }]),
      owner,
      environmentId
    );
    expect(result).toEqual({ safe: true, parameters: ['/kilo/i/secrets/a'] });
  });

  it('ignores a workspace that names another environment', async () => {
    pins.mockResolvedValue({
      environmentId: '00000000-0000-4000-8000-000000000002',
      parameters: ['/kilo/i/secrets/a'],
    });
    const filter = environmentSecretPins(
      env,
      dbOf([{ worktreeId: 'worktree_1', version: 2 }]),
      owner,
      environmentId
    );
    await expect(filter(['/kilo/i/secrets/a'])).resolves.toEqual([]);
  });

  it('protects every candidate when a chat-owned workspace exists', async () => {
    const result = await collectEnvironmentSecretPins(
      env,
      dbOf([{ worktreeId: 'worktree_1', version: 1 }]),
      owner,
      environmentId
    );
    expect(result.safe).toBe(false);
    await expect(
      environmentSecretPins(
        env,
        dbOf([{ worktreeId: 'worktree_1', version: 1 }]),
        owner,
        environmentId
      )(['/kilo/i/secrets/a'])
    ).resolves.toEqual(['/kilo/i/secrets/a']);
  });

  it('protects every candidate when a workspace pin read fails', async () => {
    pins.mockRejectedValue(new Error('Durable Object unavailable'));
    const result = await collectEnvironmentSecretPins(
      env,
      dbOf([{ worktreeId: 'worktree_1', version: 2 }]),
      owner,
      environmentId
    );
    expect(result.safe).toBe(false);
  });

  it('protects every candidate when a standalone session exists', async () => {
    const result = await collectEnvironmentSecretPins(
      env,
      dbOf([], [{ id: 'session-1' }]),
      owner,
      environmentId
    );
    expect(result).toEqual({ safe: false, parameters: [] });
    expect(pins).not.toHaveBeenCalled();
  });

  it('protects every candidate while a session start holds a recent secret read', async () => {
    const result = await collectEnvironmentSecretPins(
      env,
      dbOf([], [], [{ id: 'read-1' }]),
      owner,
      environmentId
    );
    expect(result).toEqual({ safe: false, parameters: [] });
    expect(pins).not.toHaveBeenCalled();
  });

  it('protects every candidate when the owner has too many live workspaces', async () => {
    const rows = Array.from({ length: 101 }, (_, index) => ({
      worktreeId: `worktree_${index}`,
      version: 2,
    }));
    const result = await collectEnvironmentSecretPins(env, dbOf(rows), owner, environmentId);
    expect(result).toEqual({ safe: false, parameters: [] });
    expect(pins).not.toHaveBeenCalled();
  });

  it('reads no workspace pin when there is no candidate parameter', async () => {
    const filter = environmentSecretPins(env, dbOf([]), owner, environmentId);
    await expect(filter([])).resolves.toEqual([]);
    expect(pins).not.toHaveBeenCalled();
  });
});
