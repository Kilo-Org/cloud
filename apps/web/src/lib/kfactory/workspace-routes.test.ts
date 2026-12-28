import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import {
  device_sessions,
  external_side_effect_outbox,
  kilocode_users,
  organization_memberships,
  organization_sso_domains,
  organizations,
} from '@kilocode/db/schema';
import {
  getKFactoryOrganizationErasure,
  kfactoryOrganizationErasureOutboxId,
} from '@kilocode/db/external-side-effect-outbox';
import { db as cloudDb } from '@kilocode/web-shared/lib/drizzle';
import { markOrganizationAsDeleted } from '@kilocode/web-shared/lib/organizations/organizations';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { generateApiToken } from '@/lib/auth/kilo-token-signing';
import { kfactoryBlobStore } from '@/lib/kfactory/blob';
import type { KFactoryBlobStore } from '@/lib/kfactory/blob-store';
import { publishKFactoryContent, stageKFactoryContent } from '@/lib/kfactory/content';
import { openKFactoryDatabase } from '@/lib/kfactory/database';
import { countKFactoryOwnerBlobRows } from '@/lib/kfactory/erasure';
import { kfactoryStoredIdempotencyScope } from '@/lib/kfactory/idempotency';
import { idempotencyRecords, kfactoryJournal } from '@/lib/kfactory/schema';
import { applyKFactoryMigrations } from '@/lib/kfactory/migrate';
import { DEFAULT_KFACTORY_WORKFLOW_DEFINITION } from '@/lib/kfactory/workflows';
import { dispatchQueuedKFactoryOrganizationErasures } from '@/lib/kfactory/organization-erasure';
import {
  configurationProfileBindings,
  configurations,
  kfactoryMessages,
  tasks,
} from '@/lib/kfactory/schema';

jest.setTimeout(120_000);

jest.mock('@/lib/kfactory/blob', () => ({ kfactoryBlobStore: jest.fn() }));
jest.mock('@/lib/kfactory/database', () => ({
  ...jest.requireActual('@/lib/kfactory/database'),
  openKFactoryDatabase: jest.fn(),
}));

const ORIGIN = 'https://app.kilo.ai';

type MemoryStore = {
  objects: Map<string, string>;
  failDeletes: { current: boolean };
  store: KFactoryBlobStore;
};

function memoryStore(): MemoryStore {
  const objects = new Map<string, string>();
  const failDeletes = { current: false };
  const store: KFactoryBlobStore = {
    put: async (key, text) => {
      objects.set(key, text);
    },
    get: async key => {
      const text = objects.get(key);
      return text === undefined ? null : new Response(text).body;
    },
    delete: async key => {
      if (failDeletes.current) throw new Error('Synthetic blob delete failure');
      objects.delete(key);
    },
  };
  return { objects, failDeletes, store };
}

async function createDeviceToken(
  user: Parameters<typeof generateApiToken>[0],
  organizationId?: string
) {
  const [session] = await cloudDb
    .insert(device_sessions)
    .values({ kilo_user_id: user.id })
    .returning({ id: device_sessions.id });
  if (!session) throw new Error('Expected a device session');
  return generateApiToken(
    user,
    {
      deviceSessionId: session.id,
      ...(organizationId ? { organizationId } : {}),
    },
    { expiresIn: 3600 }
  );
}

