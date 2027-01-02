import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Context } from 'hono';
import { TRPCError } from '@trpc/server';
import type * as ProfileModule from '@kilocode/cloud-agent-profile';
import type {
  AwsNetworkSecretStore,
  EnvironmentOwner,
  NetworkSecretWrites,
} from '@kilocode/cloud-agent-profile';
import type * as OperationLedgerModule from '@kilocode/db/operation-ledger';
import type { AwsNetworkSecretRef } from '@kilocode/worker-utils/network-secrets';
import type * as ConfigSupportModule from './config-support.js';
import type * as IdempotencyModule from './idempotency.js';
import type { HonoContext } from '../hono-context.js';
import type { V1Auth } from './auth.js';
import { V1Failure } from './errors.js';
import type { V1Handler } from './http.js';

const db = {
  select: vi.fn(),
  transaction: vi.fn(),
};
const getPgDb = vi.fn<() => typeof db>();

const profile = {
  getEnvironment: vi.fn(),
  getEnvironmentAllocation: vi.fn(),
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
  profileExistsForOwner: vi.fn(),
  verifyProfileOwnership: vi.fn(),
};

const access = vi.fn();
const capabilities = vi.fn();
const claimIdempotency = vi.fn();
const getOperation = vi.fn();
const admitOperation = vi.fn();
const settleOperation = vi.fn();
const publicKey = vi.fn(async () => 'public-key-base64');
const environmentDeleted = vi.fn();

vi.mock('@kilocode/cloud-agent-profile', async importOriginal => ({
  ...(await importOriginal<typeof ProfileModule>()),
  ...profile,
}));
vi.mock('@kilocode/db/operation-ledger', async importOriginal => ({
  ...(await importOriginal<typeof OperationLedgerModule>()),
  getOperation: (...args: unknown[]) => getOperation(...args),
  admitOperation: (...args: unknown[]) => admitOperation(...args),
  settleOperation: (...args: unknown[]) => settleOperation(...args),
}));
vi.mock('../db/pg.js', () => ({ getPgDb }));
vi.mock('../environment-build/access.js', () => ({ environmentActorAccess: access }));
vi.mock('../sandbox-selection.js', () => ({ getSandboxSelectionCapabilities: capabilities }));
vi.mock('./config-support.js', async importOriginal => ({
  ...(await importOriginal<typeof ConfigSupportModule>()),
  agentSecretEncryptionForWrite: publicKey,
}));
vi.mock('./idempotency.js', async importOriginal => ({
  ...(await importOriginal<typeof IdempotencyModule>()),
  claimIdempotency: (...args: unknown[]) => claimIdempotency(...args),
}));

const {
  assertAwsNetworkSecretEnrollment,
  environmentHandlers: rawEnvironmentHandlers,
  requireEnvironmentAccess,
} = await import('./environments.js');
const { profileHandlers: rawProfileHandlers } = await import('./profiles.js');
const { claimIdempotency: claimIdempotencyActual } =
  await vi.importActual<typeof IdempotencyModule>('./idempotency.js');
const { networkSecretWrites: networkSecretWritesActual } = await vi.importActual<
  typeof ProfileModule
>('@kilocode/cloud-agent-profile');

const AWS_INSTALLATION = '00000000-0000-4000-8000-000000000002';

function installInMemoryAwsNetworkSecrets() {
  const parameters = new Map<string, { value: string; version: number }>();
  let nextParameter = 0;
  const put = vi.fn(
    async (
      value: string,
      previous: AwsNetworkSecretRef | undefined
    ): Promise<AwsNetworkSecretRef> => {
      const parameter =
        previous?.parameter ??
        `/kilo/${AWS_INSTALLATION}/secrets/00000000-0000-4000-8000-${String(
          100 + ++nextParameter
        ).padStart(12, '0')}`;
      const version = (parameters.get(parameter)?.version ?? 0) + 1;
      parameters.set(parameter, { value, version });
      return { installation: AWS_INSTALLATION, parameter, version };
    }
  );
  const remove = vi.fn(async (names: readonly string[]) => {
    for (const name of names) parameters.delete(name);
  });
  const store: AwsNetworkSecretStore = { put, remove };
  profile.networkSecretWrites.mockImplementation(
    (_aws: AwsNetworkSecretStore, owner: EnvironmentOwner) =>
      networkSecretWritesActual(store, owner)
  );
  return { store, parameters, put, remove };
}

function parameterForValue(
  parameters: ReadonlyMap<string, { value: string; version: number }>,
  value: string
): string {
  const parameter = [...parameters].find(([, stored]) => stored.value === value)?.[0];
  if (parameter === undefined) throw new Error(`No stored parameter for ${value}`);
  return parameter;
}

const personal = { principal: { userId: 'user-1', orgId: null } } as unknown as V1Auth;
const organization = {
  principal: { userId: 'user-1', orgId: '00000000-0000-4000-8000-00000000000a' },
} as unknown as V1Auth;

type TestContext = Context<HonoContext> & { v1Auth: V1Auth };

