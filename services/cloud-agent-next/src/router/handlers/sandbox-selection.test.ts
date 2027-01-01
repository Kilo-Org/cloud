import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TRPCError } from '@trpc/server';
import {
  getSandboxAllocationRequest,
  type SandboxSelectionCapabilities,
} from '@kilocode/worker-utils/sandbox-allocation';
import type { Env, TRPCContext } from '../../types.js';
import type { SandboxSelectionSnapshot } from '../../sandbox-selection.js';
import { router } from '../auth.js';
import { getSandboxSelectionOptions } from './sandbox-selection.js';

const {
  getPgDbMock,
  assertOrganizationMembershipMock,
  getSandboxSelectionCapabilitiesMock,
  getSandboxSelectionSnapshotMock,
  resolveSavedSandboxAllocationMock,
} = vi.hoisted(() => ({
  getPgDbMock: vi.fn(),
  assertOrganizationMembershipMock: vi.fn(),
  getSandboxSelectionCapabilitiesMock: vi.fn(),
  getSandboxSelectionSnapshotMock: vi.fn(),
  resolveSavedSandboxAllocationMock: vi.fn(),
}));

vi.mock('../../db/pg.js', () => ({ getPgDb: getPgDbMock }));
vi.mock('./organization-membership.js', () => ({
  assertOrganizationMembership: assertOrganizationMembershipMock,
}));
vi.mock('../../sandbox-selection.js', () => ({
  getSandboxSelectionCapabilities: getSandboxSelectionCapabilitiesMock,
  getSandboxSelectionSnapshot: getSandboxSelectionSnapshotMock,
}));
vi.mock('../../session/sandbox-allocation-resolution.js', () => ({
  resolveSavedSandboxAllocation: resolveSavedSandboxAllocationMock,
}));

const organizationId = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
const db = { id: 'request-db' };
const env = { HYPERDRIVE: { connectionString: 'postgres://test' } } as unknown as Env;

