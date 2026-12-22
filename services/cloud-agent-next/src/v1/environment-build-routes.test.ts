import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Context } from 'hono';
import { ZodError } from 'zod';
import type * as ProfileModule from '@kilocode/cloud-agent-profile';
import type * as AdmissionModule from './admission.js';
import type * as IdempotencyModule from './idempotency.js';
import type { HonoContext } from '../hono-context.js';
import type { V1Auth } from './auth.js';
import { V1Failure } from './errors.js';
import type { V1Handler } from './http.js';

const requireEnvironmentAccess = vi.fn();
const resolveTarget = vi.fn();
const loadInput = vi.fn();
const assertBillableBalance = vi.fn();
const admitTarget = vi.fn();
const claimIdempotency = vi.fn();

const requestBuild = vi.fn();
const status = vi.fn();
const logs = vi.fn();
const cancel = vi.fn();
const getBuild = vi.fn();
const acceptedBuild = vi.fn();
const stub = () => ({ requestBuild, status, logs, cancel, build: getBuild, acceptedBuild });
const getByName = vi.fn(() => stub());

vi.mock('./environments.js', () => ({
  requireEnvironmentAccess: (...args: unknown[]) => requireEnvironmentAccess(...args),
}));
vi.mock('../environment-build/target.js', () => ({
  resolveEnvironmentBuildTarget: (...args: unknown[]) => resolveTarget(...args),
}));
vi.mock('@kilocode/cloud-agent-profile', async importOriginal => ({
  ...(await importOriginal<typeof ProfileModule>()),
  loadEnvironmentBuildInput: (...args: unknown[]) => loadInput(...args),
}));
vi.mock('./admission.js', async importOriginal => ({
  ...(await importOriginal<typeof AdmissionModule>()),
  assertBillableBalance: (...args: unknown[]) => assertBillableBalance(...args),
  admitEnvironmentBuildTarget: (...args: unknown[]) => admitTarget(...args),
}));
vi.mock('./idempotency.js', async importOriginal => ({
  ...(await importOriginal<typeof IdempotencyModule>()),
  claimIdempotency: (...args: unknown[]) => claimIdempotency(...args),
}));
vi.mock('../request-context.js', () => ({ requestContext: () => undefined }));
vi.mock('../db/pg.js', () => ({ getPgDb: () => ({}) }));

const { environmentBuildHandlers: rawEnvironmentBuildHandlers } =
  await import('./environment-builds.js');

const environmentId = '00000000-0000-4000-8000-000000000001';
const buildId = '00000000-0000-4000-8000-0000000000b1';
const auth = { principal: { userId: 'user-1', orgId: null }, token: 'internal' } as V1Auth;

type TestContext = Context<HonoContext> & { v1Auth: V1Auth };

