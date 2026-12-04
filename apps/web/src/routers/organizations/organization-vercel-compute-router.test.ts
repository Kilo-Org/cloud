import { GET as getPersonalEnrollment } from '@/app/api/internal/byoc/vercel-credentials/user/[userId]/route';
import { GET as getOrganizationEnrollment } from '@/app/api/internal/byoc/vercel-credentials/organization/[organizationId]/route';
import {
  decodeVercelConnection,
  vercelConnectionUpdate,
  vercelSetupStepSchema,
} from '@/lib/byoc/vercel-connection';
import { NextRequest } from 'next/server';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import {
  GET as getInternalCredential,
  PATCH as updateInternalCredential,
} from '@/app/api/internal/byoc/vercel-credentials/[credentialId]/route';
jest.mock('@/lib/cloud-agent-next/cloud-agent-internal-api', () => ({
  cleanupVercelSnapshotBuild: jest.fn(),
  getVercelComputeEnrollment: jest.fn(),
  getVercelComputeEnrollmentForUser: jest.fn(),
  getVercelRuntimeIdentity: jest.fn(),
  startVercelSnapshotBuild: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/config.server', () => {
  const actual = jest.requireActual<typeof ConfigServerModule>(
    '@kilocode/web-shared/lib/config.server'
  );
  const { generateKeyPairSync } = jest.requireActual<typeof NodeCryptoModule>('node:crypto');
  const { publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return { ...actual, AGENT_ENV_VARS_PUBLIC_KEY: Buffer.from(publicKey).toString('base64') };
});

import type * as NodeCryptoModule from 'node:crypto';
import type * as ConfigServerModule from '@kilocode/web-shared/lib/config.server';
import { TRPCError } from '@trpc/server';
import { and, eq, or } from 'drizzle-orm';
import {
  organization_memberships,
  byoc_connections,
  organizations,
  type User,
} from '@kilocode/db/schema';
import {
  cleanupVercelSnapshotBuild,
  getVercelComputeEnrollment,
  getVercelComputeEnrollmentForUser,
  getVercelRuntimeIdentity,
  startVercelSnapshotBuild,
} from '@/lib/cloud-agent-next/cloud-agent-internal-api';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { createCallerFactory } from '@kilocode/web-shared/lib/trpc/init';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createSessionCallerForUser } from '@/routers/test-utils';
import {
  organizationVercelComputeRouter,
  personalVercelComputeRouter,
} from './organization-vercel-compute-router';

const internalApiSecret = getEnvVariable('INTERNAL_API_SECRET');

const TOKEN = 'vercel-router-test-token-do-not-expose';
const PROVIDER_DETAIL = 'private-provider-response-detail';
const TEAM = { id: 'team_test', slug: 'test-team', name: 'Test Team' };
const PROJECT = { id: 'prj_test', name: 'test-project', accountId: TEAM.id };
const organizationId = crypto.randomUUID();
const setupInput = { organizationId, token: TOKEN, teamId: TEAM.id, projectId: PROJECT.id };
const providerProcedures = ['discoverTeams', 'discoverProjects', 'add'] as const;
const createCaller = createCallerFactory(organizationVercelComputeRouter);
const createPersonalCaller = createCallerFactory(personalVercelComputeRouter);
const mockEnrollment = jest.mocked(getVercelComputeEnrollment);
const mockPersonalEnrollment = jest.mocked(getVercelComputeEnrollmentForUser);
const mockStartBuild = jest.mocked(startVercelSnapshotBuild);
const mockCleanupBuild = jest.mocked(cleanupVercelSnapshotBuild);
const mockRuntimeIdentity = jest.mocked(getVercelRuntimeIdentity);

let owner: User;
let organizationAdmin: User;
let billingManager: User;
let member: User;
let outsider: User;
let personalUser: User;
let fetchMock: jest.SpiedFunction<typeof fetch>;

beforeAll(async () => {
  owner = await insertTestUser();
  organizationAdmin = await insertTestUser();
  billingManager = await insertTestUser();
  member = await insertTestUser();
  outsider = await insertTestUser();
  personalUser = await insertTestUser();
  await db.insert(organizations).values({ id: organizationId, name: 'Vercel Discovery Test' });
  await db.insert(organization_memberships).values([
    { organization_id: organizationId, kilo_user_id: owner.id, role: 'owner' },
    { organization_id: organizationId, kilo_user_id: organizationAdmin.id, role: 'admin' },
    { organization_id: organizationId, kilo_user_id: billingManager.id, role: 'billing_manager' },
    { organization_id: organizationId, kilo_user_id: member.id, role: 'member' },
  ]);
});

beforeEach(async () => {
  await db
    .delete(byoc_connections)
    .where(
      or(
        eq(byoc_connections.organization_id, organizationId),
        eq(byoc_connections.user_id, personalUser.id)
      )
    );
  jest.resetAllMocks();
  mockEnrollment.mockResolvedValue(true);
  mockPersonalEnrollment.mockResolvedValue(true);
  mockStartBuild.mockResolvedValue(undefined);
  mockCleanupBuild.mockResolvedValue(undefined);
  mockRuntimeIdentity.mockRejectedValue(new Error('runtime identity unused'));
  fetchMock = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected request'));
});

afterEach(() => {
  jest.restoreAllMocks();
});

function mockTeamDiscovery() {
  fetchMock.mockResolvedValueOnce(
    Response.json({
      teams: [{ ...TEAM, token: TOKEN, billing: { secret: PROVIDER_DETAIL } }],
      pagination: { count: 1, next: null, prev: null },
    })
  );
}

function mockProjectDiscovery() {
  fetchMock.mockResolvedValueOnce(Response.json(TEAM)).mockResolvedValueOnce(
    Response.json({
      projects: [{ ...PROJECT, env: [{ value: TOKEN }], secret: PROVIDER_DETAIL }],
      pagination: { count: 1, next: null, prev: null },
    })
  );
}

function mockSelectionValidation(project = PROJECT) {
  fetchMock
    .mockResolvedValueOnce(Response.json(TEAM))
    .mockResolvedValueOnce(Response.json(project));
}

async function getCredential() {
  const row = await db.query.byoc_connections.findFirst({
    where: and(
      eq(byoc_connections.provider, 'vercel'),
      eq(byoc_connections.organization_id, organizationId)
    ),
  });
  return row ? decodeVercelConnection(row) : undefined;
}

async function getPersonalCredential() {
  const row = await db.query.byoc_connections.findFirst({
    where: and(
      eq(byoc_connections.provider, 'vercel'),
      eq(byoc_connections.user_id, personalUser.id)
    ),
  });
  return row ? decodeVercelConnection(row) : undefined;
}

async function expectNoSetup() {
  expect(await getCredential()).toBeUndefined();
  expect(mockStartBuild).not.toHaveBeenCalled();
  expect(mockCleanupBuild).not.toHaveBeenCalled();
}

async function expectNoPersonalSetup() {
  expect(await getPersonalCredential()).toBeUndefined();
  expect(mockStartBuild).not.toHaveBeenCalled();
  expect(mockCleanupBuild).not.toHaveBeenCalled();
}

async function expectSanitizedError(result: Promise<unknown>, code: TRPCError['code']) {
  const error: unknown = await result.catch((error: unknown) => error);
  expect(error).toBeInstanceOf(TRPCError);
  if (!(error instanceof TRPCError)) throw new Error('Expected a TRPCError');
  expect(error.code).toBe(code);
  expect(error.cause).toBeUndefined();
  const serialized = JSON.stringify(error, Object.getOwnPropertyNames(error));
  expect(serialized).not.toContain(TOKEN);
  expect(serialized).not.toContain(PROVIDER_DETAIL);
}

describe('Vercel discovery authorization', () => {
  it('allows owners and organization admins to discover safe metadata without creating setup rows', async () => {
    for (const user of [owner, organizationAdmin]) {
      const caller = createCaller({ user });
      mockTeamDiscovery();
      await expect(caller.discoverTeams({ organizationId, token: TOKEN })).resolves.toEqual([TEAM]);
      mockProjectDiscovery();
      await expect(
        caller.discoverProjects({ organizationId, token: TOKEN, teamId: TEAM.id })
      ).resolves.toEqual([
        { id: PROJECT.id, name: PROJECT.name, slug: PROJECT.name, teamId: TEAM.id },
      ]);
      await expect(caller.getStatus({ organizationId })).resolves.toBeNull();
    }
    await expectNoSetup();
  });

  it('accepts a project-scoped token and preserves the missing team slug', async () => {
    const caller = createCaller({ user: owner });
    fetchMock
      .mockResolvedValueOnce(Response.json({ error: TOKEN }, { status: 403 }))
      .mockResolvedValueOnce(Response.json(PROJECT));

    const status = await caller.add(setupInput);
    const credential = await getCredential();

    expect(status).toMatchObject({
      teamId: TEAM.id,
      projectId: PROJECT.id,
      teamSlug: null,
      projectSlug: PROJECT.name,
    });
    expect(credential).toMatchObject({
      token_scope: 'project',
      team_id: TEAM.id,
      project_id: PROJECT.id,
      team_slug: null,
    });
    expect(mockStartBuild).toHaveBeenCalledTimes(1);
  });

  it('rejects billing managers, members, and nonmembers before checking enrollment or Vercel', async () => {
    for (const user of [billingManager, member, outsider]) {
      const caller = createCaller({ user });
      for (const procedure of providerProcedures) {
        await expectSanitizedError(caller[procedure](setupInput), 'UNAUTHORIZED');
      }
    }
    expect(mockEnrollment).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    await expectNoSetup();
  });

  it.each(providerProcedures)(
    'requires BYOC enrollment before %s makes a provider request',
    async procedure => {
      mockEnrollment.mockResolvedValue(false);
      const caller = createCaller({ user: owner });

      await expectSanitizedError(caller[procedure](setupInput), 'FORBIDDEN');

      expect(mockEnrollment).toHaveBeenCalledWith(organizationId);
      expect(fetchMock).not.toHaveBeenCalled();
      await expectNoSetup();
    }
  );

  it.each(providerProcedures)(
    'fails closed and sanitizes unavailable enrollment for %s',
    async procedure => {
      mockEnrollment.mockRejectedValue(new Error(`${TOKEN} ${PROVIDER_DETAIL}`));
      const caller = createCaller({ user: owner });

      await expectSanitizedError(caller[procedure](setupInput), 'SERVICE_UNAVAILABLE');

      expect(fetchMock).not.toHaveBeenCalled();
      await expectNoSetup();
    }
  );

  it.each(['', '   ', 'x'.repeat(4097)])(
    'rejects an empty or oversized token before provider requests',
    async token => {
      const caller = createCaller({ user: owner });
      for (const procedure of providerProcedures) {
        await expect(caller[procedure]({ ...setupInput, token })).rejects.toMatchObject({
          code: 'BAD_REQUEST',
        });
      }
      expect(mockEnrollment).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
      await expectNoSetup();
    }
  );

  it('uses the same normalized token during discovery and setup', async () => {
    const caller = createCaller({ user: owner });
    mockTeamDiscovery();
    await caller.discoverTeams({ organizationId, token: ` ${TOKEN}\n` });
    mockSelectionValidation();
    await caller.add({ ...setupInput, token: ` ${TOKEN}\n` });

    for (const [, options] of fetchMock.mock.calls) {
      expect(options?.headers).toMatchObject({ Authorization: `Bearer ${TOKEN}` });
    }
  });
});

// Storing and removing the organization's Vercel token need a real owner or
// admin membership. A platform admin on a browser session, with support access
// off, still reads the status through the guarded staff path.
describe('Vercel credential writes by a platform admin without a membership', () => {
  const previousSupport = process.env.SUPPORT_ACCESS_ENABLED;

  beforeAll(() => {
    delete process.env.SUPPORT_ACCESS_ENABLED;
  });

  afterAll(() => {
    if (previousSupport === undefined) delete process.env.SUPPORT_ACCESS_ENABLED;
    else process.env.SUPPORT_ACCESS_ENABLED = previousSupport;
  });

  it('refuses add and remove and keeps the owner credential and flow', async () => {
    const staff = await insertTestUser({ is_admin: true });
    const staffCaller = (await createSessionCallerForUser(staff.id)).organizations.vercelCompute;
    const ownerCaller = createCaller({ user: owner });
    const nonMember = {
      code: 'UNAUTHORIZED',
      message: 'You do not have access to this organization',
    };

    // The guarded staff path admits this caller for a read.
    await expect(staffCaller.getStatus({ organizationId })).resolves.toBeNull();

    await expect(staffCaller.add(setupInput)).rejects.toMatchObject(nonMember);
    expect(mockEnrollment).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    await expectNoSetup();

    mockSelectionValidation();
    const added = await ownerCaller.add(setupInput);

    await expect(staffCaller.remove({ organizationId })).rejects.toMatchObject(nonMember);
    expect(await getCredential()).toMatchObject({ id: added.credentialId });
    expect(mockCleanupBuild).not.toHaveBeenCalled();

    await expect(ownerCaller.remove({ organizationId })).resolves.toEqual({ success: true });
    expect(await getCredential()).toBeUndefined();
  });
});

describe('Personal Vercel compute authorization', () => {
  it('allows an enrolled personal user to add a credential and starts the snapshot with userId', async () => {
    const caller = createPersonalCaller({ user: personalUser });
    mockSelectionValidation();

    const status = await caller.add({ token: TOKEN, teamId: TEAM.id, projectId: PROJECT.id });
    const credential = await getPersonalCredential();

    expect(status).toMatchObject({
      userId: personalUser.id,
      teamId: TEAM.id,
      projectId: PROJECT.id,
      setupStatus: 'pending',
      setupStep: 'validating_access',
    });
    expect(status).not.toHaveProperty('organizationId');
    expect(credential).toMatchObject({
      user_id: personalUser.id,
      organization_id: null,
    });
    expect(mockPersonalEnrollment).toHaveBeenCalledWith(personalUser.id);
    expect(mockStartBuild).toHaveBeenCalledWith({
      userId: personalUser.id,
      credentialId: status.credentialId,
      buildGeneration: status.buildGeneration,
    });
  });

  it('hides and rejects setup for an unenrolled personal user without a credential', async () => {
    mockPersonalEnrollment.mockResolvedValue(false);
    const caller = createPersonalCaller({ user: personalUser });

    await expect(caller.getEnrollment()).resolves.toEqual({ enrolled: false });
    await expectSanitizedError(
      caller.add({ token: TOKEN, teamId: TEAM.id, projectId: PROJECT.id }),
      'FORBIDDEN'
    );
    expect(fetchMock).not.toHaveBeenCalled();
    await expectNoPersonalSetup();
  });

  it('keeps an unenrolled personal credential visible and allows removal', async () => {
    const caller = createPersonalCaller({ user: personalUser });
    mockSelectionValidation();
    const added = await caller.add({ token: TOKEN, teamId: TEAM.id, projectId: PROJECT.id });
    mockStartBuild.mockClear();
    mockCleanupBuild.mockClear();
    mockPersonalEnrollment.mockResolvedValue(false);

    await expect(caller.getStatus()).resolves.toMatchObject({ userId: personalUser.id });
    await expectSanitizedError(
      caller.add({ token: TOKEN, teamId: TEAM.id, projectId: PROJECT.id }),
      'FORBIDDEN'
    );
    await expect(caller.remove({})).resolves.toEqual({ success: true });
    expect(mockCleanupBuild).toHaveBeenCalledWith({
      userId: personalUser.id,
      credentialId: added.credentialId,
      buildGeneration: added.buildGeneration,
    });
    await expect(caller.getStatus()).resolves.toBeNull();
  });

  it('does not expose a personal credential through the organization path', async () => {
    const personalCaller = createPersonalCaller({ user: personalUser });
    mockSelectionValidation();
    await personalCaller.add({ token: TOKEN, teamId: TEAM.id, projectId: PROJECT.id });

    await expect(createCaller({ user: owner }).getStatus({ organizationId })).resolves.toBeNull();
  });
});

describe('Vercel discovery errors', () => {
  it.each([
    [401, 'UNAUTHORIZED'],
    [403, 'FORBIDDEN'],
    [404, 'NOT_FOUND'],
    [429, 'TOO_MANY_REQUESTS'],
    [503, 'SERVICE_UNAVAILABLE'],
  ] as const)('maps provider HTTP %s to sanitized application errors', async (status, code) => {
    const caller = createCaller({ user: owner });
    fetchMock.mockImplementation(async () =>
      Response.json({ error: { message: `${TOKEN} ${PROVIDER_DETAIL}` } }, { status })
    );

    for (const procedure of providerProcedures) {
      await expectSanitizedError(caller[procedure](setupInput), code);
    }

    await expect(caller.getStatus({ organizationId })).resolves.toBeNull();
    await expectNoSetup();
  });

  it('rejects malformed provider responses without returning their contents or starting setup', async () => {
    const caller = createCaller({ user: owner });
    fetchMock.mockImplementation(async () =>
      Response.json({ token: TOKEN, private: PROVIDER_DETAIL })
    );

    for (const procedure of providerProcedures) {
      await expectSanitizedError(caller[procedure](setupInput), 'BAD_GATEWAY');
    }
    await expectNoSetup();
  });

  it('does not expose network errors or their causes', async () => {
    const caller = createCaller({ user: owner });
    fetchMock.mockRejectedValue(new Error(TOKEN, { cause: { secret: PROVIDER_DETAIL } }));

    await expectSanitizedError(caller.discoverTeams(setupInput), 'SERVICE_UNAVAILABLE');
    await expectNoSetup();
  });
});

describe('Vercel setup validation', () => {
  it('validates the selected team and project before storing an encrypted credential and starting setup', async () => {
    const caller = createCaller({ user: owner });
    fetchMock.mockImplementation(async url => {
      expect(await getCredential()).toBeUndefined();
      expect(mockStartBuild).not.toHaveBeenCalled();
      return Response.json(String(url).includes('/v2/teams/') ? TEAM : PROJECT);
    });

    const status = await caller.add(setupInput);
    const credential = await getCredential();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(status).toMatchObject({
      organizationId,
      teamId: TEAM.id,
      projectId: PROJECT.id,
      setupStatus: 'pending',
      setupStep: 'validating_access',
    });
    expect(credential).toMatchObject({
      id: status.credentialId,
      organization_id: organizationId,
      team_id: TEAM.id,
      project_id: PROJECT.id,
      setup_status: 'pending',
      token_encrypted: {
        scheme: 'byoc-vercel-credential-rsa-aes-256-gcm',
        keyId: 'agent-env-vars-v1',
      },
    });
    expect(JSON.stringify(credential)).not.toContain(TOKEN);
    expect(mockStartBuild).toHaveBeenCalledWith({
      organizationId,
      credentialId: status.credentialId,
      buildGeneration: status.buildGeneration,
    });
    const savedStatus = await caller.getStatus({ organizationId });
    expect(savedStatus).toEqual(status);
    expect(savedStatus).not.toHaveProperty('token');
    expect(savedStatus).not.toHaveProperty('token_encrypted');
    expect(JSON.stringify(savedStatus)).not.toContain(TOKEN);
  });

  it('revalidates a changed token after successful discovery without persisting it', async () => {
    const caller = createCaller({ user: owner });
    mockTeamDiscovery();
    mockProjectDiscovery();
    await caller.discoverTeams(setupInput);
    await caller.discoverProjects(setupInput);
    fetchMock.mockResolvedValueOnce(Response.json({ error: TOKEN }, { status: 401 }));

    await expectSanitizedError(
      caller.add({ ...setupInput, token: 'changed-invalid-token' }),
      'UNAUTHORIZED'
    );

    expect(fetchMock).toHaveBeenLastCalledWith(
      `https://api.vercel.com/v2/teams/${TEAM.id}`,
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer changed-invalid-token' }),
      })
    );
    await expectNoSetup();
  });

  it('rejects a personally owned project before storing a credential or starting setup', async () => {
    const caller = createCaller({ user: owner });
    const accountId = 'user_personal';
    fetchMock
      .mockResolvedValueOnce(Response.json({ error: TOKEN }, { status: 403 }))
      .mockResolvedValueOnce(Response.json({ ...PROJECT, accountId }));

    await expectSanitizedError(caller.add({ ...setupInput, teamId: accountId }), 'FORBIDDEN');
    await expectNoSetup();
  });

  it.each([
    { teamId: 'team_other', projectId: PROJECT.id },
    { teamId: TEAM.id, projectId: 'prj_other' },
  ])('rejects a tampered selection $teamId/$projectId', async selection => {
    const caller = createCaller({ user: owner });
    mockSelectionValidation();

    await expectSanitizedError(caller.add({ ...setupInput, ...selection }), 'FORBIDDEN');
    await expectNoSetup();
  });

  it('rejects a project that moved to another team after discovery', async () => {
    const caller = createCaller({ user: owner });
    mockProjectDiscovery();
    await caller.discoverProjects(setupInput);
    mockSelectionValidation({ ...PROJECT, accountId: 'team_other' });

    await expectSanitizedError(caller.add(setupInput), 'FORBIDDEN');
    await expectNoSetup();
  });

  it('rejects a project that was deleted after discovery', async () => {
    const caller = createCaller({ user: owner });
    mockProjectDiscovery();
    await caller.discoverProjects(setupInput);
    fetchMock
      .mockResolvedValueOnce(Response.json(TEAM))
      .mockResolvedValueOnce(Response.json({ error: TOKEN }, { status: 404 }));

    await expectSanitizedError(caller.add(setupInput), 'NOT_FOUND');
    await expectNoSetup();
  });

  it('keeps discovery read-only when credentials already exist and preserves the unique-organization guard', async () => {
    const caller = createCaller({ user: owner });
    mockSelectionValidation();
    await caller.add(setupInput);
    const existing = await getCredential();
    mockStartBuild.mockClear();
    mockTeamDiscovery();
    mockProjectDiscovery();

    await caller.discoverTeams(setupInput);
    await caller.discoverProjects(setupInput);
    expect(await getCredential()).toEqual(existing);
    expect(mockStartBuild).not.toHaveBeenCalled();

    fetchMock.mockClear();
    await expectSanitizedError(caller.add(setupInput), 'CONFLICT');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await getCredential()).toEqual(existing);
  });

  it('reports a racing unique owner insert as a conflict', async () => {
    const caller = createCaller({ user: owner });
    mockSelectionValidation();
    await caller.add(setupInput);
    const current = await getCredential();
    mockStartBuild.mockClear();
    const lookup = jest
      .spyOn(db.query.byoc_connections, 'findFirst')
      .mockResolvedValueOnce(undefined);
    try {
      mockSelectionValidation();
      await expectSanitizedError(caller.add(setupInput), 'CONFLICT');
      expect(await getCredential()).toEqual(current);
      expect(mockStartBuild).not.toHaveBeenCalled();
    } finally {
      lookup.mockRestore();
    }
  });

  it('reports other insert failures as retryable unavailability', async () => {
    const caller = createCaller({ user: owner });
    mockSelectionValidation();
    const insert = jest.spyOn(db, 'insert').mockImplementationOnce(() => {
      throw new Error(`${TOKEN} ${PROVIDER_DETAIL}`);
    });
    try {
      await expectSanitizedError(caller.add(setupInput), 'SERVICE_UNAVAILABLE');
      await expectNoSetup();
    } finally {
      insert.mockRestore();
    }
  });

  it.each(['pending', 'building'] as const)(
    'rejects setup retry while setup is %s',
    async status => {
      const caller = createCaller({ user: owner });
      mockSelectionValidation();
      await caller.add(setupInput);
      await db
        .update(byoc_connections)
        .set(vercelConnectionUpdate({ setup_status: status }))
        .where(eq(byoc_connections.organization_id, organizationId));
      const before = await getCredential();
      mockStartBuild.mockClear();

      await expectSanitizedError(caller.retrySetup({ organizationId }), 'PRECONDITION_FAILED');
      expect(await getCredential()).toEqual(before);
      expect(mockCleanupBuild).not.toHaveBeenCalled();
      expect(mockStartBuild).not.toHaveBeenCalled();
    }
  );

  it('preserves failed setup, retry, and unenrolled removal without exposing the token', async () => {
    const caller = createCaller({ user: owner });
    mockSelectionValidation();
    mockStartBuild.mockRejectedValueOnce(new Error(`${TOKEN} ${PROVIDER_DETAIL}`));

    await expect(caller.add(setupInput)).rejects.toMatchObject({
      message: 'Cloud Agent snapshot build could not be started',
    });
    const failed = await caller.getStatus({ organizationId });
    expect(failed).toMatchObject({ setupStatus: 'failed', setupError: 'setup_start_failed' });
    expect(JSON.stringify(failed)).not.toContain(TOKEN);
    expect(JSON.stringify(failed)).not.toContain(PROVIDER_DETAIL);

    const retried = await caller.retrySetup({ organizationId });
    expect(retried.credentialId).toBe(failed?.credentialId);
    expect(retried.buildGeneration).not.toBe(failed?.buildGeneration);
    expect(retried.setupStatus).toBe('pending');
    expect(retried.setupError).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    mockEnrollment.mockResolvedValue(false);
    await expect(caller.remove({ organizationId })).resolves.toEqual({ success: true });
    await expect(caller.getStatus({ organizationId })).resolves.toBeNull();
    expect(mockCleanupBuild).toHaveBeenCalledTimes(2);
  });
});

