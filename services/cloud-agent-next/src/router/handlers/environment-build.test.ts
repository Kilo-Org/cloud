import { beforeEach, describe, expect, it, vi } from 'vitest';
import { trpcServer } from '@hono/trpc-server';
import { Hono } from 'hono';
import { createUtsFixture } from '@kilocode/worker-uts-auth/testing';
import { findKiloUserPepper } from '@kilocode/worker-utils/kilo-token-auth';
import type { WorkerDb } from '@kilocode/db/client';
import type * as CloudAgentProfile from '@kilocode/cloud-agent-profile';
import type { TRPCContext } from '../../types.js';
import type { HonoContext } from '../../hono-context.js';
import { authMiddleware } from '../../middleware/auth.js';
import type * as BalanceValidation from '../../balance-validation.js';

const { access, readReference, getPgDb, balance } = vi.hoisted(() => ({
  access: vi.fn(),
  readReference: vi.fn(),
  getPgDb: vi.fn(),
  balance: vi.fn(),
}));

vi.mock('@kilocode/cloud-agent-profile', async importOriginal => ({
  ...(await importOriginal<typeof CloudAgentProfile>()),
  readEnvironmentReference: readReference,
}));
vi.mock('../../db/pg.js', () => ({ getPgDb }));
vi.mock('../../environment-build/access.js', () => ({ environmentActorAccess: access }));
vi.mock('../../balance-validation.js', async importOriginal => ({
  ...(await importOriginal<typeof BalanceValidation>()),
  validateBalanceOnly: balance,
}));
vi.mock('@kilocode/worker-utils/kilo-token-auth', () => ({ findKiloUserPepper: vi.fn() }));

import { router } from '../auth.js';
import {
  buildEnvironment,
  cancelEnvironmentBuild,
  getEnvironmentBuildLogs,
  getEnvironmentBuildStatus,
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
const logs = { buildId, lines: [], nextCursor: 0, truncated: false, complete: true };

const buildRouter = router({
  buildEnvironment,
  cancelEnvironmentBuild,
  getEnvironmentBuildLogs,
  getEnvironmentBuildStatus,
});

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
  access.mockResolvedValue('manage');
  getPgDb.mockReturnValue({} as WorkerDb);
  balance.mockResolvedValue({ success: true });
});

it('authorizes signed build reads at the HTTP boundary before calling the coordinator', async () => {
  const fixture = await createUtsFixture();
  const claims = {
    aud: 'cloud-agent-next',
    scope: 'cloud-agent-next:environment-build.read',
    sub: 'personal-user',
    client_id: 'kilo-web',
  };
  vi.mocked(findKiloUserPepper).mockResolvedValue({ pepper: null, blocked: false });
  const { context, stub } = setup();
  const env = {
    ...context.env,
    ENVIRONMENT: 'development',
    USER_BEARER_ACCEPT: 'legacy-and-uts',
    UTS_ENVIRONMENT_BUILD_READ_ACCEPT: 'true',
    UTS_FEED: fixture.feed,
    HYPERDRIVE: { connectionString: 'postgres://fixture' },
  } as TRPCContext['env'];
  const app = new Hono<HonoContext>();
  app.use('/trpc/*', authMiddleware);
  app.use(
    '/trpc/*',
    trpcServer({
      router: buildRouter,
      endpoint: '/trpc',
      createContext: (_, c) => ({
        env: c.env,
        request: c.req.raw,
        userId: c.get('userId'),
        authToken: c.get('authToken'),
        utsEnvironmentBuildReadUserId: c.get('utsEnvironmentBuildReadUserId'),
      }),
    })
  );
  const request = (token: string, procedure: string, input: object) => {
    const url = new URL(`http://localhost:8794/trpc/${procedure}`);
    url.searchParams.set('input', JSON.stringify(input));
    return app.request(url.toString(), { headers: { authorization: `Bearer ${token}` } }, env);
  };
  const bearer = await fixture.mint(claims);
  const own = await request(bearer, 'getEnvironmentBuildStatus', { environmentId });
  expect(own.status).toBe(200);
  expect(await own.json()).toEqual({ result: { data: status } });
  const logsResponse = await request(bearer, 'getEnvironmentBuildLogs', { environmentId, buildId });
  expect(logsResponse.status).toBe(200);
  expect(await logsResponse.json()).toEqual({ result: { data: logs } });

  const tenant = { environmentId, kilocodeOrganizationId: organizationId };
  expect((await request(bearer, 'getEnvironmentBuildStatus', tenant)).status).toBe(403);
  const otherActor = await fixture.mint({ ...claims, sub: 'other-user' });
  expect((await request(otherActor, 'getEnvironmentBuildStatus', { environmentId })).status).toBe(
    404
  );
  readReference.mockResolvedValueOnce(null);
  const missing = { environmentId: organizationId, buildId };
  expect((await request(bearer, 'getEnvironmentBuildLogs', missing)).status).toBe(404);
  expect(stub.status).toHaveBeenCalledTimes(1);
  expect(stub.logs).toHaveBeenCalledTimes(1);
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
});
