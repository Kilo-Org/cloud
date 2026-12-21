import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkerDb } from '@kilocode/db/client';

const pins = vi.fn();
const getStub = vi.fn();
const recentRead = vi.fn();
vi.mock('../sandbox-control/stub.js', () => ({
  getSandboxControlStub: (...args: unknown[]) => getStub(...args),
}));
vi.mock('../sandbox-control/diagnostics.js', () => ({
  logControlDiagnostic: vi.fn(),
}));
vi.mock('../environment-secret-reads.js', () => ({
  hasRecentEnvironmentSecretRead: (...args: unknown[]) => recentRead(...args),
}));

const { collectEnvironmentSecretPins, environmentSecretPins } =
  await import('./environment-secret-pins.js');

const environmentId = '00000000-0000-4000-8000-000000000001';

type WorkspaceRow = { version: number; runtimeLocations: unknown };

const placed = (...sandboxIds: string[]) =>
  sandboxIds.map(sandboxId => ({ sandboxId, provider: 'cloudflare-containers' }));

function dbOf(rows: WorkspaceRow[], standalone: Array<{ id: string }> = []): WorkerDb {
  let query = 0;
  return {
    select: () => {
      const index = query++;
      const result = index === 0 ? standalone : rows;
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
  recentRead.mockResolvedValue(false);
  getStub.mockImplementation((_env: unknown, sandboxId: string) => ({
    workspaceNetworkSecretPins: () => pins(sandboxId),
  }));
});

describe('environmentSecretPins', () => {
  it('keeps only the parameters a live placed workspace pins', async () => {
    pins.mockResolvedValue({
      environmentId,
      parameters: ['/kilo/i/secrets/a'],
    });
    const result = await collectEnvironmentSecretPins(
      env,
      dbOf([{ version: 2, runtimeLocations: placed('sbx-placed-1') }]),
      owner,
      environmentId
    );
    expect(result).toEqual({ safe: true, parameters: ['/kilo/i/secrets/a'] });
    expect(pins).toHaveBeenCalledWith('sbx-placed-1');
    expect(getStub).toHaveBeenCalledWith(
      env,
      'sbx-placed-1',
      expect.objectContaining({ retry: expect.anything() })
    );
  });

  it('reads pins from every placement the workspace records', async () => {
    pins.mockImplementation(async (sandboxId: string) => ({
      environmentId,
      parameters: [`/kilo/i/secrets/${sandboxId}`],
    }));
    const result = await collectEnvironmentSecretPins(
      env,
      dbOf([{ version: 2, runtimeLocations: placed('sbx-a', 'sbx-b') }]),
      owner,
      environmentId
    );
    expect(result.safe).toBe(true);
    expect(result.parameters.sort()).toEqual(['/kilo/i/secrets/sbx-a', '/kilo/i/secrets/sbx-b']);
    expect(pins).toHaveBeenCalledWith('sbx-a');
    expect(pins).toHaveBeenCalledWith('sbx-b');
  });

  it('ignores a workspace that names another environment', async () => {
    pins.mockResolvedValue({
      environmentId: '00000000-0000-4000-8000-000000000002',
      parameters: ['/kilo/i/secrets/a'],
    });
    const filter = environmentSecretPins(
      env,
      dbOf([{ version: 2, runtimeLocations: placed('sbx-placed-1') }]),
      owner,
      environmentId
    );
    await expect(filter(['/kilo/i/secrets/a'])).resolves.toEqual([]);
  });

  it('matches a live pin when the caller path uses another case', async () => {
    const placedEnvironmentId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    pins.mockResolvedValue({
      environmentId: placedEnvironmentId,
      parameters: ['/kilo/i/secrets/a'],
    });
    const result = await collectEnvironmentSecretPins(
      env,
      dbOf([{ version: 2, runtimeLocations: placed('sbx-placed-1') }]),
      owner,
      placedEnvironmentId.toUpperCase()
    );
    expect(result).toEqual({ safe: true, parameters: ['/kilo/i/secrets/a'] });
    expect(recentRead).toHaveBeenCalledWith(
      expect.anything(),
      owner,
      placedEnvironmentId,
      expect.any(Number)
    );
  });

  it('protects every candidate when a chat-owned workspace exists', async () => {
    const result = await collectEnvironmentSecretPins(
      env,
      dbOf([{ version: 1, runtimeLocations: [] }]),
      owner,
      environmentId
    );
    expect(result.safe).toBe(false);
    await expect(
      environmentSecretPins(
        env,
        dbOf([{ version: 1, runtimeLocations: [] }]),
        owner,
        environmentId
      )(['/kilo/i/secrets/a'])
    ).resolves.toEqual(['/kilo/i/secrets/a']);
  });

  it('protects every candidate when a version-2 workspace has no placed sandbox', async () => {
    const result = await collectEnvironmentSecretPins(
      env,
      dbOf([{ version: 2, runtimeLocations: [] }]),
      owner,
      environmentId
    );
    expect(result).toEqual({ safe: false, parameters: [] });
    expect(pins).not.toHaveBeenCalled();
  });

  it('protects every candidate when a placement entry is malformed', async () => {
    const result = await collectEnvironmentSecretPins(
      env,
      dbOf([{ version: 2, runtimeLocations: [{ sandboxId: '', provider: 'vercel' }] }]),
      owner,
      environmentId
    );
    expect(result).toEqual({ safe: false, parameters: [] });
    expect(pins).not.toHaveBeenCalled();
  });

  it('reads no workspace pin when a legacy workspace is mixed with placed workspaces', async () => {
    const result = await collectEnvironmentSecretPins(
      env,
      dbOf([
        { version: 2, runtimeLocations: placed('sbx-placed-1') },
        { version: 1, runtimeLocations: placed('sbx-legacy-1') },
      ]),
      owner,
      environmentId
    );
    expect(result).toEqual({ safe: false, parameters: [] });
    expect(getStub).not.toHaveBeenCalled();
    expect(pins).not.toHaveBeenCalled();
  });

  it('reads no workspace pin when an unplaced workspace is mixed with placed', async () => {
    const result = await collectEnvironmentSecretPins(
      env,
      dbOf([
        { version: 2, runtimeLocations: placed('sbx-placed-1') },
        { version: 2, runtimeLocations: [] },
      ]),
      owner,
      environmentId
    );
    expect(result).toEqual({ safe: false, parameters: [] });
    expect(getStub).not.toHaveBeenCalled();
    expect(pins).not.toHaveBeenCalled();
  });

  it('protects every candidate when a workspace pin read fails', async () => {
    pins.mockRejectedValue(new Error('Durable Object unavailable'));
    const result = await collectEnvironmentSecretPins(
      env,
      dbOf([{ version: 2, runtimeLocations: placed('sbx-placed-1') }]),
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

  it('keeps the deleting tenant parameters while its marker exists', async () => {
    recentRead.mockImplementation(
      async (_db: unknown, scope: { id: string }, id: string) =>
        scope.id === 'user-1' && id === environmentId
    );
    const result = await collectEnvironmentSecretPins(env, dbOf([]), owner, environmentId);
    expect(result).toEqual({ safe: false, parameters: [] });
    expect(recentRead).toHaveBeenCalledWith(
      expect.anything(),
      owner,
      environmentId,
      expect.any(Number)
    );
  });

  it('does not see another tenant marker for the same environment id', async () => {
    recentRead.mockImplementation(
      async (_db: unknown, scope: { id: string }, id: string) =>
        scope.id === 'user-2' && id === environmentId
    );
    const result = await collectEnvironmentSecretPins(env, dbOf([]), owner, environmentId);
    expect(result).toEqual({ safe: true, parameters: [] });
    expect(recentRead).toHaveBeenCalledWith(
      expect.anything(),
      owner,
      environmentId,
      expect.any(Number)
    );
  });

  it('protects every candidate when the owner has too many live workspaces', async () => {
    const rows = Array.from({ length: 101 }, () => ({
      version: 2,
      runtimeLocations: placed('sbx-placed-1'),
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