function context(
  url: string,
  params: Record<string, string>,
  body?: unknown,
  headers: Record<string, string> = {}
): TestContext {
  const raw = new Request(url, {
    method: 'POST',
    headers: { ...headers, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return {
    env: { ENVIRONMENT_BUILD: { getByName } },
    v1Auth: auth,
    req: {
      url,
      raw,
      param: (name: string) => params[name],
      header: (name: string) => raw.headers.get(name) ?? undefined,
    },
  } as unknown as TestContext;
}

function directHandlers<H extends Readonly<Record<string, V1Handler>>>(
  handlers: H
): { [K in keyof H]: (c: TestContext) => Promise<Response> } {
  return Object.fromEntries(
    Object.entries(handlers).map(([id, handler]) => [id, (c: TestContext) => handler(c, c.v1Auth)])
  ) as { [K in keyof H]: (c: TestContext) => Promise<Response> };
}

const environmentBuildHandlers = directHandlers(rawEnvironmentBuildHandlers);

async function failure(promise: Promise<unknown>): Promise<V1Failure> {
  const error = await promise.catch((caught: unknown) => caught);
  if (!(error instanceof V1Failure)) throw new Error(`Expected a V1Failure, got ${String(error)}`);
  return error;
}

beforeEach(() => {
  vi.clearAllMocks();
  requireEnvironmentAccess.mockResolvedValue({
    environmentId,
    owner: { type: 'user', id: 'user-1' },
    configurationRevision: 2,
    repository: { platform: 'github', repoFullName: 'o/r' },
  });
  loadInput.mockResolvedValue({
    reference: {
      environmentId,
      owner: { type: 'user', id: 'user-1' },
      configurationRevision: 2,
      repository: { platform: 'github', repoFullName: 'o/r' },
    },
    repoFullName: 'o/r',
    commands: [],
    sandboxAllocation: null,
    egressMode: null,
  });
  resolveTarget.mockResolvedValue({
    ok: true,
    target: { provider: 'cloudflare-containers', instance: 'standard-3' },
  });
  assertBillableBalance.mockResolvedValue(undefined);
  admitTarget.mockResolvedValue({ policy: 'charged', skipComputeBalance: false });
  acceptedBuild.mockResolvedValue({ kind: 'none' });
});

describe('POST /v1/environments/:id/builds', () => {
  const request = environmentBuildHandlers['POST /v1/environments/:id/builds'];

  it('requires an Idempotency-Key before it reads the environment', async () => {
    const error = await failure(
      request(
        context(
          `https://x.test/v1/environments/${environmentId}/builds`,
          { id: environmentId },
          { expectedRevision: 2 }
        )
      )
    );
    expect(error.status).toBe(400);
    expect(error.code).toBe('idempotency_key_required');
    expect(requireEnvironmentAccess).not.toHaveBeenCalled();
  });

  it('refuses a free native builder before the coordinator records a build', async () => {
    claimIdempotency.mockResolvedValue({
      kind: 'fresh',
      resourceId: 'request-1',
      complete: vi.fn(),
      fail: vi.fn(),
    });
    admitTarget.mockRejectedValue(
      new V1Failure(403, 'byoc_or_paid_compute_required', 'requires BYOC or paid compute')
    );
    const error = await failure(
      request(
        context(
          `https://x.test/v1/environments/${environmentId}/builds`,
          { id: environmentId },
          { expectedRevision: 2 },
          { 'idempotency-key': 'k1' }
        )
      )
    );
    expect(error.status).toBe(403);
    expect(admitTarget).toHaveBeenCalled();
    expect(assertBillableBalance).not.toHaveBeenCalled();
    expect(requestBuild).not.toHaveBeenCalled();
  });

  it('enforces the balance minimum after target admission and before the coordinator records a build', async () => {
    claimIdempotency.mockResolvedValue({
      kind: 'fresh',
      resourceId: 'request-1',
      complete: vi.fn(),
      fail: vi.fn(),
    });
    assertBillableBalance.mockRejectedValue(new V1Failure(402, 'insufficient_credits', 'no'));
    const error = await failure(
      request(
        context(
          `https://x.test/v1/environments/${environmentId}/builds`,
          { id: environmentId },
          { expectedRevision: 2 },
          { 'idempotency-key': 'k1' }
        )
      )
    );
    expect(error.status).toBe(402);
    expect(admitTarget).toHaveBeenCalled();
    expect(assertBillableBalance).toHaveBeenCalled();
    expect(requestBuild).not.toHaveBeenCalled();
  });

  it.each([
    { policy: 'exempt', admitted: true },
    { policy: 'shadow', admitted: true },
  ])('skips the compute balance for a %j managed target', async ({ policy, admitted }) => {
    claimIdempotency.mockResolvedValue({
      kind: 'fresh',
      resourceId: 'request-1',
      complete: vi.fn().mockResolvedValue(undefined),
      fail: vi.fn(),
    });
    admitTarget.mockResolvedValue({ policy, skipComputeBalance: admitted });
    requestBuild.mockResolvedValue({ status: 'accepted', buildId, created: true });
    const response = await request(
      context(
        `https://x.test/v1/environments/${environmentId}/builds`,
        { id: environmentId },
        { expectedRevision: 2 },
        { 'idempotency-key': 'k1' }
      )
    );
    expect(response.status).toBe(202);
    expect(assertBillableBalance).not.toHaveBeenCalled();
    expect(requestBuild).toHaveBeenCalled();
  });

  it('admits the resolved target and records the build with the admitted provider', async () => {
    const complete = vi.fn().mockResolvedValue(undefined);
    claimIdempotency.mockResolvedValue({
      kind: 'fresh',
      resourceId: 'request-1',
      complete,
      fail: vi.fn(),
    });
    requestBuild.mockResolvedValue({ status: 'accepted', buildId, created: true });
    const response = await request(
      context(
        `https://x.test/v1/environments/${environmentId}/builds`,
        { id: environmentId },
        { expectedRevision: 2 },
        { 'idempotency-key': 'k1' }
      )
    );
    expect(response.status).toBe(202);
    expect(response.headers.get('location')).toBe(
      `/v1/environments/${environmentId}/builds/${buildId}`
    );
    expect(admitTarget).toHaveBeenCalledWith(expect.anything(), auth.principal, {
      provider: 'cloudflare-containers',
      instance: 'standard-3',
    });
    expect(requestBuild).toHaveBeenCalledWith(
      expect.objectContaining({
        environmentId,
        expectedRevision: 2,
        requestId: 'request-1',
        trigger: 'manual',
        actorUserId: 'user-1',
        expectedTarget: { provider: 'cloudflare-containers', instance: 'standard-3' },
        admission: 'sandbox_v1',
      })
    );
    expect(complete).toHaveBeenCalledWith(
      expect.objectContaining({ status: 202, resourceId: buildId })
    );
  });

  it('uses the canonical environment id for a mixed-case path', async () => {
    const upper = environmentId.toUpperCase();
    const complete = vi.fn().mockResolvedValue(undefined);
    claimIdempotency.mockResolvedValue({
      kind: 'fresh',
      resourceId: 'request-1',
      complete,
      fail: vi.fn(),
    });
    requestBuild.mockResolvedValue({ status: 'accepted', buildId, created: true });
    const response = await request(
      context(
        `https://x.test/v1/environments/${upper}/builds`,
        { id: upper },
        { expectedRevision: 2 },
        { 'idempotency-key': 'k1' }
      )
    );
    expect(response.status).toBe(202);
    expect(response.headers.get('location')).toBe(
      `/v1/environments/${environmentId}/builds/${buildId}`
    );
    expect(getByName).toHaveBeenCalledWith(environmentId);
    expect(claimIdempotency).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ parentId: environmentId })
    );
    expect(requestBuild).toHaveBeenCalledWith(expect.objectContaining({ environmentId }));
  });

  it('replays a stored answer without resolving compute again', async () => {
    getBuild.mockResolvedValue(buildSummary);
    claimIdempotency.mockResolvedValue({
      kind: 'replay',
      status: 202,
      body: { status: 'accepted', buildId, created: false },
      resourceId: buildId,
    });
    const response = await request(
      context(
        `https://x.test/v1/environments/${environmentId}/builds`,
        { id: environmentId },
        { expectedRevision: 2 },
        { 'idempotency-key': 'k1' }
      )
    );
    expect(response.status).toBe(202);
    expect(response.headers.get('idempotent-replayed')).toBe('true');
    expect(response.headers.get('location')).toBe(
      `/v1/environments/${environmentId}/builds/${buildId}`
    );
    expect(assertBillableBalance).not.toHaveBeenCalled();
    expect(requestBuild).not.toHaveBeenCalled();
  });

  it('replays the accepted Location and starts only one build', async () => {
    const complete = vi.fn().mockResolvedValue(undefined);
    claimIdempotency
      .mockResolvedValueOnce({
        kind: 'fresh',
        resourceId: 'request-1',
        complete,
        fail: vi.fn(),
      })
      .mockResolvedValueOnce({
        kind: 'replay',
        status: 202,
        body: { status: 'accepted', buildId, created: false },
        resourceId: buildId,
      });
    requestBuild.mockResolvedValue({ status: 'accepted', buildId, created: true });
    getBuild.mockResolvedValue(buildSummary);
    const send = () =>
      request(
        context(
          `https://x.test/v1/environments/${environmentId}/builds`,
          { id: environmentId },
          { expectedRevision: 2 },
          { 'idempotency-key': 'k1' }
        )
      );

    const first = await send();
    const second = await send();
    const location = `/v1/environments/${environmentId}/builds/${buildId}`;
    expect(first.status).toBe(202);
    expect(second.status).toBe(202);
    expect(first.headers.get('location')).toBe(location);
    expect(second.headers.get('location')).toBe(location);
    expect(first.headers.get('idempotent-replayed')).toBeNull();
    expect(second.headers.get('idempotent-replayed')).toBe('true');
    expect(requestBuild).toHaveBeenCalledTimes(1);

    getBuild.mockResolvedValue(buildSummary);
    const followed = await environmentBuildHandlers['GET /v1/environments/:id/builds/:buildId'](
      context(`https://x.test${location}`, { id: environmentId, buildId })
    );
    expect(followed.status).toBe(200);
    expect(await followed.json()).toEqual(buildSummary);
  });

  it('refuses a configuration whose target cannot build', async () => {
    claimIdempotency.mockResolvedValue({
      kind: 'fresh',
      resourceId: 'request-1',
      complete: vi.fn(),
      fail: vi.fn(),
    });
    resolveTarget.mockResolvedValue({
      ok: false,
      provider: 'vercel',
      reason: 'Vercel BYOC is not enabled for this owner',
    });
    const error = await failure(
      request(
        context(
          `https://x.test/v1/environments/${environmentId}/builds`,
          { id: environmentId },
          { expectedRevision: 2 },
          { 'idempotency-key': 'k1' }
        )
      )
    );
    expect(error.status).toBe(409);
    expect(error.code).toBe('build_unsupported');
    expect(requestBuild).not.toHaveBeenCalled();
  });
});

