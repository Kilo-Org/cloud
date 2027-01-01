import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createUtsFixture } from '@kilocode/worker-uts-auth/testing';
import type { WorkerDb } from '@kilocode/db/client';
import worker from '../../server.js';
import type * as CloudAgentProfile from '@kilocode/cloud-agent-profile';
import type { TRPCContext } from '../../types.js';
import type * as BalanceValidation from '../../balance-validation.js';
import type * as OrganizationSsoModule from '@kilocode/worker-utils/organization-sso';

const {
  access,
  readReference,
  loadInput,
  resolveTarget,
  targetPolicy,
  getPgDb,
  balance,
  getWorkerDb,
  collect,
  admitsInteractiveOrganizationCredential,
} = vi.hoisted(() => ({
  access: vi.fn(),
  readReference: vi.fn(),
  loadInput: vi.fn(),
  resolveTarget: vi.fn(),
  targetPolicy: vi.fn(),
  getPgDb: vi.fn(),
  balance: vi.fn(),
  collect: vi.fn(),
  admitsInteractiveOrganizationCredential: vi.fn(),
  getWorkerDb: vi.fn(() => ({
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => [{ api_token_pepper: null, blocked_reason: null }],
        }),
      }),
    }),
  })),
}));

vi.mock('@kilocode/cloud-agent-profile', async importOriginal => ({
  ...(await importOriginal<typeof CloudAgentProfile>()),
  readEnvironmentReference: readReference,
  loadEnvironmentBuildInput: loadInput,
}));
vi.mock('../../environment-build/target.js', () => ({
  resolveEnvironmentBuildTarget: resolveTarget,
}));
vi.mock('../../v1/admission.js', () => ({
  environmentBuildTargetPolicy: targetPolicy,
  managedComputeSkipsBalance: (admission: { policy: string; admitted: boolean }) =>
    admission.policy === 'exempt' || (admission.policy === 'shadow' && admission.admitted),
}));
vi.mock('../../db/pg.js', () => ({ getPgDb }));
vi.mock('../../environment-build/access.js', () => ({ environmentActorAccess: access }));
vi.mock('../../balance-validation.js', async importOriginal => ({
  ...(await importOriginal<typeof BalanceValidation>()),
  validateBalanceOnly: balance,
}));
vi.mock('@kilocode/db/client', () => ({ getWorkerDb }));
vi.mock('cloudflare:workers', () => ({ DurableObject: class DurableObject {} }));
vi.mock('../../v1/environment-secret-pins.js', () => ({
  collectEnvironmentSecretPins: (...args: unknown[]) => collect(...args),
}));
vi.mock('@kilocode/worker-utils/organization-sso', async importOriginal => ({
  ...(await importOriginal<typeof OrganizationSsoModule>()),
  admitsInteractiveOrganizationCredential,
}));

const environmentBuildFixture = createUtsFixture();

import { router } from '../auth.js';
import {
  buildEnvironment,
  cancelEnvironmentBuild,
  getEnvironmentBuildLogs,
  getEnvironmentBuildStatus,
  getEnvironmentNetworkSecretPins,
} from './environment-build.js';

const environmentId = '8f1f1c58-6c3f-4a1a-9e64-0d5f1f3c2b11';
const organizationId = '11111111-1111-4111-8111-111111111111';
const buildId = 'b0b4a9cf-7d8e-4a49-9d5e-6ef2b9b0f2aa';
const ownEnvironment = { owner: { type: 'user', id: 'personal-user' }, configurationRevision: 3 };
const status = {
  environmentId,
  supported: true,
  unsupportedReason: null,
  configurationRevision: 3,
  activeBuild: null,
  latestBuild: null,
  published: null,
  automaticBackoff: null,
  sessionPreparationBudgetMs: 600_000,
};
const logs = {
  buildId,
  lines: [{ seq: 0, text: 'Environment ready' }],
  nextCursor: 1,
  truncated: false,
  complete: true,
};

const buildRouter = router({
  buildEnvironment,
  cancelEnvironmentBuild,
  getEnvironmentBuildLogs,
  getEnvironmentBuildStatus,
  getEnvironmentNetworkSecretPins,
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => {
    resolve = res;
  });
  return { promise, resolve };
}