function context(
  url: string,
  params: Record<string, string>,
  auth: V1Auth = personal,
  body?: unknown,
  env: Record<string, unknown> = {},
  headers: Record<string, string> = {}
): TestContext {
  const raw = new Request(url, {
    method: 'POST',
    headers: {
      ...headers,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return {
    env: {
      ENVIRONMENT_BUILD: {
        getByName: () => ({ environmentDeleted, hasRecentSecretRead: async () => false }),
      },
      ...env,
    },
    v1Auth: auth,
    req: { url, raw, param: (name: string) => params[name], header: () => undefined },
  } as unknown as TestContext;
}

function directHandlers<H extends Readonly<Record<string, V1Handler>>>(
  handlers: H
): { [K in keyof H]: (c: TestContext) => Promise<Response> } {
  return Object.fromEntries(
    Object.entries(handlers).map(([id, handler]) => [id, (c: TestContext) => handler(c, c.v1Auth)])
  ) as { [K in keyof H]: (c: TestContext) => Promise<Response> };
}

const environmentHandlers = directHandlers(rawEnvironmentHandlers);
const profileHandlers = directHandlers(rawProfileHandlers);

async function failure(promise: Promise<unknown>): Promise<V1Failure> {
  const error = await promise.catch((caught: unknown) => caught);
  if (!(error instanceof V1Failure)) throw new Error(`Expected a V1Failure, got ${String(error)}`);
  return error;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function notFoundError(): Error {
  return Object.assign(new Error('Profile not found'), {
    name: 'TRPCError',
    code: 'NOT_FOUND',
  });
}

function ledgerRow(canonicalResult: Record<string, unknown>) {
  return {
    id: '00000000-0000-4000-8000-0000000000d1',
    expires_at: '2026-12-19T00:00:00.000Z',
    canonical_result: canonicalResult,
  };
}

type RaceLedgerRow = {
  id: string;
  expires_at: string;
  status: 'admitted' | 'completed' | 'failed';
  canonical_result: Record<string, unknown>;
  claimToken: string;
};

function installRaceLedger() {
  let row: RaceLedgerRow | null = null;
  getOperation.mockReset().mockResolvedValue(null);
  admitOperation.mockReset();
  settleOperation.mockReset();
  admitOperation.mockImplementation(
    async (
      _database: unknown,
      input: { claimToken?: string; initialCanonicalResult?: Record<string, unknown> }
    ) => {
      const claimToken = input.claimToken ?? '';
      if (row === null) {
        row = {
          id: ledgerRow({}).id,
          expires_at: '2030-01-01T00:00:00.000Z',
          status: 'admitted',
          canonical_result: { ...(input.initialCanonicalResult ?? {}), _claimToken: claimToken },
          claimToken,
        };
        return { admission: 'admitted' as const, row };
      }
      if (row.status === 'completed') {
        return { admission: 'duplicate_settled' as const, row };
      }
      row.status = 'admitted';
      row.claimToken = claimToken;
      row.canonical_result = { ...row.canonical_result, _claimToken: claimToken };
      return { admission: 'takeover' as const, row };
    }
  );
  settleOperation.mockImplementation(
    async (
      _database: unknown,
      input: {
        expectedClaimToken?: string;
        status: 'completed' | 'failed';
        canonicalResult?: Record<string, unknown>;
      }
    ) => {
      if (
        row === null ||
        row.status !== 'admitted' ||
        input.expectedClaimToken !== row.claimToken
      ) {
        return { settled: false, row };
      }
      row.status = input.status;
      if (input.canonicalResult !== undefined) {
        row.canonical_result = { ...row.canonical_result, ...input.canonicalResult };
      }
      return { settled: true, row };
    }
  );
  return {
    status: () => row?.status,
    takeoverToken: () =>
      (admitOperation.mock.calls[1]?.[1] as { claimToken?: string } | undefined)?.claimToken,
    settlesForToken: (token: string | undefined) =>
      settleOperation.mock.calls
        .map(call => call[1] as { expectedClaimToken?: string; status: string })
        .filter(input => input.expectedClaimToken === token)
        .map(input => input.status),
  };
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

beforeEach(() => {
  vi.clearAllMocks();
  getPgDb.mockReset();
  getPgDb.mockReturnValue(db);
  db.transaction.mockImplementation(async (write: (tx: unknown) => Promise<unknown>) => write({}));
  access.mockResolvedValue('manage');
  getOperation.mockResolvedValue(null);
  profile.getEnvironment.mockResolvedValue(undefined);
  profile.getEnvironmentAllocation.mockResolvedValue(null);
  profile.getProfile.mockResolvedValue(undefined);
  profile.profileExistsForOwner.mockResolvedValue(true);
  claimIdempotency.mockResolvedValue({
    kind: 'fresh',
    resourceId: '00000000-0000-4000-8000-0000000000e1',
    isNew: true,
    complete: vi.fn().mockResolvedValue(undefined),
    fail: vi.fn().mockResolvedValue(undefined),
  });
  installInMemoryAwsNetworkSecrets();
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

  it('refuses a create carrying more secrets than the variable cap', async () => {
    const secrets = Object.fromEntries(
      Array.from({ length: 51 }, (_, index) => [`SECRET_${index}`, 'value'])
    );
    const error = await failure(
      create(
        context(
          'https://x.test/v1/environments',
          {},
          personal,
          { name: 'prod', repository: { platform: 'github', fullName: 'o/r' }, secrets },
          {},
          { 'idempotency-key': 'k1' }
        )
      )
    );
    expect(error.status).toBe(400);
    expect(profile.createEnvironment).not.toHaveBeenCalled();
  });

  it('creates the environment and answers 201 with its location', async () => {
    profile.readEnvironmentReference.mockResolvedValue(null);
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

  it('resolves the GitLab instance URL once for multiple GitLab repositories', async () => {
    profile.readEnvironmentReference.mockResolvedValue(null);
    profile.createEnvironment.mockResolvedValue({ id: environmentResponse.id });
    db.select.mockReturnValue({
      from: () => ({
        where: () => ({
          limit: async () => [{ metadata: { gitlab_instance_url: 'https://gitlab.example' } }],
        }),
      }),
    });
    const response = await create(
      context(
        'https://x.test/v1/environments',
        {},
        personal,
        {
          name: 'prod',
          repositories: [
            { platform: 'gitlab', projectPath: 'group/one' },
            { platform: 'gitlab', projectPath: 'group/two' },
          ],
        },
        {},
        { 'idempotency-key': 'k1' }
      )
    );
    expect(response.status).toBe(201);
    expect(db.select).toHaveBeenCalledTimes(1);
    const [, , input] = profile.createEnvironment.mock.calls[0] ?? [];
    expect(input).toMatchObject({
      repositories: [
        {
          platform: 'gitlab',
          repoFullName: 'group/one',
          gitlabCloneUrl: 'https://gitlab.example/group/one.git',
        },
        {
          platform: 'gitlab',
          repoFullName: 'group/two',
          gitlabCloneUrl: 'https://gitlab.example/group/two.git',
        },
      ],
    });
  });

  it('reuses the handler database client for repository lookup and the create transaction', async () => {
    profile.readEnvironmentReference.mockResolvedValue(null);
    profile.createEnvironment.mockResolvedValue({ id: environmentResponse.id });
    const accessDb = { select: vi.fn(), transaction: vi.fn() };
    const handlerDb = {
      select: vi.fn().mockReturnValue({
        from: () => ({
          where: () => ({
            limit: async () => [{ metadata: { gitlab_instance_url: 'https://gitlab.example' } }],
          }),
        }),
      }),
      transaction: vi.fn(async (write: (tx: unknown) => Promise<unknown>) => write({})),
    };
    getPgDb.mockReset();
    getPgDb.mockReturnValueOnce(accessDb).mockReturnValueOnce(handlerDb);
    const response = await create(
      context(
        'https://x.test/v1/environments',
        {},
        personal,
        {
          name: 'prod',
          repository: { platform: 'gitlab', projectPath: 'group/one' },
        },
        {},
        { 'idempotency-key': 'k1' }
      )
    );
    expect(response.status).toBe(201);
    expect(getPgDb).toHaveBeenCalledTimes(2);
    expect(handlerDb.select).toHaveBeenCalledTimes(1);
    expect(handlerDb.transaction).toHaveBeenCalledTimes(1);
    expect(accessDb.select).not.toHaveBeenCalled();
    expect(accessDb.transaction).not.toHaveBeenCalled();
  });

  it('answers a duplicate repository with 409, not an internal error', async () => {
    profile.readEnvironmentReference.mockResolvedValue(null);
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
  it('returns 404 when the environment is missing or owned by someone else', async () => {
    profile.getEnvironment.mockRejectedValue(notFoundError());
    const error = await failure(
      environmentHandlers['GET /v1/environments/:id'](
        context(`https://x.test/v1/environments/${environmentResponse.id}`, {
          id: environmentResponse.id,
        })
      )
    );
    expect(error.status).toBe(404);
    expect(error.message).toBe('No such environment');
    expect(profile.readEnvironmentReference).not.toHaveBeenCalled();
    expect(access).not.toHaveBeenCalled();
  });

  it('runs organization membership concurrently with the environment read using separate clients', async () => {
    const accessDb = { select: vi.fn(), transaction: vi.fn() };
    const environmentDb = { select: vi.fn(), transaction: vi.fn() };
    getPgDb.mockReset();
    getPgDb.mockReturnValueOnce(accessDb).mockReturnValueOnce(environmentDb);
    const accessGate = deferred<'manage'>();
    const environmentGate = deferred<typeof environmentResponse>();
    access.mockReturnValue(accessGate.promise);
    profile.getEnvironment.mockReturnValue(environmentGate.promise);
    const pending = environmentHandlers['GET /v1/environments/:id'](
      context(
        `https://x.test/v1/environments/${environmentResponse.id}`,
        { id: environmentResponse.id },
        organization
      )
    );
    expect(access).toHaveBeenCalledTimes(1);
    expect(profile.getEnvironment).toHaveBeenCalledTimes(1);
    expect(profile.readEnvironmentReference).not.toHaveBeenCalled();
    expect(getPgDb).toHaveBeenCalledTimes(2);
    accessGate.resolve('manage');
    environmentGate.resolve(environmentResponse);
    const response = await pending;
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(environmentResponse);
    expect(access).toHaveBeenCalledWith(
      accessDb,
      { type: 'organization', id: organization.principal.orgId },
      'user-1'
    );
    expect(profile.getEnvironment).toHaveBeenCalledWith(environmentDb, environmentResponse.id, {
      type: 'organization',
      id: organization.principal.orgId,
    });
  });

  it('hides an organization environment when membership is absent', async () => {
    access.mockResolvedValue('none');
    profile.getEnvironment.mockResolvedValue(environmentResponse);
    const error = await failure(
      environmentHandlers['GET /v1/environments/:id'](
        context(
          `https://x.test/v1/environments/${environmentResponse.id}`,
          { id: environmentResponse.id },
          organization
        )
      )
    );
    expect(error.status).toBe(404);
  });

  it('hides a draft environment with 404', async () => {
    profile.getEnvironment.mockResolvedValue({ ...environmentResponse, isDraft: true });
    const error = await failure(
      environmentHandlers['GET /v1/environments/:id'](
        context(`https://x.test/v1/environments/${environmentResponse.id}`, {
          id: environmentResponse.id,
        })
      )
    );
    expect(error.status).toBe(404);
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
    profile.getEnvironmentAllocation.mockResolvedValue(null);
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
    expect(profile.getEnvironment).not.toHaveBeenCalled();
    expect(profile.getEnvironmentAllocation).toHaveBeenCalledWith(db, environmentResponse.id, {
      type: 'user',
      id: 'user-1',
    });
    expect(capabilities).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ ctx: undefined })
    );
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

describe('requireEnvironmentAccess', () => {
  const env = {} as never;
  const organizationReference = {
    environmentId: environmentResponse.id,
    owner: { type: 'organization' as const, id: organization.principal.orgId! },
    configurationRevision: 2,
    repository: { platform: 'github' as const, repoFullName: 'o/r' },
  };

  it('runs organization reference and membership reads concurrently with separate clients', async () => {
    const referenceDb = { select: vi.fn(), transaction: vi.fn() };
    const accessDb = { select: vi.fn(), transaction: vi.fn() };
    getPgDb.mockReset();
    getPgDb.mockReturnValueOnce(referenceDb).mockReturnValueOnce(accessDb);
    const referenceGate = deferred<typeof organizationReference>();
    const accessGate = deferred<'manage'>();
    profile.readEnvironmentReference.mockReturnValue(referenceGate.promise);
    access.mockReturnValue(accessGate.promise);
    const pending = requireEnvironmentAccess(env, organization, environmentResponse.id, 'manage');
    expect(profile.readEnvironmentReference).toHaveBeenCalledTimes(1);
    expect(access).toHaveBeenCalledTimes(1);
    expect(getPgDb).toHaveBeenCalledTimes(2);
    referenceGate.resolve(organizationReference);
    accessGate.resolve('manage');
    await expect(pending).resolves.toEqual(organizationReference);
    expect(profile.readEnvironmentReference).toHaveBeenCalledWith(
      referenceDb,
      environmentResponse.id
    );
    expect(access).toHaveBeenCalledWith(
      accessDb,
      { type: 'organization', id: organization.principal.orgId },
      'user-1'
    );
  });

  it('does not query organization membership for personal owners', async () => {
    const reference = {
      environmentId: environmentResponse.id,
      owner: { type: 'user' as const, id: 'user-1' },
      configurationRevision: 2,
      repository: { platform: 'github' as const, repoFullName: 'o/r' },
    };
    profile.readEnvironmentReference.mockResolvedValue(reference);
    await expect(
      requireEnvironmentAccess(env, personal, environmentResponse.id, 'manage')
    ).resolves.toEqual(reference);
    expect(access).not.toHaveBeenCalled();
  });

  it('rejects a non-UUID id before any database call', async () => {
    const error = await failure(requireEnvironmentAccess(env, organization, 'not-a-uuid', 'read'));
    expect(error.status).toBe(404);
    expect(getPgDb).not.toHaveBeenCalled();
    expect(profile.readEnvironmentReference).not.toHaveBeenCalled();
    expect(access).not.toHaveBeenCalled();
  });

  it('hides missing or foreign environments and role refusals in order', async () => {
    profile.readEnvironmentReference.mockResolvedValue(null);
    access.mockResolvedValue('none');
    let error = await failure(
      requireEnvironmentAccess(env, organization, environmentResponse.id, 'manage')
    );
    expect(error.status).toBe(404);
    expect(error.code).toBe('not_found');

    profile.readEnvironmentReference.mockResolvedValue(organizationReference);
    access.mockResolvedValue('read');
    error = await failure(
      requireEnvironmentAccess(env, organization, environmentResponse.id, 'manage')
    );
    expect(error.status).toBe(403);
    expect(error.code).toBe('insufficient_role');

    profile.readEnvironmentReference.mockResolvedValue({
      ...organizationReference,
      owner: { type: 'organization', id: '00000000-0000-4000-8000-00000000000b' },
    });
    access.mockResolvedValue('manage');
    error = await failure(
      requireEnvironmentAccess(env, organization, environmentResponse.id, 'manage')
    );
    expect(error.status).toBe(404);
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
    expect(profile.profileExistsForOwner).not.toHaveBeenCalled();
    expect(profile.getProfile).not.toHaveBeenCalled();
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
    expect(publicKey).toHaveBeenCalledWith(expect.anything(), true);
  });

  it('masks secret values on read', async () => {
    profile.getProfile.mockResolvedValue(profileResponse);
    const response = await profileHandlers['GET /v1/profiles/:id'](
      context(`https://x.test/v1/profiles/${profileResponse.id}`, { id: profileResponse.id })
    );
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.vars).toEqual(profileResponse.vars);
    expect((body.vars as Array<{ value: string }>)[0]?.value).toBe('***');
  });

  it('answers another owner a 404 from the profile read', async () => {
    profile.getProfile.mockRejectedValue(notFoundError());
    const error = await failure(
      profileHandlers['GET /v1/profiles/:id'](
        context(`https://x.test/v1/profiles/${profileResponse.id}`, { id: profileResponse.id })
      )
    );
    expect(error.status).toBe(404);
    expect(profile.profileExistsForOwner).not.toHaveBeenCalled();
  });

  it('answers a missing organization profile read with 404 without rechecking ownership', async () => {
    access.mockResolvedValue('read');
    profile.getProfile.mockRejectedValue(notFoundError());
    const error = await failure(
      profileHandlers['GET /v1/profiles/:id'](
        context(
          `https://x.test/v1/profiles/${profileResponse.id}`,
          { id: profileResponse.id },
          organization
        )
      )
    );
    expect(error.status).toBe(404);
    expect(profile.getProfile).toHaveBeenCalledTimes(1);
    expect(profile.profileExistsForOwner).not.toHaveBeenCalled();
  });

  it('runs organization membership concurrently with the profile read', async () => {
    const accessGate = deferred<'manage'>();
    const profileGate = deferred<typeof profileResponse>();
    access.mockReturnValue(accessGate.promise);
    profile.getProfile.mockReturnValue(profileGate.promise);
    const pending = profileHandlers['GET /v1/profiles/:id'](
      context(
        `https://x.test/v1/profiles/${profileResponse.id}`,
        { id: profileResponse.id },
        organization
      )
    );
    expect(access).toHaveBeenCalledTimes(1);
    expect(profile.getProfile).toHaveBeenCalledTimes(1);
    expect(profile.profileExistsForOwner).not.toHaveBeenCalled();
    accessGate.resolve('manage');
    profileGate.resolve(profileResponse);
    const response = await pending;
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(profileResponse);
  });

  it('gives each concurrent organization profile read its own single-connection client', async () => {
    const accessDb = { select: vi.fn(), transaction: vi.fn() };
    const profileDb = { select: vi.fn(), transaction: vi.fn() };
    getPgDb.mockReset();
    getPgDb.mockReturnValueOnce(accessDb).mockReturnValueOnce(profileDb);
    profile.getProfile.mockResolvedValue(profileResponse);
    const response = await profileHandlers['GET /v1/profiles/:id'](
      context(
        `https://x.test/v1/profiles/${profileResponse.id}`,
        { id: profileResponse.id },
        organization
      )
    );
    expect(response.status).toBe(200);
    expect(getPgDb).toHaveBeenCalledTimes(2);
    expect(access).toHaveBeenCalledWith(
      accessDb,
      { type: 'organization', id: organization.principal.orgId },
      'user-1'
    );
    expect(profile.getProfile).toHaveBeenCalledWith(profileDb, profileResponse.id, {
      type: 'organization',
      id: organization.principal.orgId,
    });
  });

  it('hides an organization profile when membership is absent', async () => {
    access.mockResolvedValue('none');
    profile.getProfile.mockResolvedValue(profileResponse);
    const error = await failure(
      profileHandlers['GET /v1/profiles/:id'](
        context(
          `https://x.test/v1/profiles/${profileResponse.id}`,
          { id: profileResponse.id },
          organization
        )
      )
    );
    expect(error.status).toBe(404);
  });

  it('checks organization membership before deleting and leaves ownership to the delete', async () => {
    const accessGate = deferred<'manage'>();
    access.mockReturnValue(accessGate.promise);
    profile.deleteProfile.mockResolvedValue(undefined);
    const pending = profileHandlers['DELETE /v1/profiles/:id'](
      context(
        `https://x.test/v1/profiles/${profileResponse.id}`,
        { id: profileResponse.id },
        organization
      )
    );
    expect(access).toHaveBeenCalledTimes(1);
    expect(profile.deleteProfile).not.toHaveBeenCalled();
    accessGate.resolve('manage');
    const response = await pending;
    expect(response.status).toBe(200);
    expect(profile.deleteProfile).toHaveBeenCalledTimes(1);
    expect(profile.profileExistsForOwner).not.toHaveBeenCalled();
  });

  it('uses one database client for organization access and one for the delete', async () => {
    const accessDb = { select: vi.fn(), transaction: vi.fn() };
    const deleteDb = { select: vi.fn(), transaction: vi.fn() };
    getPgDb.mockReset();
    getPgDb.mockReturnValueOnce(accessDb).mockReturnValueOnce(deleteDb);
    profile.deleteProfile.mockResolvedValue(undefined);
    const response = await profileHandlers['DELETE /v1/profiles/:id'](
      context(
        `https://x.test/v1/profiles/${profileResponse.id}`,
        { id: profileResponse.id },
        organization
      )
    );
    expect(response.status).toBe(200);
    expect(getPgDb).toHaveBeenCalledTimes(2);
    expect(access).toHaveBeenCalledWith(
      accessDb,
      { type: 'organization', id: organization.principal.orgId },
      'user-1'
    );
    expect(profile.deleteProfile).toHaveBeenCalledWith(deleteDb, profileResponse.id, {
      type: 'organization',
      id: organization.principal.orgId,
    });
    expect(profile.verifyProfileOwnership).not.toHaveBeenCalled();
  });

  it('keeps the role refusal ahead of a missing ownership row', async () => {
    access.mockResolvedValue('read');
    profile.deleteProfile.mockRejectedValue(notFoundError());
    const error = await failure(
      profileHandlers['DELETE /v1/profiles/:id'](
        context(
          `https://x.test/v1/profiles/${profileResponse.id}`,
          { id: profileResponse.id },
          organization
        )
      )
    );
    expect(error.status).toBe(403);
    expect(error.code).toBe('insufficient_role');
    expect(profile.deleteProfile).not.toHaveBeenCalled();
  });

  it('normalizes a missing profile delete to 404', async () => {
    profile.deleteProfile.mockRejectedValue(notFoundError());
    const error = await failure(
      profileHandlers['DELETE /v1/profiles/:id'](
        context(`https://x.test/v1/profiles/${profileResponse.id}`, { id: profileResponse.id })
      )
    );
    expect(error.status).toBe(404);
    expect(error.code).toBe('not_found');
    expect(error.message).toBe('No such profile');
  });

  it('refuses to delete a profile a webhook trigger still uses', async () => {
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
    profile.readEnvironmentReference.mockResolvedValue({
      environmentId: environmentResponse.id,
      owner: { type: 'user', id: 'user-1' },
      configurationRevision: 2,
      repository: { platform: 'github', repoFullName: 'o/r' },
    });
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
    expect(profile.getEnvironment).not.toHaveBeenCalled();
    expect(profile.readEnvironmentReference).toHaveBeenCalledWith(db, environmentResponse.id);
    expect(profile.createEnvironment).not.toHaveBeenCalled();
  });

  it('recovers an environment whose acknowledgement was lost', async () => {
    claimIdempotency.mockResolvedValue({
      kind: 'fresh',
      resourceId: environmentResponse.id,
      complete: vi.fn().mockResolvedValue(undefined),
      fail: vi.fn(),
    });
    profile.readEnvironmentReference.mockResolvedValue({
      environmentId: environmentResponse.id,
      owner: { type: 'user', id: 'user-1' },
      configurationRevision: 2,
      repository: { platform: 'github', repoFullName: 'o/r' },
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
    expect(profile.getEnvironment).not.toHaveBeenCalled();
    expect(profile.readEnvironmentReference).toHaveBeenCalledWith(db, environmentResponse.id);
    expect(profile.createEnvironment).not.toHaveBeenCalled();
  });

  it('skips the existence lookup for a newly admitted environment claim', async () => {
    const complete = vi.fn().mockResolvedValue(undefined);
    claimIdempotency.mockResolvedValue({
      kind: 'fresh',
      resourceId: environmentResponse.id,
      isNew: true,
      complete,
      fail: vi.fn(),
    });
    profile.readEnvironmentReference.mockResolvedValue({
      environmentId: environmentResponse.id,
      owner: { type: 'user', id: 'user-1' },
      configurationRevision: 2,
      repository: { platform: 'github', repoFullName: 'o/r' },
    });
    profile.createEnvironment.mockResolvedValue({ id: environmentResponse.id });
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
    expect(profile.readEnvironmentReference).not.toHaveBeenCalled();
    expect(profile.createEnvironment).toHaveBeenCalledTimes(1);
    expect(complete).toHaveBeenCalledWith({
      status: 201,
      body: { id: environmentResponse.id },
      resourceId: environmentResponse.id,
    });
  });

  it('replays a created profile with its Location', async () => {
    access.mockResolvedValue('manage');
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
    expect(profile.profileExistsForOwner).toHaveBeenCalledTimes(1);
    expect(profile.getProfile).not.toHaveBeenCalled();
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
  });

  it('answers a profile create replay after deletion with 404', async () => {
    claimIdempotency.mockResolvedValue({
      kind: 'replay',
      status: 201,
      body: { id: profileResponse.id },
      resourceId: profileResponse.id,
    });
    profile.profileExistsForOwner.mockResolvedValue(false);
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
    expect(profile.profileExistsForOwner).toHaveBeenCalledTimes(1);
    expect(profile.getProfile).not.toHaveBeenCalled();
  });

  it('recovers a profile whose acknowledgement was lost', async () => {
    claimIdempotency.mockResolvedValue({
      kind: 'fresh',
      resourceId: profileResponse.id,
      isNew: false,
      complete: vi.fn().mockResolvedValue(undefined),
      fail: vi.fn(),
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
    expect(profile.profileExistsForOwner).toHaveBeenCalledTimes(1);
    expect(profile.getProfile).not.toHaveBeenCalled();
  });

  it('creates the profile when takeover recovery finds no existing row', async () => {
    claimIdempotency.mockResolvedValue({
      kind: 'fresh',
      resourceId: profileResponse.id,
      isNew: false,
      complete: vi.fn().mockResolvedValue(undefined),
      fail: vi.fn(),
    });
    profile.profileExistsForOwner.mockResolvedValue(false);
    profile.createProfileWithContent.mockResolvedValue(profileResponse);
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
    expect(profile.profileExistsForOwner).toHaveBeenCalledTimes(1);
    expect(profile.createProfileWithContent).toHaveBeenCalledTimes(1);
    expect(profile.getProfile).not.toHaveBeenCalled();
  });

  it('marks newly admitted claims without a caller resource id as new', async () => {
    admitOperation.mockImplementation(
      async (_db: unknown, input: { initialCanonicalResult: Record<string, unknown> }) => ({
        admission: 'admitted',
        row: ledgerRow(input.initialCanonicalResult),
      })
    );
    const claim = await claimIdempotencyActual({} as never, {
      userId: 'user-1',
      orgId: null,
      operation: 'profiles.create',
      key: 'k-new',
      intent: { name: 'default' },
    });
    expect(claim.kind).toBe('fresh');
    if (claim.kind !== 'fresh') return;
    expect(claim.isNew).toBe(true);
    const input = admitOperation.mock.calls[0]?.[1] as {
      initialCanonicalResult: { resourceId: string };
    };
    expect(claim.resourceId).toBe(input.initialCanonicalResult.resourceId);
  });

  it('marks admitted claims with a caller resource id as not new', async () => {
    admitOperation.mockImplementation(
      async (_db: unknown, input: { initialCanonicalResult: Record<string, unknown> }) => ({
        admission: 'admitted',
        row: ledgerRow(input.initialCanonicalResult),
      })
    );
    const claim = await claimIdempotencyActual({} as never, {
      userId: 'user-1',
      orgId: null,
      operation: 'profiles.create',
      key: 'k-explicit',
      resourceId: profileResponse.id,
      intent: { name: 'default' },
    });
    expect(claim.kind).toBe('fresh');
    if (claim.kind !== 'fresh') return;
    expect(claim.isNew).toBe(false);
    expect(claim.resourceId).toBe(profileResponse.id);
  });

  it('marks takeover and reconcile-pending claims as not new', async () => {
    for (const admission of ['takeover', 'duplicate_reconcile_pending'] as const) {
      const resourceId = '00000000-0000-4000-8000-0000000000e2';
      admitOperation.mockResolvedValueOnce({
        admission,
        row: ledgerRow({ resourceId }),
      });
      const claim = await claimIdempotencyActual({} as never, {
        userId: 'user-1',
        orgId: null,
        operation: 'profiles.create',
        key: `k-${admission}`,
        intent: { name: 'default' },
      });
      expect(claim.kind).toBe('fresh');
      if (claim.kind !== 'fresh') return;
      expect(claim.isNew).toBe(false);
      expect(claim.resourceId).toBe(resourceId);
    }
  });

  it('propagates a non-not-found database error during takeover recovery', async () => {
    const fail = vi.fn().mockResolvedValue(undefined);
    claimIdempotency.mockResolvedValue({
      kind: 'fresh',
      resourceId: profileResponse.id,
      isNew: false,
      complete: vi.fn().mockResolvedValue(undefined),
      fail,
    });
    profile.profileExistsForOwner.mockRejectedValue(new Error('database unavailable'));
    await expect(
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
    ).rejects.toThrow('database unavailable');
    expect(fail).toHaveBeenCalledTimes(1);
    expect(profile.createProfileWithContent).not.toHaveBeenCalled();
  });

  it('skips the existence lookup for a newly admitted profile claim', async () => {
    const complete = vi.fn().mockResolvedValue(undefined);
    claimIdempotency.mockResolvedValue({
      kind: 'fresh',
      resourceId: profileResponse.id,
      isNew: true,
      complete,
      fail: vi.fn(),
    });
    profile.createProfileWithContent.mockResolvedValue(profileResponse);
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
    expect(profile.profileExistsForOwner).not.toHaveBeenCalled();
    expect(profile.getProfile).not.toHaveBeenCalled();
    expect(complete).toHaveBeenCalledWith({
      status: 201,
      body: profileResponse,
      resourceId: profileResponse.id,
    });
  });
});

describe('idempotent create takeover races', () => {
  const environmentReference = {
    environmentId: environmentResponse.id,
    owner: { type: 'user' as const, id: 'user-1' },
    configurationRevision: 2,
    repository: { platform: 'github' as const, repoFullName: 'o/r' },
  };

  function raceContext(path: 'environments' | 'profiles', key = 'race-key', body?: unknown) {
    return context(
      `https://x.test/v1/${path}`,
      {},
      personal,
      body ?? (path === 'environments' ? createBody : { name: 'default' }),
      {},
      { 'idempotency-key': key }
    );
  }

  function useActualIdempotency() {
    claimIdempotency.mockImplementation((env: unknown, request: unknown) =>
      claimIdempotencyActual(env as never, request as never)
    );
  }

  function uniqueKeyError() {
    return Object.assign(new Error('duplicate key'), { code: '23505' });
  }

  function setupEnvironmentRace(options: { networkSecrets?: boolean } = {}) {
    const ledger = installRaceLedger();
    useActualIdempotency();
    const committed = new Map<string, typeof environmentReference>();
    profile.readEnvironmentReference.mockImplementation(
      async (_database: unknown, id: string) => committed.get(id) ?? null
    );
    profile.createEnvironment.mockReset();
    const originalGate = deferred<void>();
    const takeoverGate = deferred<void>();
    const originalStarted = deferred<string>();
    const takeoverStarted = deferred<string>();
    const commitRow = (id: string) => {
      if (committed.has(id)) throw uniqueKeyError();
      committed.set(id, { ...environmentReference, environmentId: id });
      return { id };
    };
    profile.createEnvironment
      .mockImplementationOnce(
        async (
          _tx: unknown,
          _enc: unknown,
          input: { id?: string },
          writes: NetworkSecretWrites | undefined
        ) => {
          const id = input.id ?? '';
          if (options.networkSecrets) await writes?.put('original-secret-value', undefined);
          originalStarted.resolve(id);
          await originalGate.promise;
          return commitRow(id);
        }
      )
      .mockImplementationOnce(
        async (
          _tx: unknown,
          _enc: unknown,
          input: { id?: string },
          writes: NetworkSecretWrites | undefined
        ) => {
          const id = input.id ?? '';
          if (options.networkSecrets) await writes?.put('takeover-secret-value', undefined);
          takeoverStarted.resolve(id);
          await takeoverGate.promise;
          return commitRow(id);
        }
      );
    return { ledger, originalGate, takeoverGate, originalStarted, takeoverStarted };
  }

  function setupProfileRace(options: { remainingSlots?: number } = {}) {
    const ledger = installRaceLedger();
    useActualIdempotency();
    const committed = new Set<string>();
    let remainingSlots = options.remainingSlots ?? Number.POSITIVE_INFINITY;
    profile.profileExistsForOwner.mockImplementation(
      async (_database: unknown, id: string, owner: { type: string; id: string }) =>
        committed.has(id) && owner.type === 'user' && owner.id === 'user-1'
    );
    profile.createProfileWithContent.mockReset();
    const originalGate = deferred<void>();
    const takeoverGate = deferred<void>();
    const originalStarted = deferred<string>();
    const takeoverStarted = deferred<string>();
    const commitRow = (id: string) => {
      if (remainingSlots <= 0) {
        throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'Profile limit reached' });
      }
      if (committed.has(id)) throw uniqueKeyError();
      remainingSlots -= 1;
      committed.add(id);
      return { id };
    };
    profile.createProfileWithContent
      .mockImplementationOnce(
        async (
          _db: unknown,
          _enc: unknown,
          _owner: unknown,
          _userId: unknown,
          input: { id?: string }
        ) => {
          const id = input.id ?? '';
          originalStarted.resolve(id);
          await originalGate.promise;
          return commitRow(id);
        }
      )
      .mockImplementationOnce(
        async (
          _db: unknown,
          _enc: unknown,
          _owner: unknown,
          _userId: unknown,
          input: { id?: string }
        ) => {
          const id = input.id ?? '';
          takeoverStarted.resolve(id);
          await takeoverGate.promise;
          return commitRow(id);
        }
      );
    return { ledger, originalGate, takeoverGate, originalStarted, takeoverStarted };
  }

  it('recovers a takeover environment create when the original commits after the pre-insert check', async () => {
    const { ledger, originalGate, takeoverGate, originalStarted, takeoverStarted } =
      setupEnvironmentRace();

    const original = environmentHandlers['POST /v1/environments'](raceContext('environments'));
    const originalId = await originalStarted.promise;
    const takeover = environmentHandlers['POST /v1/environments'](raceContext('environments'));
    const takeoverId = await takeoverStarted.promise;
    expect(takeoverId).toBe(originalId);

    originalGate.resolve(undefined);
    const originalError = await failure(original);
    expect(originalError.status).toBe(409);
    expect(originalError.code).toBe('idempotency_in_progress');
    expect(originalError.options.retryable).toBe(true);

    takeoverGate.resolve(undefined);
    const response = await takeover;
    expect(response.status).toBe(201);
    expect(response.headers.get('location')).toBe(`/v1/environments/${originalId}`);
    expect(await response.json()).toEqual({ id: originalId });
    expect(ledger.status()).toBe('completed');
    expect(ledger.settlesForToken(ledger.takeoverToken())).toEqual(['completed']);

    const retry = await environmentHandlers['POST /v1/environments'](raceContext('environments'));
    expect(retry.status).toBe(201);
    expect(retry.headers.get('idempotent-replayed')).toBe('true');
    expect(retry.headers.get('location')).toBe(`/v1/environments/${originalId}`);
    expect(await retry.json()).toEqual({ id: originalId });
  });

  it('returns retryable in-progress for a stale environment attempt after takeover commits', async () => {
    const { ledger, originalGate, takeoverGate, originalStarted, takeoverStarted } =
      setupEnvironmentRace();

    const original = environmentHandlers['POST /v1/environments'](raceContext('environments'));
    const originalId = await originalStarted.promise;
    const takeover = environmentHandlers['POST /v1/environments'](raceContext('environments'));
    const takeoverId = await takeoverStarted.promise;
    expect(takeoverId).toBe(originalId);

    takeoverGate.resolve(undefined);
    const response = await takeover;
    expect(response.status).toBe(201);
    expect(response.headers.get('location')).toBe(`/v1/environments/${originalId}`);
    expect(await response.json()).toEqual({ id: originalId });
    expect(ledger.status()).toBe('completed');
    expect(ledger.settlesForToken(ledger.takeoverToken())).toEqual(['completed']);

    originalGate.resolve(undefined);
    const originalError = await failure(original);
    expect(originalError.status).toBe(409);
    expect(originalError.code).toBe('idempotency_in_progress');
    expect(originalError.options.retryable).toBe(true);
    expect(ledger.status()).toBe('completed');

    const retry = await environmentHandlers['POST /v1/environments'](raceContext('environments'));
    expect(retry.status).toBe(201);
    expect(retry.headers.get('idempotent-replayed')).toBe('true');
    expect(retry.headers.get('location')).toBe(`/v1/environments/${originalId}`);
    expect(await retry.json()).toEqual({ id: originalId });
  });

  const awsEnvironmentBody = {
    ...createBody,
    sandboxAllocation: 'aws-ec2-8g',
    networkSecrets: [
      {
        key: 'API_TOKEN',
        value: 'network-secret-value',
        allowedHosts: ['api.example.com'],
        locations: ['header'],
      },
    ],
  };

  it('rolls back the takeover network secret parameter when the original commits first', async () => {
    capabilities.mockResolvedValue({
      enabled: true,
      options: [
        { allocation: { provider: { id: 'aws-ec2', account: 'byoc' }, instanceType: 'm7i.large' } },
      ],
    });
    const aws = installInMemoryAwsNetworkSecrets();
    const { ledger, originalGate, takeoverGate, originalStarted, takeoverStarted } =
      setupEnvironmentRace({ networkSecrets: true });

    const original = environmentHandlers['POST /v1/environments'](
      raceContext('environments', 'race-key', awsEnvironmentBody)
    );
    const originalId = await originalStarted.promise;
    const takeover = environmentHandlers['POST /v1/environments'](
      raceContext('environments', 'race-key', awsEnvironmentBody)
    );
    const takeoverId = await takeoverStarted.promise;
    expect(takeoverId).toBe(originalId);

    const originalParameter = parameterForValue(aws.parameters, 'original-secret-value');
    const takeoverParameter = parameterForValue(aws.parameters, 'takeover-secret-value');
    expect(originalParameter).not.toBe(takeoverParameter);

    originalGate.resolve(undefined);
    const originalError = await failure(original);
    expect(originalError.status).toBe(409);
    expect(originalError.code).toBe('idempotency_in_progress');
    expect(originalError.options.retryable).toBe(true);

    takeoverGate.resolve(undefined);
    const response = await takeover;
    expect(response.status).toBe(201);
    expect(response.headers.get('location')).toBe(`/v1/environments/${originalId}`);
    expect(await response.json()).toEqual({ id: originalId });
    expect(ledger.status()).toBe('completed');
    expect(ledger.settlesForToken(ledger.takeoverToken())).toEqual(['completed']);
    expect(aws.remove).toHaveBeenCalledTimes(1);
    expect(aws.remove).toHaveBeenCalledWith([takeoverParameter]);
    expect(aws.parameters.has(takeoverParameter)).toBe(false);
    expect(aws.parameters.has(originalParameter)).toBe(true);

    const retry = await environmentHandlers['POST /v1/environments'](
      raceContext('environments', 'race-key', awsEnvironmentBody)
    );
    expect(retry.status).toBe(201);
    expect(retry.headers.get('idempotent-replayed')).toBe('true');
    expect(retry.headers.get('location')).toBe(`/v1/environments/${originalId}`);
    expect(await retry.json()).toEqual({ id: originalId });
  });

  it('rolls back the stale original network secret parameter when the takeover commits first', async () => {
    capabilities.mockResolvedValue({
      enabled: true,
      options: [
        { allocation: { provider: { id: 'aws-ec2', account: 'byoc' }, instanceType: 'm7i.large' } },
      ],
    });
    const aws = installInMemoryAwsNetworkSecrets();
    const { ledger, originalGate, takeoverGate, originalStarted, takeoverStarted } =
      setupEnvironmentRace({ networkSecrets: true });

    const original = environmentHandlers['POST /v1/environments'](
      raceContext('environments', 'race-key', awsEnvironmentBody)
    );
    const originalId = await originalStarted.promise;
    const takeover = environmentHandlers['POST /v1/environments'](
      raceContext('environments', 'race-key', awsEnvironmentBody)
    );
    const takeoverId = await takeoverStarted.promise;
    expect(takeoverId).toBe(originalId);

    const originalParameter = parameterForValue(aws.parameters, 'original-secret-value');
    const takeoverParameter = parameterForValue(aws.parameters, 'takeover-secret-value');
    expect(originalParameter).not.toBe(takeoverParameter);

    takeoverGate.resolve(undefined);
    const response = await takeover;
    expect(response.status).toBe(201);
    expect(response.headers.get('location')).toBe(`/v1/environments/${originalId}`);
    expect(await response.json()).toEqual({ id: originalId });
    expect(ledger.status()).toBe('completed');
    expect(ledger.settlesForToken(ledger.takeoverToken())).toEqual(['completed']);

    originalGate.resolve(undefined);
    const originalError = await failure(original);
    expect(originalError.status).toBe(409);
    expect(originalError.code).toBe('idempotency_in_progress');
    expect(originalError.options.retryable).toBe(true);
    expect(ledger.status()).toBe('completed');
    expect(aws.remove).toHaveBeenCalledTimes(1);
    expect(aws.remove).toHaveBeenCalledWith([originalParameter]);
    expect(aws.parameters.has(originalParameter)).toBe(false);
    expect(aws.parameters.has(takeoverParameter)).toBe(true);

    const retry = await environmentHandlers['POST /v1/environments'](
      raceContext('environments', 'race-key', awsEnvironmentBody)
    );
    expect(retry.status).toBe(201);
    expect(retry.headers.get('idempotent-replayed')).toBe('true');
    expect(retry.headers.get('location')).toBe(`/v1/environments/${originalId}`);
    expect(await retry.json()).toEqual({ id: originalId });
  });

  it('keeps a genuine environment duplicate conflict and fails the claim', async () => {
    const complete = vi.fn().mockResolvedValue(undefined);
    const fail = vi.fn().mockResolvedValue(undefined);
    claimIdempotency.mockResolvedValue({
      kind: 'fresh',
      resourceId: environmentResponse.id,
      isNew: false,
      complete,
      fail,
    });
    profile.readEnvironmentReference.mockResolvedValue(null);
    profile.createEnvironment.mockReset();
    profile.createEnvironment.mockRejectedValue(uniqueKeyError());

    const error = await failure(
      environmentHandlers['POST /v1/environments'](raceContext('environments'))
    );
    expect(error.status).toBe(409);
    expect(error.code).toBe('environment_exists');
    expect(complete).not.toHaveBeenCalled();
    expect(fail).toHaveBeenCalledTimes(1);
  });

  it('rejects post-unique-violation recovery when the resolved owner id differs', async () => {
    const complete = vi.fn().mockResolvedValue(undefined);
    const fail = vi.fn().mockResolvedValue(undefined);
    claimIdempotency.mockResolvedValue({
      kind: 'fresh',
      resourceId: environmentReference.environmentId,
      isNew: false,
      complete,
      fail,
    });
    profile.readEnvironmentReference.mockResolvedValueOnce(null).mockResolvedValueOnce({
      ...environmentReference,
      owner: { type: 'user', id: 'user-2' },
    });
    profile.createEnvironment.mockReset();
    profile.createEnvironment.mockRejectedValue(uniqueKeyError());

    const error = await failure(
      environmentHandlers['POST /v1/environments'](raceContext('environments'))
    );
    expect(error.status).toBe(409);
    expect(error.code).toBe('environment_exists');
    expect(complete).not.toHaveBeenCalled();
    expect(fail).toHaveBeenCalledTimes(1);
  });

  it('rejects post-unique-violation recovery when the resolved owner type differs', async () => {
    const complete = vi.fn().mockResolvedValue(undefined);
    const fail = vi.fn().mockResolvedValue(undefined);
    claimIdempotency.mockResolvedValue({
      kind: 'fresh',
      resourceId: environmentReference.environmentId,
      isNew: false,
      complete,
      fail,
    });
    profile.readEnvironmentReference.mockResolvedValueOnce(null).mockResolvedValueOnce({
      ...environmentReference,
      owner: { type: 'organization', id: 'user-1' },
    });
    profile.createEnvironment.mockReset();
    profile.createEnvironment.mockRejectedValue(uniqueKeyError());

    const error = await failure(
      environmentHandlers['POST /v1/environments'](raceContext('environments'))
    );
    expect(error.status).toBe(409);
    expect(error.code).toBe('environment_exists');
    expect(complete).not.toHaveBeenCalled();
    expect(fail).toHaveBeenCalledTimes(1);
  });

  it('propagates a database error from post-unique-violation recovery without completing the claim', async () => {
    const complete = vi.fn().mockResolvedValue(undefined);
    const fail = vi.fn().mockResolvedValue(undefined);
    claimIdempotency.mockResolvedValue({
      kind: 'fresh',
      resourceId: environmentReference.environmentId,
      isNew: false,
      complete,
      fail,
    });
    profile.readEnvironmentReference
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error('database unavailable'));
    profile.createEnvironment.mockReset();
    profile.createEnvironment.mockRejectedValue(uniqueKeyError());

    await expect(
      environmentHandlers['POST /v1/environments'](raceContext('environments'))
    ).rejects.toThrow('database unavailable');
    expect(complete).not.toHaveBeenCalled();
    expect(fail).toHaveBeenCalledTimes(1);
  });

  it('recovers a takeover profile create when the original commits after the pre-insert check', async () => {
    const { ledger, originalGate, takeoverGate, originalStarted, takeoverStarted } =
      setupProfileRace();

    const original = profileHandlers['POST /v1/profiles'](raceContext('profiles'));
    const originalId = await originalStarted.promise;
    const takeover = profileHandlers['POST /v1/profiles'](raceContext('profiles'));
    const takeoverId = await takeoverStarted.promise;
    expect(takeoverId).toBe(originalId);

    originalGate.resolve(undefined);
    const originalError = await failure(original);
    expect(originalError.status).toBe(409);
    expect(originalError.code).toBe('idempotency_in_progress');
    expect(originalError.options.retryable).toBe(true);

    takeoverGate.resolve(undefined);
    const response = await takeover;
    expect(response.status).toBe(201);
    expect(response.headers.get('location')).toBe(`/v1/profiles/${originalId}`);
    expect(await response.json()).toEqual({ id: originalId });
    expect(ledger.status()).toBe('completed');
    expect(ledger.settlesForToken(ledger.takeoverToken())).toEqual(['completed']);

    const retry = await profileHandlers['POST /v1/profiles'](raceContext('profiles'));
    expect(retry.status).toBe(201);
    expect(retry.headers.get('idempotent-replayed')).toBe('true');
    expect(retry.headers.get('location')).toBe(`/v1/profiles/${originalId}`);
    expect(await retry.json()).toEqual({ id: originalId });
  });

  it('returns retryable in-progress for a stale profile attempt after takeover commits', async () => {
    const { ledger, originalGate, takeoverGate, originalStarted, takeoverStarted } =
      setupProfileRace();

    const original = profileHandlers['POST /v1/profiles'](raceContext('profiles'));
    const originalId = await originalStarted.promise;
    const takeover = profileHandlers['POST /v1/profiles'](raceContext('profiles'));
    const takeoverId = await takeoverStarted.promise;
    expect(takeoverId).toBe(originalId);

    takeoverGate.resolve(undefined);
    const response = await takeover;
    expect(response.status).toBe(201);
    expect(response.headers.get('location')).toBe(`/v1/profiles/${originalId}`);
    expect(await response.json()).toEqual({ id: originalId });
    expect(ledger.status()).toBe('completed');
    expect(ledger.settlesForToken(ledger.takeoverToken())).toEqual(['completed']);

    originalGate.resolve(undefined);
    const originalError = await failure(original);
    expect(originalError.status).toBe(409);
    expect(originalError.code).toBe('idempotency_in_progress');
    expect(originalError.options.retryable).toBe(true);
    expect(ledger.status()).toBe('completed');

    const retry = await profileHandlers['POST /v1/profiles'](raceContext('profiles'));
    expect(retry.status).toBe(201);
    expect(retry.headers.get('idempotent-replayed')).toBe('true');
    expect(retry.headers.get('location')).toBe(`/v1/profiles/${originalId}`);
    expect(await retry.json()).toEqual({ id: originalId });
  });

  it('recovers a takeover profile create refused at the owner profile cap', async () => {
    const { ledger, originalGate, takeoverGate, originalStarted, takeoverStarted } =
      setupProfileRace({ remainingSlots: 1 });

    const original = profileHandlers['POST /v1/profiles'](raceContext('profiles'));
    const originalId = await originalStarted.promise;
    const takeover = profileHandlers['POST /v1/profiles'](raceContext('profiles'));
    const takeoverId = await takeoverStarted.promise;
    expect(takeoverId).toBe(originalId);

    originalGate.resolve(undefined);
    const originalError = await failure(original);
    expect(originalError.status).toBe(409);
    expect(originalError.code).toBe('idempotency_in_progress');
    expect(originalError.options.retryable).toBe(true);

    takeoverGate.resolve(undefined);
    const response = await takeover;
    expect(response.status).toBe(201);
    expect(response.headers.get('location')).toBe(`/v1/profiles/${originalId}`);
    expect(await response.json()).toEqual({ id: originalId });
    expect(ledger.status()).toBe('completed');
    expect(ledger.settlesForToken(ledger.takeoverToken())).toEqual(['completed']);

    const retry = await profileHandlers['POST /v1/profiles'](raceContext('profiles'));
    expect(retry.status).toBe(201);
    expect(retry.headers.get('idempotent-replayed')).toBe('true');
    expect(retry.headers.get('location')).toBe(`/v1/profiles/${originalId}`);
    expect(await retry.json()).toEqual({ id: originalId });
  });

  it('returns retryable in-progress for a stale profile attempt after takeover fills the owner cap', async () => {
    const { ledger, originalGate, takeoverGate, originalStarted, takeoverStarted } =
      setupProfileRace({ remainingSlots: 1 });

    const original = profileHandlers['POST /v1/profiles'](raceContext('profiles'));
    const originalId = await originalStarted.promise;
    const takeover = profileHandlers['POST /v1/profiles'](raceContext('profiles'));
    const takeoverId = await takeoverStarted.promise;
    expect(takeoverId).toBe(originalId);

    takeoverGate.resolve(undefined);
    const response = await takeover;
    expect(response.status).toBe(201);
    expect(response.headers.get('location')).toBe(`/v1/profiles/${originalId}`);
    expect(await response.json()).toEqual({ id: originalId });
    expect(ledger.status()).toBe('completed');
    expect(ledger.settlesForToken(ledger.takeoverToken())).toEqual(['completed']);

    originalGate.resolve(undefined);
    const originalError = await failure(original);
    expect(originalError.status).toBe(409);
    expect(originalError.code).toBe('idempotency_in_progress');
    expect(originalError.options.retryable).toBe(true);
    expect(ledger.status()).toBe('completed');

    const retry = await profileHandlers['POST /v1/profiles'](raceContext('profiles'));
    expect(retry.status).toBe(201);
    expect(retry.headers.get('idempotent-replayed')).toBe('true');
    expect(retry.headers.get('location')).toBe(`/v1/profiles/${originalId}`);
    expect(await retry.json()).toEqual({ id: originalId });
  });

  it('propagates a database error from post-unique-violation profile recovery without completing the claim', async () => {
    const complete = vi.fn().mockResolvedValue(undefined);
    const fail = vi.fn().mockResolvedValue(undefined);
    claimIdempotency.mockResolvedValue({
      kind: 'fresh',
      resourceId: profileResponse.id,
      isNew: false,
      complete,
      fail,
    });
    profile.profileExistsForOwner
      .mockResolvedValueOnce(false)
      .mockRejectedValueOnce(new Error('database unavailable'));
    profile.createProfileWithContent.mockReset();
    profile.createProfileWithContent.mockRejectedValue(uniqueKeyError());

    await expect(profileHandlers['POST /v1/profiles'](raceContext('profiles'))).rejects.toThrow(
      'database unavailable'
    );
    expect(profile.profileExistsForOwner).toHaveBeenCalledTimes(2);
    expect(profile.createProfileWithContent).toHaveBeenCalledTimes(1);
    expect(complete).not.toHaveBeenCalled();
    expect(fail).toHaveBeenCalledTimes(1);
  });

  it('propagates a database error from post-precondition-failed profile recovery without completing the claim', async () => {
    const complete = vi.fn().mockResolvedValue(undefined);
    const fail = vi.fn().mockResolvedValue(undefined);
    claimIdempotency.mockResolvedValue({
      kind: 'fresh',
      resourceId: profileResponse.id,
      isNew: false,
      complete,
      fail,
    });
    profile.profileExistsForOwner
      .mockResolvedValueOnce(false)
      .mockRejectedValueOnce(new Error('database unavailable'));
    profile.createProfileWithContent.mockReset();
    profile.createProfileWithContent.mockRejectedValue(
      new TRPCError({ code: 'PRECONDITION_FAILED', message: 'Profile limit reached' })
    );

    await expect(profileHandlers['POST /v1/profiles'](raceContext('profiles'))).rejects.toThrow(
      'database unavailable'
    );
    expect(profile.profileExistsForOwner).toHaveBeenCalledTimes(2);
    expect(profile.createProfileWithContent).toHaveBeenCalledTimes(1);
    expect(complete).not.toHaveBeenCalled();
    expect(fail).toHaveBeenCalledTimes(1);
  });

  it('keeps a genuine profile duplicate conflict and fails the claim', async () => {
    const complete = vi.fn().mockResolvedValue(undefined);
    const fail = vi.fn().mockResolvedValue(undefined);
    claimIdempotency.mockResolvedValue({
      kind: 'fresh',
      resourceId: profileResponse.id,
      isNew: false,
      complete,
      fail,
    });
    profile.profileExistsForOwner.mockResolvedValue(false);
    profile.createProfileWithContent.mockReset();
    profile.createProfileWithContent.mockRejectedValue(
      Object.assign(new Error('duplicate key'), { code: '23505' })
    );

    const error = await failure(profileHandlers['POST /v1/profiles'](raceContext('profiles')));
    expect(error.status).toBe(409);
    expect(error.code).toBe('profile_exists');
    expect(complete).not.toHaveBeenCalled();
    expect(fail).toHaveBeenCalledTimes(1);
  });

  it('keeps a genuine profile cap refusal and fails the claim', async () => {
    const complete = vi.fn().mockResolvedValue(undefined);
    const fail = vi.fn().mockResolvedValue(undefined);
    claimIdempotency.mockResolvedValue({
      kind: 'fresh',
      resourceId: profileResponse.id,
      isNew: false,
      complete,
      fail,
    });
    profile.profileExistsForOwner.mockResolvedValue(false);
    profile.createProfileWithContent.mockReset();
    profile.createProfileWithContent.mockRejectedValue(
      new TRPCError({ code: 'PRECONDITION_FAILED', message: 'Profile limit reached' })
    );

    const error = await failure(profileHandlers['POST /v1/profiles'](raceContext('profiles')));
    expect(error.status).toBe(409);
    expect(error.code).toBe('precondition_failed');
    expect(complete).not.toHaveBeenCalled();
    expect(fail).toHaveBeenCalledTimes(1);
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
  });

  it('refuses a non-UUID profile id before the database', async () => {
    const error = await failure(
      profileHandlers['GET /v1/profiles/:id'](
        context('https://x.test/v1/profiles/not-a-uuid', { id: 'not-a-uuid' }, organization)
      )
    );
    expect(error.status).toBe(404);
    expect(profile.profileExistsForOwner).not.toHaveBeenCalled();
    expect(profile.getProfile).not.toHaveBeenCalled();
    expect(access).not.toHaveBeenCalled();
  });

  it('normalizes a missing profile update to 404', async () => {
    profile.updateProfile.mockRejectedValue(notFoundError());
    const error = await failure(
      profileHandlers['PATCH /v1/profiles/:id'](
        context(
          `https://x.test/v1/profiles/${profileResponse.id}`,
          { id: profileResponse.id },
          personal,
          { name: 'renamed' }
        )
      )
    );
    expect(error.status).toBe(404);
    expect(error.code).toBe('not_found');
    expect(error.message).toBe('No such profile');
    expect(profile.verifyProfileOwnership).not.toHaveBeenCalled();
    expect(profile.profileExistsForOwner).not.toHaveBeenCalled();
  });

  it('maps a duplicate profile rename to 409', async () => {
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