function capabilities(
  overrides: Partial<SandboxSelectionCapabilities> = {}
): SandboxSelectionCapabilities {
  return {
    enabled: true,
    defaultDestination: getSandboxAllocationRequest('cloudflare-containers-standard-3'),
    options: [],
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function caller(overrides: Partial<TRPCContext> = {}) {
  return router({ getSandboxSelectionOptions }).createCaller({
    env,
    userId: 'user-1',
    authToken: 'token',
    request: new Request('http://worker.test/trpc'),
    ...overrides,
  } satisfies TRPCContext);
}

beforeEach(() => {
  vi.resetAllMocks();
  getPgDbMock.mockReturnValue(db);
  assertOrganizationMembershipMock.mockResolvedValue(undefined);
  resolveSavedSandboxAllocationMock.mockResolvedValue(undefined);
  getSandboxSelectionSnapshotMock.mockImplementation(
    async (
      env: Env,
      owner: { userId: string; orgId?: string },
      options?: { capability?: 'review' | 'remediation'; ctx?: unknown }
    ) => ({
      capabilities: await getSandboxSelectionCapabilitiesMock(env, owner, options),
      owner,
      ...(options?.capability === undefined ? {} : { capability: options.capability }),
      ...(options?.ctx === undefined ? {} : { ctx: options.ctx }),
    })
  );
});

describe('getSandboxSelectionOptions', () => {
  it('starts the saved lookup concurrently and passes the in-flight capabilities once', async () => {
    const pendingSnapshot = deferred<SandboxSelectionSnapshot>();
    const pendingSaved = deferred<string | undefined>();
    getSandboxSelectionSnapshotMock.mockReturnValue(pendingSnapshot.promise);
    resolveSavedSandboxAllocationMock.mockReturnValue(pendingSaved.promise);

    const result = caller().getSandboxSelectionOptions({
      repositoryType: 'github',
      repositoryFullName: 'acme/repo',
    });

    // Both operations start before either settles.
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(getSandboxSelectionSnapshotMock).toHaveBeenCalledTimes(1);
    expect(resolveSavedSandboxAllocationMock).toHaveBeenCalledTimes(1);
    expect(resolveSavedSandboxAllocationMock.mock.calls[0]?.[0]).toMatchObject({
      capabilities: pendingSnapshot.promise,
      target: { platform: 'github', fullName: 'acme/repo' },
    });

    pendingSnapshot.resolve({ capabilities: capabilities(), owner: { userId: 'user-1' } });
    pendingSaved.resolve('cloudflare-containers-standard-4');

    await expect(result).resolves.toMatchObject({
      effectiveDestination: getSandboxAllocationRequest('cloudflare-containers-standard-4'),
    });
    expect(getSandboxSelectionSnapshotMock).toHaveBeenCalledTimes(1);
  });

  it('checks organization membership before starting capabilities or saved lookup', async () => {
    const pendingMembership = deferred<void>();
    assertOrganizationMembershipMock.mockReturnValue(pendingMembership.promise);
    getSandboxSelectionCapabilitiesMock.mockResolvedValue(capabilities());
    resolveSavedSandboxAllocationMock.mockResolvedValue(undefined);

    const result = caller().getSandboxSelectionOptions({
      kilocodeOrganizationId: organizationId,
      repositoryType: 'github',
    });

    await new Promise(resolve => setTimeout(resolve, 0));
    expect(assertOrganizationMembershipMock).toHaveBeenCalledWith(db, 'user-1', organizationId);
    expect(getSandboxSelectionCapabilitiesMock).not.toHaveBeenCalled();
    expect(resolveSavedSandboxAllocationMock).not.toHaveBeenCalled();

    pendingMembership.resolve();
    await result;

    expect(getSandboxSelectionCapabilitiesMock).toHaveBeenCalledTimes(1);
    expect(resolveSavedSandboxAllocationMock).toHaveBeenCalledWith(
      expect.objectContaining({ db, owner: { userId: 'user-1', orgId: organizationId } })
    );
    expect(getPgDbMock).toHaveBeenCalledTimes(1);
  });

  it('suppresses a saved-lookup failure when selection is disabled', async () => {
    const disabled = capabilities({ enabled: false, options: [] });
    getSandboxSelectionCapabilitiesMock.mockResolvedValue(disabled);
    resolveSavedSandboxAllocationMock.mockRejectedValue(new Error('database unavailable'));

    await expect(
      caller().getSandboxSelectionOptions({ repositoryType: 'github' })
    ).resolves.toEqual(disabled);
  });

  it('reports the capabilities failure when both lookups reject', async () => {
    const capabilitiesError = new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: 'billing unavailable',
    });
    getSandboxSelectionCapabilitiesMock.mockRejectedValue(capabilitiesError);
    resolveSavedSandboxAllocationMock.mockRejectedValue(new Error('database unavailable'));

    await expect(caller().getSandboxSelectionOptions({ repositoryType: 'github' })).rejects.toBe(
      capabilitiesError
    );
  });

  it('propagates a saved-lookup failure when selection is enabled', async () => {
    const databaseError = new Error('database unavailable');
    getSandboxSelectionCapabilitiesMock.mockResolvedValue(capabilities());
    resolveSavedSandboxAllocationMock.mockRejectedValue(databaseError);

    const error = await caller()
      .getSandboxSelectionOptions({ repositoryType: 'github' })
      .then(
        () => undefined,
        (reason: unknown) => reason
      );
    expect(error).toBeInstanceOf(TRPCError);
    expect((error as TRPCError).cause).toBe(databaseError);
  });

  it('never resolves saved settings without a repository type or for a review choice', async () => {
    const result = capabilities();
    getSandboxSelectionCapabilitiesMock.mockResolvedValue(result);

    await expect(caller().getSandboxSelectionOptions({})).resolves.toEqual(result);
    await expect(
      caller().getSandboxSelectionOptions({
        repositoryType: 'github',
        capability: 'review',
      })
    ).resolves.toEqual(result);
    expect(resolveSavedSandboxAllocationMock).not.toHaveBeenCalled();
    expect(getPgDbMock).not.toHaveBeenCalled();
  });

  it('rejects an organization-bound legacy token naming another organization or personal scope', async () => {
    const bound = caller({ legacyTokenOrganizationId: organizationId });
    for (const input of [{ kilocodeOrganizationId: 'b1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d' }, {}]) {
      await expect(bound.getSandboxSelectionOptions(input)).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
    }
    expect(assertOrganizationMembershipMock).not.toHaveBeenCalled();
    expect(getSandboxSelectionCapabilitiesMock).not.toHaveBeenCalled();
  });

  it('admits the bound organization case-insensitively', async () => {
    getSandboxSelectionCapabilitiesMock.mockResolvedValue(capabilities());
    await expect(
      caller({ legacyTokenOrganizationId: organizationId }).getSandboxSelectionOptions({
        kilocodeOrganizationId: organizationId.toUpperCase(),
      })
    ).resolves.toMatchObject({ enabled: true });
    expect(assertOrganizationMembershipMock).toHaveBeenCalledWith(db, 'user-1', organizationId);
    expect(getSandboxSelectionCapabilitiesMock).toHaveBeenCalledWith(
      env,
      { userId: 'user-1', orgId: organizationId },
      {}
    );
  });

  it('does not create a Postgres client when neither membership nor saved lookup is needed', async () => {
    const result = capabilities();
    getSandboxSelectionCapabilitiesMock.mockResolvedValue(result);

    await expect(
      caller().getSandboxSelectionOptions({ repositoryType: 'git' })
    ).resolves.toMatchObject({ enabled: true });
    expect(getPgDbMock).toHaveBeenCalledTimes(1);

    getPgDbMock.mockClear();
    await expect(caller().getSandboxSelectionOptions({})).resolves.toEqual(result);
    expect(getPgDbMock).not.toHaveBeenCalled();
  });
});