function setup(extra: Partial<TRPCContext> = {}) {
  const stub = {
    status: vi.fn().mockResolvedValue(status),
    logs: vi.fn().mockResolvedValue(logs),
    requestBuild: vi.fn().mockResolvedValue({ status: 'accepted', buildId, created: true }),
    cancel: vi.fn().mockResolvedValue({ status: 'canceled' }),
    environmentDeleted: vi.fn().mockResolvedValue(undefined),
  };
  const coordinator = { getByName: vi.fn(() => stub) };
  const context = {
    userId: 'customer-user',
    authToken: 'customer-token',
    request: new Request('https://worker.test/trpc'),
    env: { ENVIRONMENT_BUILD: coordinator },
    ...extra,
  } as unknown as TRPCContext;
  return {
    stub,
    coordinator,
    context,
    caller: buildRouter.createCaller(context),
  };
}

/** A caller the auth middleware admitted for a personal read: no customer credential. */
function scoped(actor = 'personal-user') {
  return setup({ userId: '', authToken: '', utsEnvironmentBuildReadUserId: actor });
}

beforeEach(() => {
  vi.clearAllMocks();
  readReference.mockResolvedValue(ownEnvironment);
  loadInput.mockResolvedValue({
    reference: ownEnvironment,
    repoFullName: 'acme/repo',
    commands: [],
    sandboxAllocation: null,
    egressMode: null,
  });
  resolveTarget.mockResolvedValue({
    ok: true,
    target: { provider: 'cloudflare-containers', instance: 'standard-3' },
  });
  targetPolicy.mockResolvedValue({ policy: 'charged', admitted: true });
  access.mockResolvedValue('manage');
  getPgDb.mockReturnValue({} as WorkerDb);
  balance.mockResolvedValue({ success: true });
  admitsInteractiveOrganizationCredential.mockReset().mockResolvedValue(true);
});

it('enforces signed build-read admission through the Worker entrypoint', async () => {
  const fixture = await environmentBuildFixture;
  const claims = {
    aud: 'cloud-agent-next',
    scope: 'cloud-agent-next:environment-build.read',
    sub: 'personal-user',
    client_id: 'kilo-web',
  };
  const { context, coordinator } = setup();
  const foreignEnvironmentId = '6dc47cac-795a-41f3-903a-3587d6304c7d';
  const orgEnvironmentId = '24d07f30-a993-40d0-a9d4-505a89a78a38';
  readReference.mockImplementation(async (_db, id: string) => {
    switch (id) {
      case environmentId:
        return ownEnvironment;
      case foreignEnvironmentId:
        return { ...ownEnvironment, owner: { type: 'user', id: 'other-user' } };
      case orgEnvironmentId:
        return { ...ownEnvironment, owner: { type: 'organization', id: organizationId } };
      default:
        return null;
    }
  });
  const env = {
    ...context.env,
    ENVIRONMENT: 'development',
    NEXTAUTH_SECRET: { get: async () => 'fixture-legacy-signing' },
    UTS_FEED: fixture.feed,
    HYPERDRIVE: { connectionString: 'postgres://fixture' },
  } as TRPCContext['env'];
  const bearer = await fixture.mint(claims);
  const request = async (
    bindings: TRPCContext['env'],
    procedure: string,
    input: object,
    token = bearer
  ) => {
    const url = new URL(`http://localhost:8794/trpc/${procedure}`);
    url.searchParams.set('input', JSON.stringify(input));
    const pending: Promise<unknown>[] = [];
    const execution = {
      waitUntil: (promise: Promise<unknown>) => void pending.push(promise),
      passThroughOnException() {},
      props: {},
    } as ExecutionContext;
    const response = await worker.fetch(
      new Request(url, { headers: { authorization: `Bearer ${token}` } }),
      bindings,
      execution
    );
    await Promise.allSettled(pending);
    return response;
  };

  const own = await request(env, 'getEnvironmentBuildStatus', { environmentId });
  expect(own.status).toBe(200);
  expect(await own.json()).toEqual({ result: { data: status } });
  const ownLogs = await request(env, 'getEnvironmentBuildLogs', { environmentId, buildId });
  expect(ownLogs.status).toBe(200);
  expect(await ownLogs.json()).toEqual({ result: { data: logs } });
  expect(coordinator.getByName.mock.calls).toEqual([[environmentId], [environmentId]]);
  coordinator.getByName.mockClear();

  for (const [input, code] of [
    [{ environmentId: foreignEnvironmentId, buildId }, 404],
    [{ environmentId: orgEnvironmentId, buildId }, 404],
    [{ environmentId: orgEnvironmentId, buildId, kilocodeOrganizationId: organizationId }, 403],
    [{ environmentId: organizationId, buildId }, 404],
  ] as const) {
    expect((await request(env, 'getEnvironmentBuildLogs', input)).status).toBe(code);
  }
  const otherActor = await fixture.mint({ ...claims, sub: 'other-user' });
  expect(
    (await request(env, 'getEnvironmentBuildStatus', { environmentId }, otherActor)).status
  ).toBe(404);
  expect(coordinator.getByName).not.toHaveBeenCalled();
  expect(balance).not.toHaveBeenCalled();
});