describe('Vercel runtime upgrade', () => {
  async function readyCredential() {
    const caller = createCaller({ user: owner });
    mockSelectionValidation();
    await caller.add(setupInput);
    const current = await getCredential();
    if (!current) throw new Error('Expected credential');
    const now = new Date().toISOString();
    await db
      .update(byoc_connections)
      .set(
        vercelConnectionUpdate({
          setup_status: 'ready',
          setup_step: null,
          setup_error: null,
          runtime_snapshot_id: 'snapshot-current',
          project_slug: PROJECT.name,
          runtime_digest: 'digest-old',
          runtime_wrapper_version: '2.4.0',
          runtime_released_at: '2026-09-01',
          setup_completed_at: now,
        })
      )
      .where(eq(byoc_connections.id, current.id));
    return current;
  }

  it('rejects a stale setup retry without deleting a ready snapshot', async () => {
    const caller = createCaller({ user: owner });
    await readyCredential();
    const before = await getCredential();
    mockStartBuild.mockClear();
    await expectSanitizedError(caller.retrySetup({ organizationId }), 'PRECONDITION_FAILED');
    expect(await getCredential()).toEqual(before);
    expect(mockCleanupBuild).not.toHaveBeenCalled();
    expect(mockStartBuild).not.toHaveBeenCalled();
  });

  it('starts an upgrade without removing the Ready snapshot', async () => {
    const caller = createCaller({ user: owner });
    const current = await readyCredential();
    mockStartBuild.mockClear();
    mockCleanupBuild.mockClear();

    const upgraded = await caller.upgradeRuntime({ organizationId });
    const row = await getCredential();

    expect(upgraded.setupStatus).toBe('ready');
    expect(upgraded.runtimeSnapshotId).toBe('snapshot-current');
    expect(upgraded.upgradeStatus).toBe('pending');
    expect(upgraded.buildGeneration).not.toBe(current.build_generation);
    expect(row).toMatchObject({
      setup_status: 'ready',
      runtime_snapshot_id: 'snapshot-current',
      upgrade_status: 'pending',
    });
    expect(mockCleanupBuild).not.toHaveBeenCalled();
    expect(mockStartBuild).toHaveBeenCalledTimes(1);
  });

  it('marks upgrade failed without taking the org offline when start fails', async () => {
    const caller = createCaller({ user: owner });
    await readyCredential();
    mockStartBuild.mockRejectedValueOnce(new Error('build start failed'));

    await expect(caller.upgradeRuntime({ organizationId })).rejects.toMatchObject({
      message: 'Cloud Agent snapshot build could not be started',
    });
    expect(await getCredential()).toMatchObject({
      setup_status: 'ready',
      runtime_snapshot_id: 'snapshot-current',
      upgrade_status: 'failed',
      upgrade_error: 'setup_start_failed',
    });
  });

  it('reports an upgrade when the Worker digest differs', async () => {
    const caller = createCaller({ user: owner });
    await readyCredential();
    mockRuntimeIdentity.mockResolvedValueOnce({
      wrapperVersion: '2.4.0',
      releasedAt: '2026-09-08',
      digest: 'digest-new',
    });

    await expect(caller.getStatus({ organizationId })).resolves.toMatchObject({
      runtimeWrapperVersion: '2.4.0',
      runtimeReleasedAt: '2026-09-01',
      latestWrapperVersion: '2.4.0',
      latestReleasedAt: '2026-09-08',
      upgradeAvailable: true,
    });
  });
});

