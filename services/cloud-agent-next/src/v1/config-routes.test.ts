import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Context } from 'hono';
import type * as ProfileModule from '@kilocode/cloud-agent-profile';
import type * as ConfigSupportModule from './config-support.js';
import type * as IdempotencyModule from './idempotency.js';
import type { HonoContext } from '../hono-context.js';
import type { V1Auth } from './auth.js';
import { V1Failure } from './errors.js';
import { rememberAuth } from './http.js';

const db = {
  select: vi.fn(),
  transaction: vi.fn(),
};

const profile = {
  getEnvironment: vi.fn(),
  listEnvironmentsForOwner: vi.fn(),
  createEnvironment: vi.fn(),
  updateEnvironment: vi.fn(),
  deleteEnvironment: vi.fn(),
  readEnvironmentReference: vi.fn(),
  networkSecretWrites: vi.fn(),
  listProfiles: vi.fn(),
  getProfile: vi.fn(),
  createProfileWithContent: vi.fn(),
  updateProfile: vi.fn(),
  deleteProfile: vi.fn(),
  verifyProfileOwnership: vi.fn(),
};

const access = vi.fn();
const capabilities = vi.fn();
const claimIdempotency = vi.fn();
const admitOperation = vi.fn();
const getPgDb = vi.fn(() => db);
const publicKey = vi.fn(async () => 'public-key-base64');
const environmentDeleted = vi.fn();

vi.mock('@kilocode/cloud-agent-profile', async importOriginal => ({
  ...(await importOriginal<typeof ProfileModule>()),
  ...profile,
}));
vi.mock('../db/pg.js', () => ({
  getPgDb: (...args: unknown[]) => (getPgDb as (...values: unknown[]) => unknown)(...args),
}));
vi.mock('../environment-build/access.js', () => ({ environmentActorAccess: access }));
vi.mock('../sandbox-selection.js', () => ({ getSandboxSelectionCapabilities: capabilities }));
vi.mock('@kilocode/db/operation-ledger', () => ({
  admitOperation: (...args: unknown[]) => admitOperation(...args),
  formatSandboxV1OperationKey: () => 'operation-key',
  MAX_CANONICAL_RESULT_BYTES: 1_000_000,
  settleOperation: vi.fn(async () => ({ settled: true })),
}));
vi.mock('./config-support.js', async importOriginal => ({
  ...(await importOriginal<typeof ConfigSupportModule>()),
  agentPublicKeyForWrite: publicKey,
}));
vi.mock('./idempotency.js', async importOriginal => ({
  ...(await importOriginal<typeof IdempotencyModule>()),
  claimIdempotency: (...args: unknown[]) => claimIdempotency(...args),
}));

const { assertAwsNetworkSecretEnrollment, environmentHandlers, requireEnvironmentAccess } =
  await import('./environments.js');
const { profileHandlers } = await import('./profiles.js');

const personal = { principal: { userId: 'user-1', orgId: null } } as unknown as V1Auth;
const organization = {
  principal: { userId: 'user-1', orgId: '00000000-0000-4000-8000-00000000000a' },
} as unknown as V1Auth;