describe('personal environment build reads', () => {
  it('reads the scoped actor own environment without a customer token', async () => {
    const harness = scoped();
    await expect(harness.caller.getEnvironmentBuildStatus({ environmentId })).resolves.toEqual(
      status
    );
    await expect(
      harness.caller.getEnvironmentBuildLogs({ environmentId, buildId, limit: 500 })
    ).resolves.toEqual(logs);
    expect(access).toHaveBeenCalledWith({}, { type: 'user', id: 'personal-user' }, 'personal-user');
    expect(harness.stub.status).toHaveBeenCalledWith({
      environmentId,
      owner: { type: 'user', id: 'personal-user' },
      configurationRevision: 3,
    });
    expect(harness.stub.logs).toHaveBeenCalledWith({
      environmentId,
      buildId,
      cursor: undefined,
      limit: 500,
    });
  });

  it('refuses an organization scope and another user environment before the coordinator', async () => {
    const harness = scoped();
    await expect(
      harness.caller.getEnvironmentBuildStatus({
        environmentId,
        kilocodeOrganizationId: organizationId,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(readReference).not.toHaveBeenCalled();

    readReference.mockResolvedValue({
      owner: { type: 'user', id: 'other-user' },
      configurationRevision: 3,
    });
    await expect(harness.caller.getEnvironmentBuildStatus({ environmentId })).rejects.toMatchObject(
      { code: 'NOT_FOUND' }
    );
    expect(access).not.toHaveBeenCalled();
    expect(harness.stub.status).not.toHaveBeenCalled();
  });

  it('refuses an environment the scoped actor may not touch', async () => {
    access.mockResolvedValue('none');
    const harness = scoped();
    await expect(harness.caller.getEnvironmentBuildStatus({ environmentId })).rejects.toMatchObject(
      { code: 'NOT_FOUND' }
    );
    expect(harness.stub.status).not.toHaveBeenCalled();
  });

  it('refuses the mutating procedures without a customer token', async () => {
    const harness = scoped();
    await expect(
      harness.caller.buildEnvironment({ environmentId, expectedRevision: 3, requestId: buildId })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    await expect(
      harness.caller.cancelEnvironmentBuild({ environmentId, buildId })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    expect(readReference).not.toHaveBeenCalled();
    expect(harness.stub.requestBuild).not.toHaveBeenCalled();
    expect(harness.stub.cancel).not.toHaveBeenCalled();
  });
});

describe('existing customer environment build calls', () => {
  const customerEnvironment = {
    owner: { type: 'user', id: 'customer-user' },
    configurationRevision: 3,
  };

  it('keeps the customer identity for its own and for an organization environment', async () => {
    readReference.mockResolvedValue(customerEnvironment);
    const harness = setup();
    await expect(harness.caller.getEnvironmentBuildStatus({ environmentId })).resolves.toEqual(
      status
    );
    expect(access).toHaveBeenLastCalledWith(
      {},
      { type: 'user', id: 'customer-user' },
      'customer-user'
    );

    readReference.mockResolvedValue({
      owner: { type: 'organization', id: organizationId },
      configurationRevision: 3,
    });
    await expect(
      harness.caller.getEnvironmentBuildStatus({
        environmentId,
        kilocodeOrganizationId: organizationId,
      })
    ).resolves.toEqual(status);
    expect(access).toHaveBeenLastCalledWith(
      {},
      { type: 'organization', id: organizationId },
      'customer-user'
    );
  });

  it('still builds and cancels with the customer token', async () => {
    readReference.mockResolvedValue(customerEnvironment);
    loadInput.mockResolvedValue({
      reference: customerEnvironment,
      repoFullName: 'acme/repo',
      commands: [],
      sandboxAllocation: null,
      egressMode: null,
    });
    const harness = setup();
    await expect(
      harness.caller.buildEnvironment({ environmentId, expectedRevision: 3, requestId: buildId })
    ).resolves.toEqual({ status: 'accepted', buildId, created: true });
    expect(balance).toHaveBeenCalledWith(
      'customer-token',
      undefined,
      harness.context.env,
      undefined
    );
    await expect(
      harness.caller.cancelEnvironmentBuild({ environmentId, buildId })
    ).resolves.toEqual({ status: 'canceled' });
  });

  it.each([
    { policy: 'exempt', admitted: true },
    { policy: 'shadow', admitted: true },
  ])('skips the compute balance for a %j managed target', async ({ policy, admitted }) => {
    loadInput.mockResolvedValue({
      reference: customerEnvironment,
      repoFullName: 'acme/repo',
      commands: [],
      sandboxAllocation: null,
      egressMode: null,
    });
    targetPolicy.mockResolvedValue({ policy, admitted });
    const harness = setup();
    await expect(
      harness.caller.buildEnvironment({ environmentId, expectedRevision: 3, requestId: buildId })
    ).resolves.toEqual({ status: 'accepted', buildId, created: true });
    expect(balance).not.toHaveBeenCalled();
    expect(harness.stub.requestBuild).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedTarget: { provider: 'cloudflare-containers', instance: 'standard-3' },
      })
    );
  });

  it('keeps the compute balance for a denied shadow managed target', async () => {
    loadInput.mockResolvedValue({
      reference: customerEnvironment,
      repoFullName: 'acme/repo',
      commands: [],
      sandboxAllocation: null,
      egressMode: null,
    });
    targetPolicy.mockResolvedValue({ policy: 'shadow', admitted: false });
    balance.mockResolvedValue({ success: false, status: 402, message: 'no' });
    const harness = setup();
    await expect(
      harness.caller.buildEnvironment({ environmentId, expectedRevision: 3, requestId: buildId })
    ).resolves.toEqual({ status: 'rejected', reason: 'billing_blocked' });
    expect(balance).toHaveBeenCalled();
    expect(harness.stub.requestBuild).not.toHaveBeenCalled();
  });

  it.each([500, 503] as const)('starts no build while the balance answers %i', async status => {
    loadInput.mockResolvedValue({
      reference: customerEnvironment,
      repoFullName: 'acme/repo',
      commands: [],
      sandboxAllocation: null,
      egressMode: null,
    });
    balance.mockResolvedValue({ success: false, status, message: 'Failed to verify balance' });
    const harness = setup();
    await expect(
      harness.caller.buildEnvironment({ environmentId, expectedRevision: 3, requestId: buildId })
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(harness.stub.requestBuild).not.toHaveBeenCalled();
  });

  it('refuses a build when the coordinator resolves a different target than the waived one', async () => {
    loadInput.mockResolvedValue({
      reference: customerEnvironment,
      repoFullName: 'acme/repo',
      commands: [],
      sandboxAllocation: null,
      egressMode: null,
    });
    targetPolicy.mockResolvedValue({ policy: 'exempt', admitted: true });
    resolveTarget.mockResolvedValue({
      ok: true,
      target: { provider: 'cloudflare-containers', instance: 'standard-3' },
    });
    const harness = setup();
    harness.stub.requestBuild.mockResolvedValue({
      status: 'rejected',
      reason: 'unsupported_provider',
    });
    await expect(
      harness.caller.buildEnvironment({ environmentId, expectedRevision: 3, requestId: buildId })
    ).resolves.toEqual({ status: 'rejected', reason: 'unsupported_provider' });
    expect(balance).not.toHaveBeenCalled();
    expect(harness.stub.requestBuild).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedTarget: { provider: 'cloudflare-containers', instance: 'standard-3' },
      })
    );
  });

  it('rejects an unsupported target before the compute balance', async () => {
    loadInput.mockResolvedValue({
      reference: customerEnvironment,
      repoFullName: 'acme/repo',
      commands: [],
      sandboxAllocation: null,
      egressMode: null,
    });
    resolveTarget.mockResolvedValue({
      ok: false,
      provider: null,
      reason: 'The build has no repository',
    });
    const harness = setup();
    await expect(
      harness.caller.buildEnvironment({ environmentId, expectedRevision: 3, requestId: buildId })
    ).resolves.toEqual({ status: 'rejected', reason: 'unsupported_provider' });
    expect(balance).not.toHaveBeenCalled();
    expect(harness.stub.requestBuild).not.toHaveBeenCalled();
  });
});