describe('Internal Vercel credential ownership', () => {
  async function addPersonal() {
    mockSelectionValidation();
    return createPersonalCaller({ user: personalUser }).add({
      token: TOKEN,
      teamId: TEAM.id,
      projectId: PROJECT.id,
    });
  }
  function request(credentialId: string, query: URLSearchParams, body?: unknown) {
    return new NextRequest(
      `http://localhost/api/internal/byoc/vercel-credentials/${credentialId}?${query}`,
      {
        method: body === undefined ? 'GET' : 'PATCH',
        headers: { 'x-internal-api-key': internalApiSecret, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }
    );
  }
  it('reads an encoded personal owner and rejects another user or organization', async () => {
    const added = await addPersonal();
    const params = Promise.resolve({ credentialId: added.credentialId });
    const own = await getInternalCredential(
      request(added.credentialId, new URLSearchParams({ userId: personalUser.id })),
      { params }
    );
    expect(own.status).toBe(200);
    expect(await own.json()).toMatchObject({
      userId: personalUser.id,
      credentialId: added.credentialId,
    });
    for (const query of [
      new URLSearchParams({ userId: outsider.id }),
      new URLSearchParams({ organizationId }),
    ]) {
      const response = await getInternalCredential(request(added.credentialId, query), { params });
      expect(response.status).toBe(404);
    }
  });
  it('rejects two owner identities before reading the credential', async () => {
    const added = await addPersonal();
    const response = await getInternalCredential(
      request(added.credentialId, new URLSearchParams({ userId: personalUser.id, organizationId })),
      { params: Promise.resolve({ credentialId: added.credentialId }) }
    );
    expect(response.status).toBe(400);
  });
  it('does not project personal build status through an organization identity', async () => {
    const added = await addPersonal();
    const before = await getPersonalCredential();
    const projection = {
      organizationId,
      buildGeneration: added.buildGeneration,
      setupStatus: 'failed',
      setupStep: null,
      setupError: 'setup_start_failed',
      teamSlug: null,
      projectSlug: null,
      runtimeBuildId: null,
      runtimeSnapshotId: null,
      setupStartedAt: null,
      setupCompletedAt: null,
    };
    const params = Promise.resolve({ credentialId: added.credentialId });
    const wrong = await updateInternalCredential(
      request(added.credentialId, new URLSearchParams(), projection),
      { params }
    );
    expect(wrong.status).toBe(200);
    expect(await wrong.json()).toEqual({ updated: false });
    expect(await getPersonalCredential()).toEqual(before);
    const { organizationId: _organizationId, ...fields } = projection;
    const own = await updateInternalCredential(
      request(added.credentialId, new URLSearchParams(), { ...fields, userId: personalUser.id }),
      { params }
    );
    expect(own.status).toBe(200);
    expect(await getPersonalCredential()).toMatchObject({
      setup_status: 'failed',
      setup_error: 'setup_start_failed',
    });
  });
});

describe('Vercel connection JSON updates', () => {
  it('preserves configuration and runtime metadata through setup and an upgrade', async () => {
    mockSelectionValidation();
    const caller = createPersonalCaller({ user: personalUser });
    const added = await caller.add({ token: TOKEN, teamId: TEAM.id, projectId: PROJECT.id });
    const saved = await db.query.byoc_connections.findFirst({
      where: eq(byoc_connections.id, added.credentialId),
    });
    if (!saved) throw new Error('Expected connection');
    await db
      .update(byoc_connections)
      .set({
        config: { ...saved.config, retained_config: 'keep' },
        runtime: { ...saved.runtime, retained_runtime: 'keep' },
      })
      .where(eq(byoc_connections.id, added.credentialId));

    const project = async (fields: Record<string, unknown>) => {
      const result = await updateInternalCredential(
        new NextRequest(
          `http://localhost/api/internal/byoc/vercel-credentials/${added.credentialId}`,
          {
            method: 'PATCH',
            headers: {
              'x-internal-api-key': internalApiSecret,
              'content-type': 'application/json',
            },
            body: JSON.stringify({
              userId: personalUser.id,
              buildGeneration: added.buildGeneration,
              setupStatus: 'ready',
              setupStep: null,
              setupError: null,
              teamSlug: TEAM.slug,
              projectSlug: PROJECT.name,
              runtimeBuildId: 'build-ready',
              runtimeSnapshotId: 'snapshot-ready',
              setupStartedAt: added.setupStartedAt,
              setupCompletedAt: new Date().toISOString(),
              runtimeWrapperVersion: '2.4.0',
              runtimeReleasedAt: '2026-10-26',
              runtimeDigest: 'digest-ready',
              ...fields,
            }),
          }
        ),
        { params: Promise.resolve({ credentialId: added.credentialId }) }
      );
      expect(result.status).toBe(200);
      expect(await result.json()).toEqual({ updated: true });
    };
    const enrollmentDigest = async () => {
      const response = await getPersonalEnrollment(
        new NextRequest('http://localhost/internal', {
          headers: { 'x-internal-api-key': internalApiSecret },
        }),
        { params: Promise.resolve({ userId: personalUser.id }) }
      );
      return ((await response.json()) as { runtimeDigest?: unknown }).runtimeDigest;
    };
    await project({});
    expect(await caller.getStatus()).toMatchObject({
      setupStatus: 'ready',
      runtimeSnapshotId: 'snapshot-ready',
      runtimeDigest: 'digest-ready',
    });
    expect(await enrollmentDigest()).toBe('digest-ready');
    await project({
      setupStatus: 'building',
      setupStep: 'create_builder',
      runtimeSnapshotId: null,
    });
    expect(await caller.getStatus()).toMatchObject({
      setupStatus: 'ready',
      runtimeSnapshotId: 'snapshot-ready',
      upgradeStatus: 'building',
    });
    // The Worker keeps reading the digest of the snapshot it still selects.
    expect(await enrollmentDigest()).toBe('digest-ready');
    await project({
      setupStatus: 'failed',
      setupError: 'setup_start_failed',
      runtimeSnapshotId: null,
    });
    expect(await caller.getStatus()).toMatchObject({
      setupStatus: 'ready',
      runtimeSnapshotId: 'snapshot-ready',
      upgradeStatus: 'failed',
    });
    await project({ runtimeSnapshotId: 'snapshot-upgraded', runtimeDigest: 'digest-upgraded' });
    expect(await caller.getStatus()).toMatchObject({
      setupStatus: 'ready',
      runtimeSnapshotId: 'snapshot-upgraded',
      runtimeDigest: 'digest-upgraded',
      upgradeStatus: null,
    });
    expect(await enrollmentDigest()).toBe('digest-upgraded');
    expect(
      await db.query.byoc_connections.findFirst({
        where: eq(byoc_connections.id, added.credentialId),
      })
    ).toMatchObject({
      config: {
        token_scope: 'team',
        team_id: TEAM.id,
        project_id: PROJECT.id,
        retained_config: 'keep',
      },
      runtime: { runtime_snapshot_id: 'snapshot-upgraded', retained_runtime: 'keep' },
    });
    // A callback from an older build must not change either JSON document.
    const before = await getPersonalCredential();
    const result = await updateInternalCredential(
      new NextRequest(
        `http://localhost/api/internal/byoc/vercel-credentials/${added.credentialId}`,
        {
          method: 'PATCH',
          headers: {
            'x-internal-api-key': internalApiSecret,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            userId: personalUser.id,
            buildGeneration: crypto.randomUUID(),
            setupStatus: 'failed',
            setupStep: null,
            setupError: 'stale_build',
            teamSlug: null,
            projectSlug: null,
            runtimeBuildId: null,
            runtimeSnapshotId: null,
            setupStartedAt: null,
            setupCompletedAt: null,
          }),
        }
      ),
      { params: Promise.resolve({ credentialId: added.credentialId }) }
    );
    expect(await result.json()).toEqual({ updated: false });
    expect(await getPersonalCredential()).toEqual(before);
  });
});