function apiRequest(
  token: string,
  method: string,
  pathname: string,
  options: {
    organizationId?: string;
    idempotencyKey?: string;
    body?: unknown;
    query?: string;
  } = {}
) {
  const headers: Record<string, string> = { authorization: `Bearer ${token}` };
  if (options.organizationId !== undefined) {
    headers['X-KiloCode-OrganizationId'] = options.organizationId;
  }
  if (options.idempotencyKey !== undefined) headers['Idempotency-Key'] = options.idempotencyKey;
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  return new Request(`${ORIGIN}/api/kfactory${pathname}${options.query ?? ''}`, {
    method,
    headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
}

async function json<T>(response: Response, expectedStatus: number): Promise<T> {
  if (response.status !== expectedStatus) {
    throw new Error(`Expected ${expectedStatus}, got ${response.status}: ${await response.text()}`);
  }
  return (await response.json()) as T;
}

describe('KFactory organization workspace routes and lifecycle', () => {
  const databaseName = `kfactory_workspace_routes_${randomUUID().replaceAll('-', '')}`;
  let admin: pg.Client | undefined;
  let client: pg.Client | undefined;
  let db: ReturnType<typeof openKFactoryDatabase>['db'];
  let created = false;
  let restoreEnv: (() => void) | undefined;

  beforeAll(async () => {
    const url = new URL(process.env.POSTGRES_URL ?? '');
    if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
      throw new Error('KFactory workspace route tests require loopback PostgreSQL');
    }
    const config = {
      host: url.hostname,
      port: url.port ? Number(url.port) : 5432,
      user: decodeURIComponent(url.username),
      password: decodeURIComponent(url.password),
    };
    admin = new pg.Client({ ...config, database: 'postgres', query_timeout: 0 });
    await admin.connect();
    await admin.query(`CREATE DATABASE "${databaseName}"`);
    created = true;
    client = new pg.Client({ ...config, database: databaseName });
    await client.connect();
    await applyKFactoryMigrations(client);
    await applyKFactoryMigrations(client);
    const pool = new pg.Pool({ ...config, database: databaseName });
    pool.on('error', () => console.error('Idle KFactory workspace test connection failed'));
    db = drizzle(pool);
  });

  afterAll(async () => {
    restoreEnv?.();
    await db?.$client.end();
    await client?.end();
    try {
      if (created) await admin?.query(`DROP DATABASE "${databaseName}"`);
    } finally {
      await admin?.end();
    }
  });

  function useFactory(database: string, store: KFactoryBlobStore) {
    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      FACTORY_DATABASE_URL: database,
    });
    restoreEnv = () => env.restore();
    jest.mocked(openKFactoryDatabase).mockReturnValue({ db, pool: db.$client });
    jest.mocked(kfactoryBlobStore).mockResolvedValue(store);
  }

  async function createOrganization(name: string) {
    const [organization] = await cloudDb
      .insert(organizations)
      .values({ name, created_by_kilo_user_id: null })
      .returning({ id: organizations.id });
    if (!organization) throw new Error('Expected organization');
    return organization.id;
  }

  async function addMember(
    organizationId: string,
    userId: string,
    role: 'owner' | 'admin' | 'member' | 'billing_manager'
  ) {
    await cloudDb.insert(organization_memberships).values({
      organization_id: organizationId,
      kilo_user_id: userId,
      role,
    });
  }

  async function stageSecret(ownerId: string, content: string, store: KFactoryBlobStore) {
    const id = await stageKFactoryContent(db, store, ownerId, content);
    await db.transaction(async tx => {
      await publishKFactoryContent(tx, ownerId, id);
    });
  }

  it('isolates organization and Personal workspaces while separating actors, memberships, grants and cleanup', async () => {
    const { store, objects, failDeletes } = memoryStore();
    useFactory(databaseName, store);

    const ownerA = await insertTestUser({
      is_admin: false,
      can_access_factory: true,
      google_user_email: `owner-a-${randomUUID()}@example.com`,
    });
    const memberB = await insertTestUser({
      is_admin: false,
      can_access_factory: true,
      google_user_email: `member-b-${randomUUID()}@example.com`,
    });
    const nonMemberC = await insertTestUser({
      is_admin: false,
      can_access_factory: true,
      google_user_email: `non-member-c-${randomUUID()}@example.com`,
    });
    const ungrantedD = await insertTestUser({
      is_admin: false,
      can_access_factory: false,
      google_user_email: `ungranted-d-${randomUUID()}@example.com`,
    });
    const unblockedE = await insertTestUser({
      is_admin: false,
      can_access_factory: true,
      google_user_email: `blocked-e-${randomUUID()}@example.com`,
    });
    const [blockedE] = await cloudDb
      .update(kilocode_users)
      .set({ blocked_at: new Date().toISOString(), blocked_reason: 'synthetic_block' })
      .where(eq(kilocode_users.id, unblockedE.id))
      .returning();
    if (!blockedE) throw new Error('Expected blocked user');

    const orgX = await createOrganization(`Workspace X ${randomUUID()}`);
    const orgY = await createOrganization(`Workspace Y ${randomUUID()}`);
    const orgZ = await createOrganization(`Workspace Z ${randomUUID()}`);
    await addMember(orgX, ownerA.id, 'member');
    await addMember(orgX, memberB.id, 'member');
    await addMember(orgX, ungrantedD.id, 'member');
    await addMember(orgX, blockedE.id, 'member');
    await addMember(orgY, ownerA.id, 'owner');
    await addMember(orgZ, ownerA.id, 'owner');

    const orgXOwnerId = `org:${orgX}`;
    const personalOwnerId = `user:${ownerA.id}`;
    const tokenA = await createDeviceToken(ownerA);
    const tokenABoundOrgX = await createDeviceToken(ownerA, orgX);
    const freshTokenA = await createDeviceToken(ownerA);
    const tokenB = await createDeviceToken(memberB);
    const tokenC = await createDeviceToken(nonMemberC);
    const tokenD = await createDeviceToken(ungrantedD);
    const tokenE = await createDeviceToken(blockedE);

    const [
      configurationsRoute,
      profileRoute,
      publishRoute,
      tasksRoute,
      taskRoute,
      messagesRoute,
      documentsRoute,
      downloadRoute,
    ] = await Promise.all([
      import('@/app/api/kfactory/configurations/route'),
      import('@/app/api/kfactory/configurations/[configurationId]/profile/route'),
      import('@/app/api/kfactory/configurations/[configurationId]/publish/route'),
      import('@/app/api/kfactory/tasks/route'),
      import('@/app/api/kfactory/tasks/[taskId]/route'),
      import('@/app/api/kfactory/tasks/[taskId]/messages/route'),
      import('@/app/api/kfactory/tasks/[taskId]/documents/route'),
      import('@/app/api/kfactory/tasks/[taskId]/documents/[documentId]/revisions/[revisionId]/download/route'),
    ]);

    // Same idempotency key and operation in Personal and organization workspaces stay independent.
    const orgConfigBody = {};
    const orgConfigResponse = await configurationsRoute.POST(
      apiRequest(tokenA, 'POST', '/configurations', {
        organizationId: orgX,
        idempotencyKey: 'shared-key',
        body: orgConfigBody,
      })
    );
    const orgConfig = await json<{ id: string; currentRevisionId: string }>(orgConfigResponse, 201);
    const personalConfigResponse = await configurationsRoute.POST(
      apiRequest(tokenA, 'POST', '/configurations', {
        idempotencyKey: 'shared-key',
        body: orgConfigBody,
      })
    );
    const personalConfig = await json<{ id: string; currentRevisionId: string }>(
      personalConfigResponse,
      201
    );
    expect(personalConfig.id).not.toBe(orgConfig.id);
    const orgConfigReplay = await json<{ id: string }>(
      await configurationsRoute.POST(
        apiRequest(tokenA, 'POST', '/configurations', {
          organizationId: orgX,
          idempotencyKey: 'shared-key',
          body: orgConfigBody,
        })
      ),
      200
    );
    expect(orgConfigReplay.id).toBe(orgConfig.id);
    const conflicting = await configurationsRoute.POST(
      apiRequest(tokenA, 'POST', '/configurations', {
        organizationId: orgX,
        idempotencyKey: 'shared-key',
        body: { workflow: DEFAULT_KFACTORY_WORKFLOW_DEFINITION },
      })
    );
    expect(conflicting.status).toBe(409);
    await expect(conflicting.json()).resolves.toEqual({ error: 'idempotency_conflict' });
    // The same operation and key for another actor in the same workspace applies separately.
    const actorScopedConfig = await json<{ id: string }>(
      await configurationsRoute.POST(
        apiRequest(tokenB, 'POST', '/configurations', {
          organizationId: orgX,
          idempotencyKey: 'shared-key',
          body: orgConfigBody,
        })
      ),
      201
    );
    expect([orgConfig.id, personalConfig.id, actorScopedConfig.id].every(Boolean)).toBe(true);

    const [orgConfigRow] = await db
      .select()
      .from(configurations)
      .where(eq(configurations.id, orgConfig.id));
    expect(orgConfigRow?.ownerId).toBe(orgXOwnerId);
    const [personalConfigRow] = await db
      .select()
      .from(configurations)
      .where(eq(configurations.id, personalConfig.id));
    expect(personalConfigRow?.ownerId).toBe(personalOwnerId);
    const orgCreateJournal = await db
      .select()
      .from(kfactoryJournal)
      .where(
        and(
          eq(kfactoryJournal.ownerId, orgXOwnerId),
          eq(kfactoryJournal.target, `configuration:${orgConfig.id}`)
        )
      );
    expect(orgCreateJournal).toEqual([
      expect.objectContaining({
        actorKind: 'user',
        actor: ownerA.id,
        action: 'create_configuration',
      }),
    ]);
    const idempotencyRows = await db
      .select()
      .from(idempotencyRecords)
      .where(eq(idempotencyRecords.key, 'shared-key'));
    expect(idempotencyRows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          ownerId: orgXOwnerId,
          actorId: ownerA.id,
          scope: expect.stringMatching(/^configurations\.create:/),
        }),
        expect.objectContaining({
          ownerId: personalOwnerId,
          actorId: ownerA.id,
          scope: expect.stringMatching(/^configurations\.create:/),
        }),
        expect.objectContaining({
          ownerId: orgXOwnerId,
          actorId: memberB.id,
          scope: expect.stringMatching(/^configurations\.create:/),
        }),
      ])
    );

    // Bound credentials require an explicit matching organization header and never fall back.
    const boundMatching = await tasksRoute.GET(
      apiRequest(tokenABoundOrgX, 'GET', '/tasks', { organizationId: orgX })
    );
    expect(boundMatching.status).toBe(200);
    const boundOtherOrg = await tasksRoute.GET(
      apiRequest(tokenABoundOrgX, 'GET', '/tasks', { organizationId: orgY })
    );
    expect(boundOtherOrg.status).toBe(404);
    await expect(boundOtherOrg.text()).resolves.toBe('');
    const boundMissingHeader = await tasksRoute.GET(apiRequest(tokenABoundOrgX, 'GET', '/tasks'));
    expect(boundMissingHeader.status).toBe(404);

    // Malformed and non-canonical scope selections are non-disclosing 404 responses.
    for (const badHeader of [
      'not-a-uuid',
      'AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE',
      `${orgX},${orgY}`,
    ]) {
      const response = await tasksRoute.GET(
        apiRequest(tokenA, 'GET', '/tasks', { organizationId: badHeader })
      );
      expect(response.status).toBe(404);
      expect(response.headers.get('cache-control')).toBe('private, no-store');
      await expect(response.text()).resolves.toBe('');
    }

    // Organization task: A creates, B revises; authorship stays the real actor.
    const orgTask = await json<{ id: string; version: number }>(
      await tasksRoute.POST(
        apiRequest(tokenA, 'POST', '/tasks', {
          organizationId: orgX,
          idempotencyKey: 'shared-key',
          body: {
            configurationId: orgConfig.id,
            configurationRevisionId: orgConfig.currentRevisionId,
            prompt: 'Organization task prompt.',
            units: [
              { id: 'A', description: 'First organization unit.' },
              { id: 'B', description: 'Second organization unit.' },
            ],
          },
        })
      ),
      201
    );
    const revisedTask = await json<{ id: string; version: number }>(
      await taskRoute.PATCH(
        apiRequest(tokenB, 'PATCH', `/tasks/${orgTask.id}`, {
          organizationId: orgX,
          idempotencyKey: 'revise-by-b',
          body: {
            expectedVersion: 1,
            units: [
              {
                id: 'A',
                description: 'First organization unit.',
                checklist: [{ id: 'verify', label: 'Verify in organization', done: true }],
              },
              { id: 'B', description: 'Second organization unit.' },
            ],
          },
        }),
        { params: Promise.resolve({ taskId: orgTask.id }) }
      ),
      200
    );
    expect(revisedTask.version).toBe(2);
    const orgTaskRead = await json<{
      units: Array<{ id: string; checklist: Array<{ completedBy: string | null }> }>;
    }>(
      await taskRoute.GET(
        apiRequest(tokenB, 'GET', `/tasks/${orgTask.id}`, { organizationId: orgX }),
        { params: Promise.resolve({ taskId: orgTask.id }) }
      ),
      200
    );
    expect(orgTaskRead.units.find(unit => unit.id === 'A')?.checklist[0]?.completedBy).toBe(
      memberB.id
    );
    const taskJournal = await db
      .select()
      .from(kfactoryJournal)
      .where(and(eq(kfactoryJournal.ownerId, orgXOwnerId), eq(kfactoryJournal.taskId, orgTask.id)));
    expect(taskJournal).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ action: 'create_task', actor: ownerA.id }),
        expect.objectContaining({ action: 'revise_task', actor: memberB.id }),
      ])
    );
    const [orgTaskRow] = await db.select().from(tasks).where(eq(tasks.id, orgTask.id));
    expect(orgTaskRow?.ownerId).toBe(orgXOwnerId);

    // Cross-workspace reads by an authorized actor are indistinguishable 404 not_found.
    for (const crossWorkspace of [
      await taskRoute.GET(
        apiRequest(tokenA, 'GET', `/tasks/${orgTask.id}`, { organizationId: orgY }),
        { params: Promise.resolve({ taskId: orgTask.id }) }
      ),
      await taskRoute.GET(apiRequest(tokenA, 'GET', `/tasks/${orgTask.id}`), {
        params: Promise.resolve({ taskId: orgTask.id }),
      }),
    ]) {
      expect(crossWorkspace.status).toBe(404);
      await expect(crossWorkspace.json()).resolves.toEqual({ error: 'not_found' });
    }
    // Foreign and ungranted admission denials stay empty, private and no-store.
    for (const denied of [
      await taskRoute.GET(
        apiRequest(tokenC, 'GET', `/tasks/${orgTask.id}`, { organizationId: orgX }),
        { params: Promise.resolve({ taskId: orgTask.id }) }
      ),
      await taskRoute.GET(
        apiRequest(tokenD, 'GET', `/tasks/${orgTask.id}`, { organizationId: orgX }),
        { params: Promise.resolve({ taskId: orgTask.id }) }
      ),
    ]) {
      expect(denied.status).toBe(404);
      expect(denied.headers.get('cache-control')).toBe('private, no-store');
      await expect(denied.text()).resolves.toBe('');
    }
    const blockedRead = await taskRoute.GET(
      apiRequest(tokenE, 'GET', `/tasks/${orgTask.id}`, { organizationId: orgX }),
      { params: Promise.resolve({ taskId: orgTask.id }) }
    );
    expect(blockedRead.status).not.toBe(200);
    await expect(blockedRead.text()).resolves.not.toContain('Organization task prompt');

    // Messages keep the actor separate and isolate idempotency by actor.
    const messageBody = { kind: 'update', body: 'Workspace scoped update.' };
    const messageA = await json<{ id: string; actor: { userId: string } }>(
      await messagesRoute.POST(
        apiRequest(tokenA, 'POST', `/tasks/${orgTask.id}/messages`, {
          organizationId: orgX,
          idempotencyKey: 'message-key',
          body: messageBody,
        }),
        { params: Promise.resolve({ taskId: orgTask.id }) }
      ),
      201
    );
    expect(messageA.actor.userId).toBe(ownerA.id);
    const messageB = await json<{ id: string; actor: { userId: string } }>(
      await messagesRoute.POST(
        apiRequest(tokenB, 'POST', `/tasks/${orgTask.id}/messages`, {
          organizationId: orgX,
          idempotencyKey: 'message-key',
          body: messageBody,
        }),
        { params: Promise.resolve({ taskId: orgTask.id }) }
      ),
      201
    );
    expect(messageB.id).not.toBe(messageA.id);
    expect(messageB.actor.userId).toBe(memberB.id);
    const messageAReplay = await json<{ id: string }>(
      await messagesRoute.POST(
        apiRequest(tokenA, 'POST', `/tasks/${orgTask.id}/messages`, {
          organizationId: orgX,
          idempotencyKey: 'message-key',
          body: messageBody,
        }),
        { params: Promise.resolve({ taskId: orgTask.id }) }
      ),
      200
    );
    expect(messageAReplay.id).toBe(messageA.id);
    const storedMessages = await db
      .select()
      .from(kfactoryMessages)
      .where(eq(kfactoryMessages.taskId, orgTask.id));
    expect(storedMessages.map(row => row.actorId).sort()).toEqual([ownerA.id, memberB.id].sort());

    // Documents and downloads respect workspace scope and actor authorship.
    const document = await json<{
      id: string;
      currentRevision: { id: string; createdBy: string };
    }>(
      await documentsRoute.POST(
        apiRequest(tokenA, 'POST', `/tasks/${orgTask.id}/documents`, {
          organizationId: orgX,
          idempotencyKey: 'doc-key',
          body: { name: 'contracts/org.md', content: 'ORG_X_SECRET_DOCUMENT' },
        }),
        { params: Promise.resolve({ taskId: orgTask.id }) }
      ),
      201
    );
    expect(document.currentRevision.createdBy).toBe(ownerA.id);
    const downloadParams = {
      params: Promise.resolve({
        taskId: orgTask.id,
        documentId: document.id,
        revisionId: document.currentRevision.id,
      }),
    };
    const downloaded = await downloadRoute.GET(
      apiRequest(
        tokenB,
        'GET',
        `/tasks/${orgTask.id}/documents/${document.id}/revisions/${document.currentRevision.id}/download`,
        {
          organizationId: orgX,
        }
      ),
      downloadParams
    );
    expect(downloaded.status).toBe(200);
    await expect(downloaded.text()).resolves.toBe('ORG_X_SECRET_DOCUMENT');
    for (const deniedDownload of [
      await downloadRoute.GET(
        apiRequest(
          tokenA,
          'GET',
          `/tasks/${orgTask.id}/documents/${document.id}/revisions/${document.currentRevision.id}/download`,
          {
            organizationId: orgY,
          }
        ),
        downloadParams
      ),
      await downloadRoute.GET(
        apiRequest(
          tokenA,
          'GET',
          `/tasks/${orgTask.id}/documents/${document.id}/revisions/${document.currentRevision.id}/download`
        ),
        downloadParams
      ),
    ]) {
      expect(deniedDownload.status).toBe(404);
      expect(deniedDownload.headers.get('cache-control')).toBe('private, no-store');
      await expect(deniedDownload.text()).resolves.toBe('');
    }
    const foreignDownload = await downloadRoute.GET(
      apiRequest(
        tokenC,
        'GET',
        `/tasks/${orgTask.id}/documents/${document.id}/revisions/${document.currentRevision.id}/download`,
        {
          organizationId: orgX,
        }
      ),
      downloadParams
    );
    expect(foreignDownload.status).toBe(404);
    await expect(foreignDownload.text()).resolves.toBe('');

    // Organization profile binding/publication is rejected without an idempotency record.
    const orgBind = await profileRoute.POST(
      apiRequest(tokenA, 'POST', `/configurations/${orgConfig.id}/profile`, {
        organizationId: orgX,
        idempotencyKey: 'org-bind-key',
        body: { create: { name: `Org profile ${randomUUID()}` } },
      }),
      { params: Promise.resolve({ configurationId: orgConfig.id }) }
    );
    expect(orgBind.status).toBe(409);
    await expect(orgBind.json()).resolves.toEqual({ error: 'profile_personal_only' });
    const orgBindReplay = await profileRoute.POST(
      apiRequest(tokenA, 'POST', `/configurations/${orgConfig.id}/profile`, {
        organizationId: orgX,
        idempotencyKey: 'org-bind-key',
        body: { create: { name: `Org profile ${randomUUID()}` } },
      }),
      { params: Promise.resolve({ configurationId: orgConfig.id }) }
    );
    expect(orgBindReplay.status).toBe(409);
    const orgPublish = await publishRoute.POST(
      apiRequest(tokenA, 'POST', `/configurations/${orgConfig.id}/publish`, {
        organizationId: orgX,
        idempotencyKey: 'org-publish-key',
        body: { revisionId: orgConfig.currentRevisionId },
      }),
      { params: Promise.resolve({ configurationId: orgConfig.id }) }
    );
    expect(orgPublish.status).toBe(409);
    await expect(orgPublish.json()).resolves.toEqual({ error: 'profile_personal_only' });
    expect(
      await db
        .select()
        .from(configurationProfileBindings)
        .where(eq(configurationProfileBindings.configurationId, orgConfig.id))
    ).toEqual([]);
    expect(
      await db
        .select()
        .from(idempotencyRecords)
        .where(
          and(
            eq(idempotencyRecords.ownerId, orgXOwnerId),
            eq(
              idempotencyRecords.scope,
              kfactoryStoredIdempotencyScope('configurations.bind_profile', ownerA.id)
            )
          )
        )
    ).toEqual([]);
    const personalBind = await profileRoute.POST(
      apiRequest(tokenA, 'POST', `/configurations/${personalConfig.id}/profile`, {
        idempotencyKey: 'personal-bind-key',
        body: { create: { name: `Personal workspace profile ${randomUUID()}` } },
      }),
      { params: Promise.resolve({ configurationId: personalConfig.id }) }
    );
    expect(personalBind.status).toBe(201);
    await expect(personalBind.json()).resolves.toEqual(
      expect.objectContaining({
        configurationId: personalConfig.id,
        profile: expect.objectContaining({ created: true }),
      })
    );

    // Workspace rows and blobs for cleanup isolation.
    const orgYConfig = await json<{ id: string }>(
      await configurationsRoute.POST(
        apiRequest(tokenA, 'POST', '/configurations', {
          organizationId: orgY,
          idempotencyKey: `org-y-config-${randomUUID()}`,
          body: {},
        })
      ),
      201
    );
    const orgYOwnerId = `org:${orgY}`;
    await stageSecret(orgYOwnerId, 'ORG_Y_SECRET_CONTENT', store);
    await stageSecret(personalOwnerId, 'PERSONAL_SECRET_CONTENT', store);
    await stageSecret(orgXOwnerId, 'ORG_X_SECRET_CONTENT', store);
    await stageSecret(`org:${orgZ}`, 'ORG_Z_SECRET_CONTENT', store);
    expect([...objects.values()]).toEqual(
      expect.arrayContaining([
        'ORG_X_SECRET_DOCUMENT',
        'ORG_X_SECRET_CONTENT',
        'ORG_Y_SECRET_CONTENT',
        'PERSONAL_SECRET_CONTENT',
        'ORG_Z_SECRET_CONTENT',
      ])
    );

    // Membership loss removes only that organization's access and keeps data.
    await cloudDb
      .delete(organization_memberships)
      .where(
        and(
          eq(organization_memberships.organization_id, orgX),
          eq(organization_memberships.kilo_user_id, memberB.id)
        )
      );
    const afterMembershipLoss = await taskRoute.GET(
      apiRequest(tokenB, 'GET', `/tasks/${orgTask.id}`, { organizationId: orgX }),
      { params: Promise.resolve({ taskId: orgTask.id }) }
    );
    expect(afterMembershipLoss.status).toBe(404);
    const personalAfterMembershipLoss = await configurationsRoute.POST(
      apiRequest(tokenB, 'POST', '/configurations', {
        idempotencyKey: 'b-personal-config',
        body: {},
      })
    );
    expect(personalAfterMembershipLoss.status).toBe(201);
    await addMember(orgX, memberB.id, 'member');
    const afterMembershipRestore = await taskRoute.GET(
      apiRequest(tokenB, 'GET', `/tasks/${orgTask.id}`, { organizationId: orgX }),
      { params: Promise.resolve({ taskId: orgTask.id }) }
    );
    expect(afterMembershipRestore.status).toBe(200);

    // Revocation removes all workspace access immediately, including fresh credentials.
    await cloudDb
      .update(kilocode_users)
      .set({ can_access_factory: false })
      .where(eq(kilocode_users.id, ownerA.id));
    for (const revokedToken of [tokenA, freshTokenA]) {
      const revokedOrg = await taskRoute.GET(
        apiRequest(revokedToken, 'GET', `/tasks/${orgTask.id}`, { organizationId: orgX }),
        { params: Promise.resolve({ taskId: orgTask.id }) }
      );
      expect(revokedOrg.status).toBe(404);
      const revokedPersonal = await tasksRoute.GET(apiRequest(revokedToken, 'GET', '/tasks'));
      expect(revokedPersonal.status).toBe(404);
    }
    const otherMemberStillReads = await taskRoute.GET(
      apiRequest(tokenB, 'GET', `/tasks/${orgTask.id}`, { organizationId: orgX }),
      { params: Promise.resolve({ taskId: orgTask.id }) }
    );
    expect(otherMemberStillReads.status).toBe(200);
    await cloudDb
      .update(kilocode_users)
      .set({ can_access_factory: true })
      .where(eq(kilocode_users.id, ownerA.id));
    const afterRegrant = await taskRoute.GET(
      apiRequest(tokenA, 'GET', `/tasks/${orgTask.id}`, { organizationId: orgX }),
      { params: Promise.resolve({ taskId: orgTask.id }) }
    );
    expect(afterRegrant.status).toBe(200);

    // Organization deletion denies access immediately and enqueues durable scoped cleanup.
    await cloudDb
      .delete(organization_memberships)
      .where(
        and(
          eq(organization_memberships.organization_id, orgZ),
          eq(organization_memberships.kilo_user_id, ownerA.id)
        )
      );
    await addMember(orgZ, ownerA.id, 'owner');
    const orgZConfig = await json<{ id: string; currentRevisionId: string }>(
      await configurationsRoute.POST(
        apiRequest(tokenA, 'POST', '/configurations', {
          organizationId: orgZ,
          idempotencyKey: 'org-z-config',
          body: {},
        })
      ),
      201
    );
    const orgZTask = await json<{ id: string }>(
      await tasksRoute.POST(
        apiRequest(tokenA, 'POST', '/tasks', {
          organizationId: orgZ,
          idempotencyKey: 'org-z-task',
          body: {
            configurationId: orgZConfig.id,
            configurationRevisionId: orgZConfig.currentRevisionId,
            prompt: 'Organization Z task prompt.',
            units: [{ id: 'A', description: 'Organization Z unit.' }],
          },
        })
      ),
      201
    );

    const deferredUserId = await markOrganizationAsDeleted(orgX);
    expect(deferredUserId.length).toBeGreaterThan(0);
    const outboxX = await getKFactoryOrganizationErasure(cloudDb, orgX);
    expect(outboxX).toMatchObject({
      operation: 'purge_kfactory_organization',
      invitation_id: kfactoryOrganizationErasureOutboxId(orgX),
      payload: { organizationId: orgX },
    });
    const deniedAfterDelete = await taskRoute.GET(
      apiRequest(tokenA, 'GET', `/tasks/${orgTask.id}`, { organizationId: orgX }),
      { params: Promise.resolve({ taskId: orgTask.id }) }
    );
    expect(deniedAfterDelete.status).toBe(404);
    const personalStillWorks = await configurationsRoute.POST(
      apiRequest(tokenA, 'POST', '/configurations', {
        idempotencyKey: 'after-org-delete-personal',
        body: {},
      })
    );
    expect(personalStillWorks.status).toBe(201);

    const drained = await dispatchQueuedKFactoryOrganizationErasures();
    expect(drained.delivered).toBeGreaterThanOrEqual(1);
    expect(await getKFactoryOrganizationErasure(cloudDb, orgX)).toBeNull();
    expect(await countKFactoryOwnerBlobRows(db, orgXOwnerId)).toBe(0);
    expect(
      await db.select().from(configurations).where(eq(configurations.id, orgConfig.id))
    ).toEqual([]);
    expect(await db.select().from(tasks).where(eq(tasks.id, orgTask.id))).toEqual([]);
    expect(await db.select().from(tasks).where(eq(tasks.id, orgZTask.id))).toHaveLength(1);
    expect(
      await db.select().from(configurations).where(eq(configurations.id, orgYConfig.id))
    ).toHaveLength(1);
    expect(
      await db.select().from(configurations).where(eq(configurations.id, personalConfig.id))
    ).toHaveLength(1);
    expect([...objects.values()]).toEqual(
      expect.arrayContaining(['ORG_Y_SECRET_CONTENT', 'PERSONAL_SECRET_CONTENT'])
    );
    expect([...objects.values()]).not.toContain('ORG_X_SECRET_DOCUMENT');
    expect([...objects.values()]).not.toContain('ORG_X_SECRET_CONTENT');

    // Retried organization cleanup completes after a transient blob failure.
    await markOrganizationAsDeleted(orgZ);
    const orgZOwnerId = `org:${orgZ}`;
    expect(await countKFactoryOwnerBlobRows(db, orgZOwnerId)).toBeGreaterThan(0);
    failDeletes.current = true;
    const failedDrain = await dispatchQueuedKFactoryOrganizationErasures();
    expect(failedDrain.retried + failedDrain.failed).toBeGreaterThanOrEqual(1);
    const pendingZ = await getKFactoryOrganizationErasure(cloudDb, orgZ);
    expect(pendingZ).toMatchObject({ status: 'pending', attempts: 1 });
    expect(await countKFactoryOwnerBlobRows(db, orgZOwnerId)).toBeGreaterThan(0);
    failDeletes.current = false;
    await cloudDb
      .update(external_side_effect_outbox)
      .set({ next_attempt_at: new Date(Date.now() - 1000).toISOString() })
      .where(eq(external_side_effect_outbox.id, pendingZ!.id));
    const retriedDrain = await dispatchQueuedKFactoryOrganizationErasures();
    expect(retriedDrain.delivered).toBeGreaterThanOrEqual(1);
    expect(await getKFactoryOrganizationErasure(cloudDb, orgZ)).toBeNull();
    expect(await countKFactoryOwnerBlobRows(db, orgZOwnerId)).toBe(0);
    expect(await db.select().from(tasks).where(eq(tasks.id, orgZTask.id))).toEqual([]);
    expect([...objects.values()]).not.toContain('ORG_Z_SECRET_CONTENT');
    expect([...objects.values()]).toEqual(
      expect.arrayContaining(['ORG_Y_SECRET_CONTENT', 'PERSONAL_SECRET_CONTENT'])
    );
  });

  it('restricts organization workspaces to qualifying direct memberships', async () => {
    const { store } = memoryStore();
    useFactory(databaseName, store);

    const createUser = (label: string) =>
      insertTestUser({
        is_admin: false,
        can_access_factory: true,
        google_user_email: `${label}-${randomUUID()}@example.com`,
      });
    const [
      directOwner,
      directAdmin,
      directMember,
      directBillingManager,
      parentOwner,
      parentAdmin,
      parentBillingManager,
      parentBillingWithDirectMember,
    ] = await Promise.all(
      [
        'direct-owner',
        'direct-admin',
        'direct-member',
        'direct-billing',
        'parent-owner',
        'parent-admin',
        'parent-billing',
        'hybrid-member',
      ].map(createUser)
    );

    const parentOrganizationId = await createOrganization(`Parent ${randomUUID()}`);
    const organizationId = await createOrganization(`Child ${randomUUID()}`);
    await cloudDb
      .update(organizations)
      .set({ parent_organization_id: parentOrganizationId })
      .where(eq(organizations.id, organizationId));

    await addMember(organizationId, directOwner.id, 'owner');
    await addMember(organizationId, directAdmin.id, 'admin');
    await addMember(organizationId, directMember.id, 'member');
    await addMember(organizationId, directBillingManager.id, 'billing_manager');
    await addMember(parentOrganizationId, parentOwner.id, 'owner');
    await addMember(parentOrganizationId, parentAdmin.id, 'admin');
    await addMember(parentOrganizationId, parentBillingManager.id, 'billing_manager');
    await addMember(parentOrganizationId, parentBillingWithDirectMember.id, 'billing_manager');
    await addMember(organizationId, parentBillingWithDirectMember.id, 'member');

    const tokenFor = async (user: Awaited<ReturnType<typeof createUser>>) =>
      createDeviceToken(user);
    const tasksRoute = await import('@/app/api/kfactory/tasks/route');
    const expectAllowed = async (user: Awaited<ReturnType<typeof createUser>>) => {
      const response = await tasksRoute.GET(
        apiRequest(await tokenFor(user), 'GET', '/tasks', { organizationId })
      );
      expect(response.status).toBe(200);
    };
    const expectDenied = async (user: Awaited<ReturnType<typeof createUser>>) => {
      const response = await tasksRoute.GET(
        apiRequest(await tokenFor(user), 'GET', '/tasks', { organizationId })
      );
      expect(response.status).toBe(404);
      expect(response.headers.get('cache-control')).toBe('private, no-store');
      await expect(response.text()).resolves.toBe('');
    };

    await expectAllowed(directOwner);
    await expectAllowed(directAdmin);
    await expectAllowed(directMember);
    await expectDenied(directBillingManager);
    await expectDenied(parentOwner);
    await expectDenied(parentAdmin);
    await expectDenied(parentBillingManager);
    await expectAllowed(parentBillingWithDirectMember);

    await cloudDb
      .update(organizations)
      .set({ deleted_at: new Date().toISOString() })
      .where(eq(organizations.id, organizationId));
    await expectDenied(directOwner);
    await expectDenied(parentBillingWithDirectMember);
  });

  it('fails closed for an organization whose effective SSO policy refuses device credentials', async () => {
    const { store } = memoryStore();
    useFactory(databaseName, store);

    const owner = await insertTestUser({
      is_admin: false,
      can_access_factory: true,
      google_user_email: `sso-owner-${randomUUID()}@example.com`,
    });
    const organizationId = await createOrganization(`SSO Workspace ${randomUUID()}`);
    await cloudDb
      .update(organizations)
      .set({ external_org_id: 'org_kfactory_sso_fixture' })
      .where(eq(organizations.id, organizationId));
    await addMember(organizationId, owner.id, 'owner');
    await cloudDb.insert(organization_sso_domains).values({
      organization_id: organizationId,
      domain: `sso-${randomUUID().slice(0, 8)}.example.test`,
    });
    const token = await createDeviceToken(owner);
    const configurationsRoute = await import('@/app/api/kfactory/configurations/route');

    const denied = await configurationsRoute.POST(
      apiRequest(token, 'POST', '/configurations', {
        organizationId,
        idempotencyKey: 'sso-denied-config',
        body: {},
      })
    );
    expect(denied.status).toBe(404);
    expect(denied.headers.get('cache-control')).toBe('private, no-store');
    await expect(denied.text()).resolves.toBe('');

    const personal = await configurationsRoute.POST(
      apiRequest(token, 'POST', '/configurations', {
        idempotencyKey: 'sso-personal-config',
        body: {},
      })
    );
    expect(personal.status).toBe(201);
  });
});