describe('environment build authorization work', () => {
  const customerEnvironment = {
    owner: { type: 'user', id: 'customer-user' },
    configurationRevision: 3,
  };
  const organizationEnvironment = {
    owner: { type: 'organization', id: organizationId },
    configurationRevision: 3,
  };
  const buildInput = (reference: object) => ({
    reference,
    repoFullName: 'acme/repo',
    commands: [],
    sandboxAllocation: null,
    egressMode: null,
  });

  it('authorizes a personal build from one environment read and reuses its client', async () => {
    loadInput.mockResolvedValue(buildInput(customerEnvironment));
    const harness = setup();

    await expect(
      harness.caller.buildEnvironment({ environmentId, expectedRevision: 3, requestId: buildId })
    ).resolves.toEqual({ status: 'accepted', buildId, created: true });

    expect(readReference).not.toHaveBeenCalled();
    expect(loadInput).toHaveBeenCalledTimes(1);
    expect(getPgDb).toHaveBeenCalledTimes(1);
    const database = getPgDb.mock.results[0]?.value;
    expect(access).toHaveBeenCalledTimes(1);
    expect(access).toHaveBeenCalledWith(
      database,
      { type: 'user', id: 'customer-user' },
      'customer-user'
    );
    expect(resolveTarget).toHaveBeenCalledWith(expect.objectContaining({ db: database }));
  });

  it('keeps a foreign personal environment away from the access check', async () => {
    loadInput.mockResolvedValue(
      buildInput({ owner: { type: 'user', id: 'other-user' }, configurationRevision: 3 })
    );
    const harness = setup();

    await expect(
      harness.caller.buildEnvironment({ environmentId, expectedRevision: 3, requestId: buildId })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    expect(readReference).not.toHaveBeenCalled();
    expect(loadInput).toHaveBeenCalledTimes(1);
    expect(access).not.toHaveBeenCalled();
    expect(resolveTarget).not.toHaveBeenCalled();
    expect(balance).not.toHaveBeenCalled();
    expect(harness.coordinator.getByName).not.toHaveBeenCalled();
  });

  it('finishes the personal read and owner check before the access check', async () => {
    const read = deferred<ReturnType<typeof buildInput> | null>();
    loadInput.mockReturnValue(read.promise);
    const harness = setup();

    const pending = harness.caller.buildEnvironment({
      environmentId,
      expectedRevision: 3,
      requestId: buildId,
    });
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(getPgDb).toHaveBeenCalledTimes(1);
    expect(loadInput).toHaveBeenCalledTimes(1);
    expect(access).not.toHaveBeenCalled();
    expect(harness.coordinator.getByName).not.toHaveBeenCalled();

    read.resolve(buildInput(customerEnvironment));
    await expect(pending).resolves.toEqual({ status: 'accepted', buildId, created: true });
    expect(access).toHaveBeenCalledTimes(1);
    expect(access.mock.calls[0]?.[0]).toBe(getPgDb.mock.results[0]?.value);
  });

  it('overlaps the organization environment read and access check on separate clients', async () => {
    const readClient = {};
    const accessClient = {};
    getPgDb.mockReturnValueOnce(readClient).mockReturnValueOnce(accessClient);
    const read = deferred<ReturnType<typeof buildInput> | null>();
    const resolvedAccess = deferred<'manage' | 'read' | 'none'>();
    loadInput.mockReturnValue(read.promise);
    access.mockReturnValue(resolvedAccess.promise);
    const harness = setup();

    const pending = harness.caller.buildEnvironment({
      environmentId,
      kilocodeOrganizationId: organizationId,
      expectedRevision: 3,
      requestId: buildId,
    });
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(getPgDb).toHaveBeenCalledTimes(2);
    expect(readClient).not.toBe(accessClient);
    expect(loadInput).toHaveBeenCalledTimes(1);
    expect(loadInput.mock.calls[0]?.[0]).toBe(readClient);
    expect(access).toHaveBeenCalledTimes(1);
    expect(access.mock.calls[0]?.[0]).toBe(accessClient);
    expect(harness.coordinator.getByName).not.toHaveBeenCalled();

    read.resolve(buildInput(organizationEnvironment));
    resolvedAccess.resolve('manage');
    await expect(pending).resolves.toEqual({ status: 'accepted', buildId, created: true });
    expect(resolveTarget).toHaveBeenCalledWith(expect.objectContaining({ db: readClient }));
  });

  it('rejects a missing organization environment without probing SSO or the coordinator', async () => {
    loadInput.mockResolvedValue(null);
    const harness = setup();

    await expect(
      harness.caller.buildEnvironment({
        environmentId,
        kilocodeOrganizationId: organizationId,
        expectedRevision: 3,
        requestId: buildId,
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    expect(readReference).not.toHaveBeenCalled();
    expect(loadInput).toHaveBeenCalledTimes(1);
    expect(resolveTarget).not.toHaveBeenCalled();
    expect(balance).not.toHaveBeenCalled();
    expect(admitsInteractiveOrganizationCredential).not.toHaveBeenCalled();
    expect(harness.coordinator.getByName).not.toHaveBeenCalled();
  });
});

describe('tenant-bound credentials', () => {
  const otherOrganizationId = '22222222-2222-4222-8222-222222222222';
  const orgEnvironment = {
    owner: { type: 'organization', id: organizationId },
    configurationRevision: 3,
  };

  beforeEach(() => {
    collect.mockResolvedValue({ safe: true, parameters: [] });
  });

  it('rejects an organization-bound legacy token outside its organization before any lookup', async () => {
    const harness = setup({ legacyTokenOrganizationId: organizationId });
    await expect(harness.caller.getEnvironmentBuildStatus({ environmentId })).rejects.toMatchObject(
      { code: 'FORBIDDEN' }
    );
    await expect(
      harness.caller.getEnvironmentBuildStatus({
        environmentId,
        kilocodeOrganizationId: otherOrganizationId,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      harness.caller.getEnvironmentNetworkSecretPins({ environmentId })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      harness.caller.getEnvironmentNetworkSecretPins({
        environmentId,
        kilocodeOrganizationId: otherOrganizationId,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(readReference).not.toHaveBeenCalled();
    expect(access).not.toHaveBeenCalled();
    expect(collect).not.toHaveBeenCalled();
    expect(harness.stub.status).not.toHaveBeenCalled();
  });

  it('permits an organization-bound legacy token on its own organization', async () => {
    readReference.mockResolvedValue(orgEnvironment);
    const harness = setup({ legacyTokenOrganizationId: organizationId });
    await expect(
      harness.caller.getEnvironmentBuildStatus({
        environmentId,
        kilocodeOrganizationId: organizationId,
      })
    ).resolves.toEqual(status);
    await expect(
      harness.caller.getEnvironmentNetworkSecretPins({
        environmentId,
        kilocodeOrganizationId: organizationId,
      })
    ).resolves.toEqual({ safe: true, parameters: [] });
  });

  it('rejects a personal-bound hosted token on any organization scope', async () => {
    const harness = setup({ hostedTenant: { organizationId: null } });
    await expect(
      harness.caller.getEnvironmentBuildStatus({
        environmentId,
        kilocodeOrganizationId: organizationId,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      harness.caller.getEnvironmentNetworkSecretPins({
        environmentId,
        kilocodeOrganizationId: organizationId,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(readReference).not.toHaveBeenCalled();
    expect(collect).not.toHaveBeenCalled();
  });

  it('rejects an organization-bound hosted token on personal and other organization scopes', async () => {
    const harness = setup({ hostedTenant: { organizationId: organizationId } });
    await expect(
      harness.caller.getEnvironmentNetworkSecretPins({ environmentId })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      harness.caller.getEnvironmentNetworkSecretPins({
        environmentId,
        kilocodeOrganizationId: otherOrganizationId,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(readReference).not.toHaveBeenCalled();
    expect(collect).not.toHaveBeenCalled();

    readReference.mockResolvedValue(orgEnvironment);
    await expect(
      harness.caller.getEnvironmentNetworkSecretPins({
        environmentId,
        kilocodeOrganizationId: organizationId,
      })
    ).resolves.toEqual({ safe: true, parameters: [] });
  });
});

describe('environment network secret pins', () => {
  it('reads the caller own environment', async () => {
    collect.mockResolvedValue({ safe: true, parameters: ['/kilo/i/secrets/a'] });
    readReference.mockResolvedValue({
      owner: { type: 'user', id: 'customer-user' },
      configurationRevision: 3,
    });
    const harness = setup();
    await expect(
      harness.caller.getEnvironmentNetworkSecretPins({ environmentId })
    ).resolves.toEqual({ safe: true, parameters: ['/kilo/i/secrets/a'] });
    expect(collect).toHaveBeenCalledWith(
      harness.context.env,
      {},
      { type: 'user', id: 'customer-user' },
      environmentId
    );
  });

  it('refuses another owner environment before the recent-read lookup', async () => {
    readReference.mockResolvedValue({
      owner: { type: 'user', id: 'other-user' },
      configurationRevision: 3,
    });
    const harness = setup();
    await expect(
      harness.caller.getEnvironmentNetworkSecretPins({ environmentId })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(collect).not.toHaveBeenCalled();
  });

  it('reports after the environment row is gone', async () => {
    collect.mockResolvedValue({ safe: false, parameters: [] });
    readReference.mockResolvedValue(null);
    const harness = setup();
    await expect(
      harness.caller.getEnvironmentNetworkSecretPins({ environmentId })
    ).resolves.toEqual({ safe: false, parameters: [] });
    expect(collect).toHaveBeenCalled();
  });
});

describe('forwarded kilo-api environment build status reads', () => {
  const mobileClaims = {
    aud: 'kilo-api',
    scope: 'kilo-api:cloud-agent.sessions.read',
    sub: 'mobile-user',
    client_id: 'kilo-mobile',
  };
  const foreignEnvironmentId = '6dc47cac-795a-41f3-903a-3587d6304c7d';
  const orgEnvironmentId = '24d07f30-a993-40d0-a9d4-505a89a78a38';

  function workerEnv(
    harness: ReturnType<typeof setup>,
    fixture: Awaited<typeof environmentBuildFixture>
  ) {
    return {
      ...harness.context.env,
      ENVIRONMENT: 'development',
      NEXTAUTH_SECRET: { get: async () => 'fixture-legacy-signing' },
      UTS_FEED: fixture.feed,
      HYPERDRIVE: { connectionString: 'fixture' },
    } as TRPCContext['env'];
  }

  async function workerRequest(
    env: TRPCContext['env'],
    token: string,
    procedure: string,
    input: object,
    method = 'GET'
  ) {
    const url = new URL(`https://example.test/trpc/${procedure}`);
    if (method === 'GET') url.searchParams.set('input', JSON.stringify(input));
    const pending: Promise<unknown>[] = [];
    const execution = {
      waitUntil: (promise: Promise<unknown>) => void pending.push(promise),
      passThroughOnException() {},
      props: {},
    } as ExecutionContext;
    const response = await worker.fetch(
      new Request(url, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
        },
        body: method === 'POST' ? JSON.stringify(input) : undefined,
      }),
      env,
      execution
    );
    await Promise.allSettled(pending);
    return response;
  }

  it('reads personal and organization build status through the Worker entrypoint', async () => {
    const fixture = await environmentBuildFixture;
    const token = await fixture.mint(mobileClaims);
    const harness = setup();
    const env = workerEnv(harness, fixture);
    const personalEnvironment = {
      owner: { type: 'user', id: 'mobile-user' },
      configurationRevision: 3,
    };
    const orgEnvironment = {
      owner: { type: 'organization', id: organizationId },
      configurationRevision: 3,
    };
    readReference.mockImplementation(async (_db, id: string) => {
      switch (id) {
        case environmentId:
          return personalEnvironment;
        case foreignEnvironmentId:
          return { ...ownEnvironment, owner: { type: 'user', id: 'other-user' } };
        case orgEnvironmentId:
          return orgEnvironment;
        default:
          return null;
      }
    });
    access.mockImplementation(
      async (_db: unknown, owner: { type: 'user' | 'organization'; id: string }, actor: string) => {
        if (owner.type === 'user') return owner.id === actor ? 'manage' : 'none';
        return actor === 'mobile-user' ? 'read' : 'none';
      }
    );

    const personal = await workerRequest(env, token, 'getEnvironmentBuildStatus', {
      environmentId,
    });
    expect(personal.status).toBe(200);
    expect(await personal.json()).toEqual({ result: { data: status } });

    const organization = await workerRequest(env, token, 'getEnvironmentBuildStatus', {
      environmentId: orgEnvironmentId,
      kilocodeOrganizationId: organizationId,
    });
    expect(organization.status).toBe(200);
    expect(await organization.json()).toEqual({ result: { data: status } });
    expect(admitsInteractiveOrganizationCredential).toHaveBeenCalledWith(expect.anything(), {
      organizationId,
      amr: undefined,
    });
    expect(harness.stub.status).toHaveBeenCalledTimes(2);

    const foreign = await workerRequest(env, token, 'getEnvironmentBuildStatus', {
      environmentId: foreignEnvironmentId,
    });
    expect(foreign.status).toBe(404);

    const otherToken = await fixture.mint({ ...mobileClaims, sub: 'other-member' });
    const nonMember = await workerRequest(env, otherToken, 'getEnvironmentBuildStatus', {
      environmentId: orgEnvironmentId,
      kilocodeOrganizationId: organizationId,
    });
    expect(nonMember.status).toBe(404);
  });

  it('refuses organization status reads when live SSO denies', async () => {
    const fixture = await environmentBuildFixture;
    const token = await fixture.mint(mobileClaims);
    const harness = setup();
    const env = workerEnv(harness, fixture);
    readReference.mockResolvedValue({
      owner: { type: 'organization', id: organizationId },
      configurationRevision: 3,
    });
    access.mockResolvedValue('read');
    admitsInteractiveOrganizationCredential.mockResolvedValue(false);

    const response = await workerRequest(env, token, 'getEnvironmentBuildStatus', {
      environmentId: orgEnvironmentId,
      kilocodeOrganizationId: organizationId,
    });
    expect(response.status).toBe(403);
    expect(harness.stub.status).not.toHaveBeenCalled();
  });

  it('keeps forwarded kilo-api grants off logs, mutations, secret pins and batches', async () => {
    const fixture = await environmentBuildFixture;
    const token = await fixture.mint(mobileClaims);
    const harness = setup();
    const env = workerEnv(harness, fixture);

    const logsResponse = await workerRequest(env, token, 'getEnvironmentBuildLogs', {
      environmentId,
      buildId,
    });
    expect(logsResponse.status).toBe(403);

    for (const [procedure, body] of [
      ['buildEnvironment', { environmentId, expectedRevision: 3, requestId: buildId }],
      ['cancelEnvironmentBuild', { environmentId, buildId }],
    ] as const) {
      const response = await workerRequest(env, token, procedure, body, 'POST');
      expect(response.status, procedure).toBe(401);
    }

    const pins = await workerRequest(env, token, 'getEnvironmentNetworkSecretPins', {
      environmentId,
    });
    expect(pins.status).toBe(401);

    const batched = await workerRequest(
      env,
      token,
      'getEnvironmentBuildStatus,getEnvironmentBuildLogs?batch=1',
      {}
    );
    expect(batched.status).toBe(401);
    expect(harness.stub.status).not.toHaveBeenCalled();
    expect(harness.stub.logs).not.toHaveBeenCalled();
    expect(harness.stub.requestBuild).not.toHaveBeenCalled();
    expect(harness.stub.cancel).not.toHaveBeenCalled();
  });

  it('accepts the session reader only on build status and refuses the rest', async () => {
    readReference.mockResolvedValue({
      owner: { type: 'user', id: 'mobile-user' },
      configurationRevision: 3,
    });
    const reader = setup({
      userId: 'mobile-user',
      authToken: '',
      utsSessionReaderUserId: 'mobile-user',
    });
    await expect(reader.caller.getEnvironmentBuildStatus({ environmentId })).resolves.toEqual(
      status
    );

    const blocked = setup({
      userId: '',
      authToken: '',
      utsSessionReaderUserId: 'mobile-user',
    });
    await expect(
      blocked.caller.getEnvironmentBuildLogs({ environmentId, buildId })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    await expect(
      blocked.caller.buildEnvironment({
        environmentId,
        expectedRevision: 3,
        requestId: buildId,
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    await expect(
      blocked.caller.cancelEnvironmentBuild({ environmentId, buildId })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    await expect(
      blocked.caller.getEnvironmentNetworkSecretPins({ environmentId })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    expect(readReference).toHaveBeenCalledTimes(1);
    expect(blocked.stub.status).not.toHaveBeenCalled();
    expect(blocked.stub.logs).not.toHaveBeenCalled();
    expect(blocked.stub.requestBuild).not.toHaveBeenCalled();
    expect(blocked.stub.cancel).not.toHaveBeenCalled();
    expect(collect).not.toHaveBeenCalled();
  });
});