function context(
  url: string,
  params: Record<string, string>,
  auth: V1Auth = personal,
  body?: unknown,
  env: Record<string, unknown> = {},
  headers: Record<string, string> = {}
): Context<HonoContext> {
  const raw = new Request(url, {
    method: 'POST',
    headers: {
      ...headers,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  rememberAuth(raw, auth);
  return {
    env: {
      ENVIRONMENT_BUILD: {
        getByName: () => ({ environmentDeleted, hasRecentSecretRead: async () => false }),
      },
      ...env,
    },
    req: { url, raw, param: (name: string) => params[name], header: () => undefined },
  } as unknown as Context<HonoContext>;
}

async function failure(promise: Promise<unknown>): Promise<V1Failure> {
  const error = await promise.catch((caught: unknown) => caught);
  if (!(error instanceof V1Failure)) throw new Error(`Expected a V1Failure, got ${String(error)}`);
  return error;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const environmentResponse = {
  id: '00000000-0000-4000-8000-000000000001',
  name: 'prod',
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  plainVars: [{ key: 'A', value: 'one', createdAt: 't', updatedAt: 't' }],
  commands: [],
  startCommands: [],
  secretKeys: ['B'],
  networkSecrets: [],
  configurationRevision: 2,
  sandboxAllocation: null,
  egressMode: null,
  egressAllowlist: null,
  egressRequiredHosts: [],
  isDraft: false,
  platform: 'github' as const,
  repoFullName: 'o/r',
  gitlabCloneUrl: null,
  bitbucketWorkspaceUuid: null,
  bitbucketRepositoryUuid: null,
};

const environmentSummary = {
  id: environmentResponse.id,
  name: 'prod',
  createdAt: environmentResponse.createdAt,
  updatedAt: environmentResponse.updatedAt,
  plainVarCount: 1,
  secretCount: 1,
  commandCount: 0,
  configurationRevision: 2,
  sandboxAllocation: null,
  platform: 'github' as const,
  repoFullName: 'o/r',
  gitlabCloneUrl: null,
  bitbucketWorkspaceUuid: null,
  bitbucketRepositoryUuid: null,
};

const createBody = {
  name: 'prod',
  repository: { platform: 'github', fullName: 'o/r' },
  secrets: { B: 'secret-value' },
};

const profileResponse = {
  id: '00000000-0000-4000-8000-0000000000a1',
  name: 'default',
  description: null,
  isDefault: true,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  lastUsedAt: null,
  vars: [
    {
      key: 'TOKEN',
      value: '***',
      isSecret: true,
      createdAt: 't',
      updatedAt: 't',
    },
  ],
  commands: [],
  mcpServers: [],
  skills: [],
  agents: [],
  kiloCommands: [],
  instructions: [],
};

function integrationSelect() {
  return { from: () => ({ where: () => ({ limit: async () => [] }) }) };
}

beforeEach(() => {
  vi.clearAllMocks();
  db.select.mockImplementation(integrationSelect);
  db.transaction.mockImplementation(async (write: (tx: unknown) => Promise<unknown>) => write({}));
  access.mockResolvedValue('manage');
  profile.getEnvironment.mockResolvedValue(undefined);
  profile.getProfile.mockResolvedValue(undefined);
  claimIdempotency.mockResolvedValue({
    kind: 'fresh',
    resourceId: '00000000-0000-4000-8000-0000000000e1',
    newlyAdmitted: true,
    complete: vi.fn().mockResolvedValue(undefined),
    fail: vi.fn().mockResolvedValue(undefined),
  });
  profile.networkSecretWrites.mockReturnValue({
    put: vi.fn(),
    retire: vi.fn(),
    settle: async (_db: unknown, write: () => Promise<unknown>) => write(),
  });
  profile.readEnvironmentReference.mockResolvedValue({
    environmentId: environmentResponse.id,
    owner: { type: 'user', id: 'user-1' },
    configurationRevision: 2,
    repository: { platform: 'github', repoFullName: 'o/r' },
  });
});

describe('POST /v1/environments', () => {
  const create = environmentHandlers['POST /v1/environments'];

  it('refuses a body that names neither repository form', async () => {
    const error = await failure(
      create(context('https://x.test/v1/environments', {}, personal, { name: 'prod' }))
    );
    expect(error.status).toBe(400);
    expect(error.code).toBe('invalid_repository');
    expect(profile.createEnvironment).not.toHaveBeenCalled();
  });

  it('creates the environment and answers 201 with its location', async () => {
    profile.createEnvironment.mockResolvedValue({ id: environmentResponse.id });
    const response = await create(
      context(
        'https://x.test/v1/environments',
        {},
        personal,
        createBody,
        {},
        {
          'idempotency-key': 'k1',
        }
      )
    );
    expect(response.status).toBe(201);
    expect(response.headers.get('location')).toBe(`/v1/environments/${environmentResponse.id}`);
    expect(publicKey).toHaveBeenCalledTimes(1);
    expect(profile.getEnvironment).not.toHaveBeenCalled();
    expect(profile.readEnvironmentReference).not.toHaveBeenCalled();
    const [, key, input] = profile.createEnvironment.mock.calls[0] ?? [];
    expect(key).toBe('public-key-base64');
    expect(input).toMatchObject({
      owner: { type: 'user', id: 'user-1' },
      createdByUserId: 'user-1',
      platform: 'github',
      repoFullName: 'o/r',
      secrets: { B: 'secret-value' },
    });
  });

  it('answers a duplicate repository with 409, not an internal error', async () => {
    const duplicate = Object.assign(new Error('duplicate key'), { code: '23505' });
    profile.createEnvironment.mockRejectedValue(duplicate);
    const error = await failure(
      create(
        context(
          'https://x.test/v1/environments',
          {},
          personal,
          createBody,
          {},
          {
            'idempotency-key': 'k1',
          }
        )
      )
    );
    expect(error.status).toBe(409);
    expect(error.code).toBe('environment_exists');
  });
});

describe('environment reads and writes', () => {
  it('refuses a foreign environment with 404 without reading a reference', async () => {
    profile.getEnvironment.mockRejectedValue(
      Object.assign(new Error('Environment not found'), {
        name: 'TRPCError',
        code: 'NOT_FOUND',
      })
    );
    const error = await failure(
      environmentHandlers['GET /v1/environments/:id'](
        context(`https://x.test/v1/environments/${environmentResponse.id}`, {
          id: environmentResponse.id,
        })
      )
    );
    expect(error.status).toBe(404);
    expect(access).not.toHaveBeenCalled();
    expect(profile.readEnvironmentReference).not.toHaveBeenCalled();
  });

  it('returns secret key names without secret values', async () => {
    profile.getEnvironment.mockResolvedValue(environmentResponse);
    const response = await environmentHandlers['GET /v1/environments/:id'](
      context(`https://x.test/v1/environments/${environmentResponse.id}`, {
        id: environmentResponse.id,
      })
    );
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.secretKeys).toEqual(['B']);
    expect(JSON.stringify(body)).not.toContain('secret-value');
    expect(profile.readEnvironmentReference).not.toHaveBeenCalled();
  });

  it('lists the owner environments as summaries', async () => {
    profile.listEnvironmentsForOwner.mockResolvedValue([environmentSummary]);
    const response = await environmentHandlers['GET /v1/environments'](
      context('https://x.test/v1/environments', {})
    );
    expect(await response.json()).toEqual({ items: [environmentSummary] });
    expect(profile.listEnvironmentsForOwner).toHaveBeenCalledWith(db, {
      type: 'user',
      id: 'user-1',
    });
  });

  it('refuses a changed allocation the owner is not offered', async () => {
    profile.getEnvironment.mockResolvedValue({ ...environmentResponse, sandboxAllocation: null });
    capabilities.mockResolvedValue({ enabled: true, options: [] });
    const error = await failure(
      environmentHandlers['PATCH /v1/environments/:id'](
        context(
          `https://x.test/v1/environments/${environmentResponse.id}`,
          { id: environmentResponse.id },
          personal,
          { sandboxAllocation: 'aws-ec2-8g' }
        )
      )
    );
    expect(error.status).toBe(400);
    expect(error.code).toBe('allocation_not_offered');
    expect(profile.updateEnvironment).not.toHaveBeenCalled();
  });

  it('deletes through the transactional use case and notifies the build coordinator', async () => {
    profile.deleteEnvironment.mockResolvedValue(undefined);
    environmentDeleted.mockResolvedValue(undefined);
    const response = await environmentHandlers['DELETE /v1/environments/:id'](
      context(`https://x.test/v1/environments/${environmentResponse.id}`, {
        id: environmentResponse.id,
      })
    );
    expect(await response.json()).toEqual({ success: true });
    expect(profile.deleteEnvironment).toHaveBeenCalledWith(
      db,
      environmentResponse.id,
      { type: 'user', id: 'user-1' },
      expect.anything()
    );
    expect(environmentDeleted).toHaveBeenCalledWith({ environmentId: environmentResponse.id });
  });

  it('notifies the canonical coordinator when the path id uses another case', async () => {
    const mixedCaseId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const pathId = mixedCaseId.toUpperCase();
    profile.deleteEnvironment.mockResolvedValue(undefined);
    profile.readEnvironmentReference.mockResolvedValueOnce({
      environmentId: mixedCaseId,
      owner: { type: 'user', id: 'user-1' },
      configurationRevision: 2,
      repository: { platform: 'github', repoFullName: 'o/r' },
    });
    environmentDeleted.mockResolvedValue(undefined);
    const names: string[] = [];
    const response = await environmentHandlers['DELETE /v1/environments/:id'](
      context(`https://x.test/v1/environments/${pathId}`, { id: pathId }, personal, undefined, {
        ENVIRONMENT_BUILD: {
          getByName: (name: string) => {
            names.push(name);
            return { environmentDeleted, hasRecentSecretRead: async () => false };
          },
        },
      })
    );

    expect(await response.json()).toEqual({ success: true });
    // The stored row resolves the path id, and only the canonical id opens the real object.
    expect(profile.deleteEnvironment).toHaveBeenCalledWith(
      db,
      pathId,
      { type: 'user', id: 'user-1' },
      expect.anything()
    );
    expect(names).toEqual([mixedCaseId]);
    expect(environmentDeleted).toHaveBeenCalledWith({ environmentId: mixedCaseId });
  });

  it('keeps the deletion successful when the build notice fails', async () => {
    profile.deleteEnvironment.mockResolvedValue(undefined);
    environmentDeleted.mockRejectedValue(new Error('Durable Object unavailable'));
    const response = await environmentHandlers['DELETE /v1/environments/:id'](
      context(`https://x.test/v1/environments/${environmentResponse.id}`, {
        id: environmentResponse.id,
      })
    );
    expect(response.status).toBe(200);
  });
});

describe('Postgres query optimizations', () => {
  const envId = environmentResponse.id;

  it('queries platform_integrations once for a multi-repository GitLab create', async () => {
    profile.createEnvironment.mockResolvedValue({ id: envId });
    const response = await environmentHandlers['POST /v1/environments'](
      context(
        'https://x.test/v1/environments',
        {},
        personal,
        {
          name: 'multi',
          repositories: [
            { platform: 'gitlab', projectPath: 'group/one' },
            { platform: 'gitlab', projectPath: 'group/two' },
            { platform: 'gitlab', projectPath: 'group/three' },
          ],
        },
        {},
        { 'idempotency-key': 'k1' }
      )
    );
    expect(response.status).toBe(201);
    expect(db.select).toHaveBeenCalledTimes(1);
  });

  it('does not query platform_integrations when no GitLab repository is selected', async () => {
    profile.createEnvironment.mockResolvedValue({ id: envId });
    const response = await environmentHandlers['POST /v1/environments'](
      context(
        'https://x.test/v1/environments',
        {},
        personal,
        {
          name: 'multi',
          repositories: [
            { platform: 'github', fullName: 'o/one' },
            { platform: 'github', fullName: 'o/two' },
          ],
        },
        {},
        { 'idempotency-key': 'k1' }
      )
    );
    expect(response.status).toBe(201);
    expect(db.select).not.toHaveBeenCalled();
  });

  it('rejects an invalid GitLab project path after one instance lookup', async () => {
    const error = await failure(
      environmentHandlers['POST /v1/environments'](
        context(
          'https://x.test/v1/environments',
          {},
          personal,
          {
            name: 'multi',
            repositories: [
              { platform: 'gitlab', projectPath: 'group/../bad' },
              { platform: 'gitlab', projectPath: 'group/two' },
            ],
          },
          {},
          { 'idempotency-key': 'k1' }
        )
      )
    );
    expect(error.status).toBe(400);
    expect(error.code).toBe('invalid_repository');
    expect(db.select).toHaveBeenCalledTimes(1);
    expect(profile.createEnvironment).not.toHaveBeenCalled();
  });

  it('keeps environment reference and organization access concurrent', async () => {
    const reference = deferred<unknown>();
    const actorAccess = deferred<string>();
    profile.readEnvironmentReference.mockReturnValue(reference.promise);
    access.mockReturnValue(actorAccess.promise);
    const pending = requireEnvironmentAccess({} as never, organization, envId, 'read');
    await Promise.resolve();
    expect(profile.readEnvironmentReference).toHaveBeenCalledTimes(1);
    expect(access).toHaveBeenCalledTimes(1);
    expect(getPgDb).toHaveBeenCalledTimes(2);
    const resolvedReference = {
      environmentId: envId,
      owner: { type: 'organization', id: organization.principal.orgId },
      configurationRevision: 2,
      repository: { platform: 'github', repoFullName: 'o/r' },
    };
    reference.resolve(resolvedReference);
    actorAccess.resolve('read');
    await expect(pending).resolves.toEqual(resolvedReference);
  });

  it('skips organization access for a personal owner', async () => {
    await requireEnvironmentAccess({} as never, personal, envId, 'manage');
    expect(access).not.toHaveBeenCalled();
    expect(getPgDb).toHaveBeenCalledTimes(1);
  });

  it('keeps 404 precedence for a missing or foreign environment', async () => {
    profile.readEnvironmentReference.mockResolvedValue(null);
    access.mockResolvedValue('read');
    const missing = await failure(
      requireEnvironmentAccess({} as never, organization, envId, 'manage')
    );
    expect(missing.status).toBe(404);

    profile.readEnvironmentReference.mockResolvedValue({
      environmentId: envId,
      owner: { type: 'organization', id: '00000000-0000-4000-8000-00000000000b' },
      configurationRevision: 2,
      repository: { platform: 'github', repoFullName: 'o/r' },
    });
    access.mockResolvedValue('manage');
    const foreign = await failure(
      requireEnvironmentAccess({} as never, organization, envId, 'manage')
    );
    expect(foreign.status).toBe(404);
  });

  it('returns 403 for an organization member without the management role', async () => {
    profile.readEnvironmentReference.mockResolvedValue({
      environmentId: envId,
      owner: { type: 'organization', id: organization.principal.orgId },
      configurationRevision: 2,
      repository: { platform: 'github', repoFullName: 'o/r' },
    });
    access.mockResolvedValue('read');
    const error = await failure(
      requireEnvironmentAccess({} as never, organization, envId, 'manage')
    );
    expect(error.status).toBe(403);
  });

  it('loads GET environment and access concurrently without reference read', async () => {
    const environment = deferred<unknown>();
    const actorAccess = deferred<string>();
    profile.getEnvironment.mockReturnValue(environment.promise);
    access.mockReturnValue(actorAccess.promise);
    const pending = environmentHandlers['GET /v1/environments/:id'](
      context(`https://x.test/v1/environments/${envId}`, { id: envId }, organization)
    );
    await Promise.resolve();
    expect(profile.readEnvironmentReference).not.toHaveBeenCalled();
    expect(profile.getEnvironment).toHaveBeenCalledTimes(1);
    expect(access).toHaveBeenCalledTimes(1);
    expect(getPgDb).toHaveBeenCalledTimes(2);
    environment.resolve(environmentResponse);
    actorAccess.resolve('read');
    const response = await pending;
    expect(response.status).toBe(200);
  });

  it('returns 404 for a non-member or a draft environment on GET', async () => {
    profile.getEnvironment.mockResolvedValue(environmentResponse);
    access.mockResolvedValue('none');
    const nonMember = await failure(
      environmentHandlers['GET /v1/environments/:id'](
        context(`https://x.test/v1/environments/${envId}`, { id: envId }, organization)
      )
    );
    expect(nonMember.status).toBe(404);

    profile.getEnvironment.mockResolvedValue({ ...environmentResponse, isDraft: true });
    const draft = await failure(
      environmentHandlers['GET /v1/environments/:id'](
        context(`https://x.test/v1/environments/${envId}`, { id: envId })
      )
    );
    expect(draft.status).toBe(404);
  });

  it('exposes newlyAdmitted only for newly admitted ledger claims', async () => {
    const { claimIdempotency: actualClaimIdempotency } =
      await vi.importActual<typeof IdempotencyModule>('./idempotency.js');
    const request = {
      userId: 'user-1',
      orgId: null,
      operation: 'environments.create',
      key: 'k1',
      intent: { name: 'prod' },
    };
    const ledgerRow = {
      id: 'row-1',
      canonical_result: { resourceId: envId },
      expires_at: new Date(Date.now() + 60_000).toISOString(),
    };
    const admissions = ['admitted', 'takeover', 'duplicate_reconcile_pending'] as const;
    for (const admission of admissions) {
      admitOperation.mockResolvedValueOnce({ admission, row: ledgerRow });
      const claim = await actualClaimIdempotency({} as never, request);
      expect(claim).toMatchObject({ kind: 'fresh', newlyAdmitted: admission === 'admitted' });
    }
  });

  it('does not recover a claim for a foreign environment', async () => {
    claimIdempotency.mockResolvedValue({
      kind: 'fresh',
      resourceId: envId,
      newlyAdmitted: false,
      complete: vi.fn().mockResolvedValue(undefined),
      fail: vi.fn(),
    });
    profile.readEnvironmentReference.mockResolvedValue({
      environmentId: envId,
      owner: { type: 'organization', id: '00000000-0000-4000-8000-00000000000b' },
      configurationRevision: 2,
      repository: { platform: 'github', repoFullName: 'o/r' },
    });
    profile.createEnvironment.mockResolvedValue({ id: envId });
    const response = await environmentHandlers['POST /v1/environments'](
      context(
        'https://x.test/v1/environments',
        {},
        personal,
        createBody,
        {},
        { 'idempotency-key': 'k1' }
      )
    );
    expect(response.status).toBe(201);
    expect(profile.createEnvironment).toHaveBeenCalledTimes(1);
  });
});

describe('/v1/profiles', () => {
  it('refuses an organization member without the management role', async () => {
    access.mockResolvedValue('read');
    const error = await failure(
      profileHandlers['POST /v1/profiles'](
        context('https://x.test/v1/profiles', {}, organization, { name: 'default' })
      )
    );
    expect(error.status).toBe(403);
    expect(error.code).toBe('insufficient_role');
    expect(profile.createProfileWithContent).not.toHaveBeenCalled();
  });

  it('creates a profile with its content in one call', async () => {
    access.mockResolvedValue('manage');
    profile.createProfileWithContent.mockResolvedValue({ id: profileResponse.id });
    const response = await profileHandlers['POST /v1/profiles'](
      context(
        'https://x.test/v1/profiles',
        {},
        organization,
        {
          name: 'default',
          vars: [{ key: 'TOKEN', value: 'value', isSecret: true }],
        },
        {},
        { 'idempotency-key': 'k1' }
      )
    );
    expect(response.status).toBe(201);
    expect(response.headers.get('location')).toBe(`/v1/profiles/${profileResponse.id}`);
    expect(profile.createProfileWithContent).toHaveBeenCalledWith(
      db,
      'public-key-base64',
      { type: 'organization', id: organization.principal.orgId },
      'user-1',
      expect.objectContaining({ name: 'default' })
    );
  });

  it('needs the encryption key when a profile var carries a network secret', async () => {
    access.mockResolvedValue('manage');
    profile.createProfileWithContent.mockResolvedValue({ id: profileResponse.id });
    const response = await profileHandlers['POST /v1/profiles'](
      context(
        'https://x.test/v1/profiles',
        {},
        organization,
        {
          name: 'default',
          vars: [
            {
              key: 'PROXY',
              value: '',
              isSecret: false,
              networkSecret: { allowedHosts: ['api.example.com'] },
            },
          ],
        },
        {},
        { 'idempotency-key': 'k1' }
      )
    );
    expect(response.status).toBe(201);
    expect(publicKey).toHaveBeenCalledWith(expect.anything(), undefined, true);
  });

  it('masks secret values on read', async () => {
    profile.verifyProfileOwnership.mockResolvedValue(undefined);
    profile.getProfile.mockResolvedValue(profileResponse);
    const response = await profileHandlers['GET /v1/profiles/:id'](
      context(`https://x.test/v1/profiles/${profileResponse.id}`, { id: profileResponse.id })
    );
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.vars).toEqual(profileResponse.vars);
    expect((body.vars as Array<{ value: string }>)[0]?.value).toBe('***');
  });

  it('answers another owner a 404 without reading the profile', async () => {
    const notFound = Object.assign(new Error('Profile not found'), {
      name: 'TRPCError',
      code: 'NOT_FOUND',
    });
    profile.verifyProfileOwnership.mockRejectedValue(notFound);
    const error = await failure(
      profileHandlers['GET /v1/profiles/:id'](
        context(`https://x.test/v1/profiles/${profileResponse.id}`, { id: profileResponse.id })
      )
    );
    expect(error.status).toBe(404);
    expect(profile.getProfile).not.toHaveBeenCalled();
  });

  it('refuses to delete a profile a webhook trigger still uses', async () => {
    profile.verifyProfileOwnership.mockResolvedValue(undefined);
    profile.deleteProfile.mockRejectedValue(
      Object.assign(new Error('restrict'), { code: '23001' })
    );
    const error = await failure(
      profileHandlers['DELETE /v1/profiles/:id'](
        context(`https://x.test/v1/profiles/${profileResponse.id}`, { id: profileResponse.id })
      )
    );
    expect(error.status).toBe(409);
    expect(error.code).toBe('profile_in_use');
  });
});

describe('idempotent configuration creates', () => {
  it('replays a created environment with its Location', async () => {
    claimIdempotency.mockResolvedValue({
      kind: 'replay',
      status: 201,
      body: { id: environmentResponse.id },
      resourceId: environmentResponse.id,
    });
    const response = await environmentHandlers['POST /v1/environments'](
      context(
        'https://x.test/v1/environments',
        {},
        personal,
        createBody,
        {},
        {
          'idempotency-key': 'k1',
        }
      )
    );
    expect(response.status).toBe(201);
    expect(response.headers.get('location')).toBe(`/v1/environments/${environmentResponse.id}`);
    expect(profile.createEnvironment).not.toHaveBeenCalled();
    expect(profile.readEnvironmentReference).toHaveBeenCalledTimes(1);
    expect(profile.getEnvironment).not.toHaveBeenCalled();
  });

  it('recovers an environment whose acknowledgement was lost', async () => {
    const complete = vi.fn().mockResolvedValue(undefined);
    claimIdempotency.mockResolvedValue({
      kind: 'fresh',
      resourceId: environmentResponse.id,
      newlyAdmitted: false,
      complete,
      fail: vi.fn(),
    });
    const response = await environmentHandlers['POST /v1/environments'](
      context(
        'https://x.test/v1/environments',
        {},
        personal,
        createBody,
        {},
        {
          'idempotency-key': 'k1',
        }
      )
    );
    expect(response.status).toBe(201);
    expect(response.headers.get('location')).toBe(`/v1/environments/${environmentResponse.id}`);
    expect(profile.createEnvironment).not.toHaveBeenCalled();
    expect(profile.readEnvironmentReference).toHaveBeenCalledTimes(1);
    expect(profile.getEnvironment).not.toHaveBeenCalled();
    expect(complete).toHaveBeenCalledWith(
      expect.objectContaining({ status: 201, resourceId: environmentResponse.id })
    );
  });

  it('replays a created profile with its Location', async () => {
    access.mockResolvedValue('manage');
    profile.getProfile.mockResolvedValue(profileResponse);
    claimIdempotency.mockResolvedValue({
      kind: 'replay',
      status: 201,
      body: { id: profileResponse.id },
      resourceId: profileResponse.id,
    });
    const response = await profileHandlers['POST /v1/profiles'](
      context(
        'https://x.test/v1/profiles',
        {},
        personal,
        { name: 'default' },
        {},
        {
          'idempotency-key': 'k1',
        }
      )
    );
    expect(response.status).toBe(201);
    expect(response.headers.get('location')).toBe(`/v1/profiles/${profileResponse.id}`);
    expect(profile.createProfileWithContent).not.toHaveBeenCalled();
  });

  it('answers a create replay after deletion with 404', async () => {
    claimIdempotency.mockResolvedValue({
      kind: 'replay',
      status: 201,
      body: { id: environmentResponse.id },
      resourceId: environmentResponse.id,
    });
    profile.readEnvironmentReference.mockResolvedValue(null);
    const error = await failure(
      environmentHandlers['POST /v1/environments'](
        context(
          'https://x.test/v1/environments',
          {},
          personal,
          createBody,
          {},
          {
            'idempotency-key': 'k1',
          }
        )
      )
    );
    expect(error.status).toBe(404);
    expect(profile.createEnvironment).not.toHaveBeenCalled();
    expect(profile.getEnvironment).not.toHaveBeenCalled();
  });

  it('answers a profile create replay after deletion with 404', async () => {
    claimIdempotency.mockResolvedValue({
      kind: 'replay',
      status: 201,
      body: { id: profileResponse.id },
      resourceId: profileResponse.id,
    });
    profile.getProfile.mockResolvedValue(undefined);
    const error = await failure(
      profileHandlers['POST /v1/profiles'](
        context(
          'https://x.test/v1/profiles',
          {},
          personal,
          { name: 'default' },
          {},
          {
            'idempotency-key': 'k1',
          }
        )
      )
    );
    expect(error.status).toBe(404);
    expect(profile.createProfileWithContent).not.toHaveBeenCalled();
  });

  it('recovers a profile whose acknowledgement was lost', async () => {
    claimIdempotency.mockResolvedValue({
      kind: 'fresh',
      resourceId: profileResponse.id,
      complete: vi.fn().mockResolvedValue(undefined),
      fail: vi.fn(),
    });
    profile.getProfile.mockResolvedValue(profileResponse);
    const response = await profileHandlers['POST /v1/profiles'](
      context(
        'https://x.test/v1/profiles',
        {},
        personal,
        { name: 'default' },
        {},
        {
          'idempotency-key': 'k1',
        }
      )
    );
    expect(response.status).toBe(201);
    expect(response.headers.get('location')).toBe(`/v1/profiles/${profileResponse.id}`);
    expect(profile.createProfileWithContent).not.toHaveBeenCalled();
  });
});

describe('AWS network secret enrollment', () => {
  it('refuses a writer when the owner is not enrolled for AWS compute', () => {
    expect(() =>
      assertAwsNetworkSecretEnrollment({ BYOC_AWS_IDS: 'other-owner' } as never, {
        type: 'user',
        id: 'user-1',
      })
    ).toThrow(expect.objectContaining({ code: 'aws_compute_not_ready' }));
  });

  it('admits an enrolled owner', () => {
    expect(() =>
      assertAwsNetworkSecretEnrollment({ BYOC_AWS_IDS: 'user-1' } as never, {
        type: 'user',
        id: 'user-1',
      })
    ).not.toThrow();
  });
});

describe('configuration id validation', () => {
  it('refuses a non-UUID environment id before the database', async () => {
    const error = await failure(
      environmentHandlers['GET /v1/environments/:id'](
        context('https://x.test/v1/environments/not-a-uuid', { id: 'not-a-uuid' })
      )
    );
    expect(error.status).toBe(404);
    expect(profile.readEnvironmentReference).not.toHaveBeenCalled();
    expect(profile.getEnvironment).not.toHaveBeenCalled();
    expect(access).not.toHaveBeenCalled();
    expect(getPgDb).not.toHaveBeenCalled();
  });

  it('refuses a non-UUID profile id before the database', async () => {
    const error = await failure(
      profileHandlers['GET /v1/profiles/:id'](
        context('https://x.test/v1/profiles/not-a-uuid', { id: 'not-a-uuid' })
      )
    );
    expect(error.status).toBe(404);
    expect(profile.verifyProfileOwnership).not.toHaveBeenCalled();
  });

  it('maps a duplicate profile rename to 409', async () => {
    profile.verifyProfileOwnership.mockResolvedValue(undefined);
    profile.updateProfile.mockRejectedValue(Object.assign(new Error('dup'), { code: '23505' }));
    const error = await failure(
      profileHandlers['PATCH /v1/profiles/:id'](
        context(
          `https://x.test/v1/profiles/${profileResponse.id}`,
          { id: profileResponse.id },
          personal,
          { name: 'taken' }
        )
      )
    );
    expect(error.status).toBe(409);
    expect(error.code).toBe('profile_exists');
  });
});