describe('build reads', () => {
  it('reads the current build with member access and the saved revision', async () => {
    status.mockResolvedValue({
      environmentId,
      supported: true,
      unsupportedReason: null,
      configurationRevision: 2,
      activeBuild: null,
      latestBuild: null,
      published: null,
      automaticBackoff: null,
      sessionPreparationBudgetMs: 15_000,
    });
    const response = await environmentBuildHandlers['GET /v1/environments/:id/builds/current'](
      context(`https://x.test/v1/environments/${environmentId}/builds/current`, {
        id: environmentId,
      })
    );
    expect(response.status).toBe(200);
    expect(requireEnvironmentAccess).toHaveBeenCalledWith(
      expect.anything(),
      auth,
      environmentId,
      'read'
    );
    expect(status).toHaveBeenCalledWith({
      environmentId,
      owner: { type: 'user', id: 'user-1' },
      configurationRevision: 2,
    });
  });

  it('passes the log cursor and limit and answers a missing build with 404', async () => {
    logs.mockResolvedValue(null);
    const error = await failure(
      environmentBuildHandlers['GET /v1/environments/:id/builds/:buildId/logs'](
        context(
          `https://x.test/v1/environments/${environmentId}/builds/${buildId}/logs?cursor=4&limit=10`,
          { id: environmentId, buildId }
        )
      )
    );
    expect(error.status).toBe(404);
    expect(logs).toHaveBeenCalledWith({
      environmentId,
      buildId,
      cursor: 4,
      limit: 10,
    });
  });

  it('cancels a build with management access', async () => {
    cancel.mockResolvedValue({ status: 'canceling' });
    const response = await environmentBuildHandlers[
      'POST /v1/environments/:id/builds/:buildId/cancel'
    ](
      context(`https://x.test/v1/environments/${environmentId}/builds/${buildId}/cancel`, {
        id: environmentId,
        buildId,
      })
    );
    expect(await response.json()).toEqual({ status: 'canceling' });
    expect(requireEnvironmentAccess).toHaveBeenCalledWith(
      expect.anything(),
      auth,
      environmentId,
      'manage'
    );
  });
});