describe('Shared BYOC connections', () => {
  const credentials = {
    scheme: 'test-provider-envelope',
    version: 1,
    keyId: 'test-key',
    ciphertext: {
      encryptedData: 'encrypted',
      encryptedDEK: 'encrypted-key',
      algorithm: 'rsa-aes-256-gcm',
      version: 1,
    },
  } as const;

  function otherProvider<T extends { user_id: string } | { organization_id: string }>(owner: T) {
    return {
      ...owner,
      provider: 'future-provider',
      credentials_encrypted: credentials,
      config: { region: 'test-region' },
      runtime: { image: 'test-image' },
    };
  }

  it.each(['personal', 'organization'] as const)(
    'keeps %s providers isolated through setup, credential lookup, updates, and removal',
    async scope => {
      const personal = scope === 'personal';
      const ownerFields = personal
        ? { user_id: personalUser.id }
        : { organization_id: organizationId };
      const [other] = await db
        .insert(byoc_connections)
        .values(otherProvider(ownerFields))
        .returning();
      const caller = createCaller({ user: owner });
      const personalCaller = createPersonalCaller({ user: personalUser });
      expect(
        await (personal ? personalCaller.getStatus() : caller.getStatus({ organizationId }))
      ).toBeNull();

      mockSelectionValidation();
      const added = await (personal
        ? personalCaller.add({ token: TOKEN, teamId: TEAM.id, projectId: PROJECT.id })
        : caller.add(setupInput));
      const identity = personal ? { userId: personalUser.id } : { organizationId };
      const query = personal
        ? new URLSearchParams({ userId: personalUser.id })
        : new URLSearchParams({ organizationId });
      const headers = {
        'x-internal-api-key': internalApiSecret,
        'content-type': 'application/json',
      };
      const enrollmentResponse = personal
        ? await getPersonalEnrollment(new NextRequest('http://localhost/internal', { headers }), {
            params: Promise.resolve({ userId: personalUser.id }),
          })
        : await getOrganizationEnrollment(
            new NextRequest('http://localhost/internal', { headers }),
            {
              params: Promise.resolve({ organizationId }),
            }
          );
      expect(enrollmentResponse.status).toBe(200);
      expect(await enrollmentResponse.json()).toMatchObject({
        credentialId: added.credentialId,
        runtimeDigest: null,
      });
      const response = await getInternalCredential(
        new NextRequest(
          `http://localhost/api/internal/byoc/vercel-credentials/${other.id}?${query}`,
          { headers }
        ),
        { params: Promise.resolve({ credentialId: other.id }) }
      );
      expect(response.status).toBe(404);
      const updated = await updateInternalCredential(
        new NextRequest(`http://localhost/api/internal/byoc/vercel-credentials/${other.id}`, {
          method: 'PATCH',
          headers,
          body: JSON.stringify({
            ...identity,
            buildGeneration: other.build_generation,
            setupStatus: 'building',
            setupStep: 'create_builder',
            setupError: null,
            teamSlug: null,
            projectSlug: null,
            runtimeBuildId: null,
            runtimeSnapshotId: null,
            setupStartedAt: null,
            setupCompletedAt: null,
          }),
        }),
        { params: Promise.resolve({ credentialId: other.id }) }
      );
      expect(updated.status).toBe(200);
      expect(await updated.json()).toEqual({ updated: false });
      expect(
        await (personal ? personalCaller.getStatus() : caller.getStatus({ organizationId }))
      ).toMatchObject({ credentialId: added.credentialId });
      await (personal ? personalCaller.remove() : caller.remove({ organizationId }));
      expect(
        await db.query.byoc_connections.findFirst({ where: eq(byoc_connections.id, other.id) })
      ).toEqual(other);
    }
  );

  it.each(['personal', 'organization'] as const)(
    'enforces uniqueness per %s owner and provider',
    async scope => {
      const fields =
        scope === 'personal' ? { user_id: personalUser.id } : { organization_id: organizationId };
      await db.insert(byoc_connections).values(otherProvider(fields));
      await expect(db.insert(byoc_connections).values(otherProvider(fields))).rejects.toMatchObject(
        { cause: { code: '23505' } }
      );
      await expect(
        db
          .insert(byoc_connections)
          .values({ ...otherProvider(fields), provider: 'another-provider' })
      ).resolves.toBeDefined();
    }
  );

  it('requires exactly one owner and accepts OAuth user IDs', async () => {
    const values = otherProvider({ user_id: `oauth/test/${crypto.randomUUID()}` });
    const [inserted] = await db.insert(byoc_connections).values(values).returning();
    try {
      expect(inserted.user_id).toBe(values.user_id);
      await expect(
        db.insert(byoc_connections).values({ ...values, user_id: null })
      ).rejects.toMatchObject({ cause: { constraint: 'byoc_connections_owner_check' } });
      await expect(
        db.insert(byoc_connections).values({ ...values, organization_id: organizationId })
      ).rejects.toMatchObject({ cause: { constraint: 'byoc_connections_owner_check' } });
    } finally {
      await db.delete(byoc_connections).where(eq(byoc_connections.id, inserted.id));
    }
  });

  it('accepts current split setup steps and normalizes retired baked-runtime steps', () => {
    const currentSteps = [
      'validating_access',
      'create_builder',
      'install_system_dependencies',
      'install_node_dependencies',
      'snapshot_builder',
      'create_validator',
      'launch_validator_wrapper',
      'verify_validator_call_home',
      'stop_validator',
      'confirm_terminal',
    ] as const;

    for (const step of currentSteps) {
      expect(vercelSetupStepSchema.parse(step)).toBe(step);
    }
    for (const step of ['upload_runtime_artifacts', 'verify_runtime_artifacts'] as const) {
      expect(vercelSetupStepSchema.parse(step)).toBe('install_node_dependencies');
    }
  });

  it('decodes a stored retired setup step at the current install step', async () => {
    const [row] = await db
      .insert(byoc_connections)
      .values({
        user_id: personalUser.id,
        provider: 'vercel',
        credentials_encrypted: {
          ...credentials,
          scheme: 'byoc-vercel-credential-rsa-aes-256-gcm',
        },
        config: {
          token_scope: 'team',
          team_id: 'team-1',
          project_id: 'project-1',
          team_slug: null,
          project_slug: null,
        },
        runtime: {
          runtime_build_id: null,
          runtime_snapshot_id: null,
          runtime_wrapper_version: null,
          runtime_released_at: null,
          runtime_digest: null,
        },
        setup_status: 'building',
        setup_step: 'verify_runtime_artifacts',
        upgrade_status: 'building',
        upgrade_step: 'upload_runtime_artifacts',
      })
      .returning();

    try {
      expect(decodeVercelConnection(row)).toMatchObject({
        setup_step: 'install_node_dependencies',
        upgrade_step: 'install_node_dependencies',
      });
    } finally {
      await db.delete(byoc_connections).where(eq(byoc_connections.id, row.id));
    }
  });

  it('rejects malformed Vercel metadata at the provider boundary', async () => {
    const [row] = await db
      .insert(byoc_connections)
      .values({
        ...otherProvider({ user_id: personalUser.id }),
        provider: 'vercel',
      })
      .returning();
    expect(() => decodeVercelConnection(row)).toThrow('Invalid Vercel connection metadata');
  });
});