const buildSummary = {
  buildId,
  revision: 2,
  trigger: 'manual' as const,
  state: 'succeeded' as const,
  outcome: 'succeeded' as const,
  step: null,
  failureReason: null,
  failureDetail: null,
  sourceCommit: 'a'.repeat(40),
  sourceBranch: 'main',
  setupDurationMs: 1_200,
  createdAt: 1,
  finishedAt: 2,
  cleanup: 'confirmed' as const,
  logTruncated: false,
};

describe('GET /v1/environments/:id/builds/:buildId', () => {
  const read = environmentBuildHandlers['GET /v1/environments/:id/builds/:buildId'];

  it('reads one immutable build with member access', async () => {
    getBuild.mockResolvedValue(buildSummary);
    const response = await read(
      context(`https://x.test/v1/environments/${environmentId}/builds/${buildId}`, {
        id: environmentId,
        buildId,
      })
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(buildSummary);
    expect(requireEnvironmentAccess).toHaveBeenCalledWith(
      expect.anything(),
      auth,
      environmentId,
      'read'
    );
    expect(getBuild).toHaveBeenCalledWith({ environmentId, buildId });
  });

  it('answers an unknown build id with 404', async () => {
    getBuild.mockResolvedValue(null);
    const error = await failure(
      read(
        context(`https://x.test/v1/environments/${environmentId}/builds/${buildId}`, {
          id: environmentId,
          buildId,
        })
      )
    );
    expect(error.status).toBe(404);
  });

  it('refuses an id that is not a build id without reading the build', async () => {
    const error = await failure(
      read(
        context(`https://x.test/v1/environments/${environmentId}/builds/not-a-build`, {
          id: environmentId,
          buildId: 'not-a-build',
        })
      )
    );
    expect(error.status).toBe(404);
    expect(requireEnvironmentAccess).not.toHaveBeenCalled();
    expect(getBuild).not.toHaveBeenCalled();
  });

  it('answers a build of another environment with 404', async () => {
    const otherBuildId = '00000000-0000-4000-8000-0000000000c9';
    getBuild.mockResolvedValue(null);
    const error = await failure(
      read(
        context(`https://x.test/v1/environments/${environmentId}/builds/${otherBuildId}`, {
          id: environmentId,
          buildId: otherBuildId,
        })
      )
    );
    expect(error.status).toBe(404);
    // The read is scoped to the environment in the URL; the other environment's build is absent.
    expect(getBuild).toHaveBeenCalledWith({ environmentId, buildId: otherBuildId });
  });

  it('answers another tenant with 404 before the build read', async () => {
    requireEnvironmentAccess.mockRejectedValue(
      new V1Failure(404, 'not_found', 'No such environment')
    );
    const error = await failure(
      read(
        context(`https://x.test/v1/environments/${environmentId}/builds/${buildId}`, {
          id: environmentId,
          buildId,
        })
      )
    );
    expect(error.status).toBe(404);
    expect(getBuild).not.toHaveBeenCalled();
  });

  it('serves the Location an accepted build request returns', async () => {
    const complete = vi.fn().mockResolvedValue(undefined);
    claimIdempotency.mockResolvedValue({
      kind: 'fresh',
      resourceId: 'request-1',
      complete,
      fail: vi.fn(),
    });
    requestBuild.mockResolvedValue({ status: 'accepted', buildId, created: true });
    const accepted = await environmentBuildHandlers['POST /v1/environments/:id/builds'](
      context(
        `https://x.test/v1/environments/${environmentId}/builds`,
        { id: environmentId },
        { expectedRevision: 2 },
        { 'idempotency-key': 'k1' }
      )
    );
    expect(accepted.status).toBe(202);
    const location = accepted.headers.get('location') ?? '';
    expect(location).toBe(`/v1/environments/${environmentId}/builds/${buildId}`);

    getBuild.mockResolvedValue(buildSummary);
    const followed = await read(
      context(`https://x.test${location}`, { id: environmentId, buildId })
    );
    expect(followed.status).toBe(200);
    expect(await followed.json()).toEqual(buildSummary);
  });
});

describe('build admission recovery and refusals', () => {
  const request = environmentBuildHandlers['POST /v1/environments/:id/builds'];

  it('recovers an accepted build before fresh balance and target admission', async () => {
    const complete = vi.fn().mockResolvedValue(undefined);
    claimIdempotency.mockResolvedValue({
      kind: 'fresh',
      resourceId: 'request-1',
      complete,
      fail: vi.fn(),
    });
    acceptedBuild.mockResolvedValue({ kind: 'accepted', buildId });
    getBuild.mockResolvedValue(buildSummary);
    const response = await request(
      context(
        `https://x.test/v1/environments/${environmentId}/builds`,
        { id: environmentId },
        { expectedRevision: 2 },
        { 'idempotency-key': 'k1' }
      )
    );
    expect(response.status).toBe(202);
    expect(response.headers.get('location')).toBe(
      `/v1/environments/${environmentId}/builds/${buildId}`
    );
    expect(assertBillableBalance).not.toHaveBeenCalled();
    expect(admitTarget).not.toHaveBeenCalled();
    expect(requestBuild).not.toHaveBeenCalled();
    expect(complete).toHaveBeenCalledWith(
      expect.objectContaining({ status: 202, resourceId: buildId })
    );
  });

  it('rejects a recovered accepted build with a non-UUID id and fails the claim', async () => {
    const complete = vi.fn().mockResolvedValue(undefined);
    const fail = vi.fn().mockResolvedValue(undefined);
    claimIdempotency.mockResolvedValue({
      kind: 'fresh',
      resourceId: 'request-1',
      complete,
      fail,
    });
    acceptedBuild.mockResolvedValue({ kind: 'accepted', buildId: 'not-a-build' });
    const error = await request(
      context(
        `https://x.test/v1/environments/${environmentId}/builds`,
        { id: environmentId },
        { expectedRevision: 2 },
        { 'idempotency-key': 'k1' }
      )
    ).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ZodError);
    expect(fail).toHaveBeenCalledTimes(1);
    expect(complete).not.toHaveBeenCalled();
    expect(getBuild).not.toHaveBeenCalled();
    expect(assertBillableBalance).not.toHaveBeenCalled();
    expect(admitTarget).not.toHaveBeenCalled();
    expect(requestBuild).not.toHaveBeenCalled();
  });

  it('answers a recovered build pruned during the claim with 404', async () => {
    claimIdempotency.mockResolvedValue({
      kind: 'fresh',
      resourceId: 'request-1',
      complete: vi.fn().mockResolvedValue(undefined),
      fail: vi.fn(),
    });
    acceptedBuild.mockResolvedValue({ kind: 'accepted', buildId });
    getBuild.mockResolvedValue(null);
    const error = await failure(
      request(
        context(
          `https://x.test/v1/environments/${environmentId}/builds`,
          { id: environmentId },
          { expectedRevision: 2 },
          { 'idempotency-key': 'k1' }
        )
      )
    );
    expect(error.status).toBe(404);
    expect(requestBuild).not.toHaveBeenCalled();
  });

  it('answers a lost-settlement retry whose build was pruned with 404', async () => {
    claimIdempotency.mockResolvedValue({
      kind: 'fresh',
      resourceId: 'request-1',
      complete: vi.fn(),
      fail: vi.fn(),
    });
    acceptedBuild.mockResolvedValue({ kind: 'pruned' });
    const error = await failure(
      request(
        context(
          `https://x.test/v1/environments/${environmentId}/builds`,
          { id: environmentId },
          { expectedRevision: 2 },
          { 'idempotency-key': 'k1' }
        )
      )
    );
    expect(error.status).toBe(404);
    expect(assertBillableBalance).not.toHaveBeenCalled();
    expect(requestBuild).not.toHaveBeenCalled();
  });

  it('answers a replay whose build was pruned with 404', async () => {
    claimIdempotency.mockResolvedValue({
      kind: 'replay',
      status: 202,
      body: { status: 'accepted', buildId, created: true },
      resourceId: buildId,
    });
    getBuild.mockResolvedValue(null);
    const error = await failure(
      request(
        context(
          `https://x.test/v1/environments/${environmentId}/builds`,
          { id: environmentId },
          { expectedRevision: 2 },
          { 'idempotency-key': 'k1' }
        )
      )
    );
    expect(error.status).toBe(404);
  });

  it('answers a same-revision conflict with the documented envelope code', async () => {
    claimIdempotency.mockResolvedValue({
      kind: 'fresh',
      resourceId: 'request-1',
      complete: vi.fn(),
      fail: vi.fn(),
    });
    requestBuild.mockResolvedValue({ status: 'conflict', reason: 'build_in_progress', buildId });
    const error = await failure(
      request(
        context(
          `https://x.test/v1/environments/${environmentId}/builds`,
          { id: environmentId },
          { expectedRevision: 2 },
          { 'idempotency-key': 'k1' }
        )
      )
    );
    expect(error.status).toBe(409);
    expect(error.code).toBe('build_in_progress');
  });
});

describe('build subroute id validation', () => {
  it('refuses a non-UUID build id on logs without an access read', async () => {
    const error = await failure(
      environmentBuildHandlers['GET /v1/environments/:id/builds/:buildId/logs'](
        context(`https://x.test/v1/environments/${environmentId}/builds/not-a-build/logs`, {
          id: environmentId,
          buildId: 'not-a-build',
        })
      )
    );
    expect(error.status).toBe(404);
    expect(requireEnvironmentAccess).not.toHaveBeenCalled();
  });

  it('refuses a non-UUID environment id on cancel without an access read', async () => {
    const error = await failure(
      environmentBuildHandlers['POST /v1/environments/:id/builds/:buildId/cancel'](
        context(`https://x.test/v1/environments/not-a-uuid/builds/${buildId}/cancel`, {
          id: 'not-a-uuid',
          buildId,
        })
      )
    );
    expect(error.status).toBe(404);
    expect(requireEnvironmentAccess).not.toHaveBeenCalled();
  });
});
