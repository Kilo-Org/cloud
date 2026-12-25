import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { device_sessions, kilocode_users } from '@kilocode/db/schema';
import { db as cloudDb } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { generateApiToken } from '@/lib/auth/kilo-token-signing';
import { kfactoryBlobStore } from '@/lib/kfactory/blob';
import type { KFactoryBlobStore } from '@/lib/kfactory/blob-store';
import { KFACTORY_STARTER_PROMPT } from '@/lib/kfactory/configurations';
import { openKFactoryDatabase } from '@/lib/kfactory/database';
import { applyKFactoryMigrations } from '@/lib/kfactory/migrate';
import type { KFactoryWorkflowDefinition } from '@/lib/kfactory/workflows';
import {
  maximumSafeParallelWorkflow,
  prdDrivenWorkflow,
  quickFixWorkflow,
} from '@/lib/kfactory/workflows.fixture';

jest.setTimeout(120_000);

jest.mock('@/lib/kfactory/blob', () => ({ kfactoryBlobStore: jest.fn() }));
jest.mock('@/lib/kfactory/database', () => ({
  ...jest.requireActual('@/lib/kfactory/database'),
  openKFactoryDatabase: jest.fn(),
}));

const KF_ORIGIN = 'https://app.kilo.ai';

function memoryStore() {
  const objects = new Map<string, string>();
  const store: KFactoryBlobStore = {
    put: async (key, text) => {
      objects.set(key, text);
    },
    get: async key => {
      const text = objects.get(key);
      return text === undefined ? null : new Response(text).body;
    },
    delete: async key => {
      objects.delete(key);
    },
  };
  return { objects, store };
}

async function createDeviceToken(user: Parameters<typeof generateApiToken>[0]) {
  const [session] = await cloudDb
    .insert(device_sessions)
    .values({ kilo_user_id: user.id })
    .returning({ id: device_sessions.id });
  if (!session) throw new Error('Expected a device session');
  return generateApiToken(user, { deviceSessionId: session.id }, { expiresIn: 3600 });
}

function kfUrl(pathname: string) {
  return `${KF_ORIGIN}/api/kfactory${pathname}`;
}

function kfRequest(
  token: string,
  method: string,
  pathname: string,
  options: { key?: string; body?: unknown } = {}
) {
  return new Request(kfUrl(pathname), {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(options.key !== undefined ? { 'idempotency-key': options.key } : {}),
      ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
}

async function readJson<T>(response: Response, expectedStatus: number): Promise<T> {
  if (response.status !== expectedStatus) {
    throw new Error(
      `Expected ${expectedStatus}, received ${response.status}: ${await response.text()}`
    );
  }
  return (await response.json()) as T;
}

async function readError(response: Response, expectedStatus: number, error: string) {
  expect(response.status).toBe(expectedStatus);
  await expect(response.json()).resolves.toEqual({ error });
}

type ConfigSummary = { id: string; version: number; currentRevisionId: string };
type ConfigRevision = {
  id: string;
  configurationId: string;
  version: number;
  prompt: string;
  skills: Array<{ name: string; text: string }>;
  workflow: {
    decompositionStrategy: string;
    consumerChangePolicy: string;
    documentRoles: string[];
  };
};
type TaskSummary = { id: string; version: number; currentRevisionId: string };
type MilestoneRead = {
  id: string;
  plan: string | null;
  exitCriteria: string | null;
  outline: boolean;
};
type UnitRead = {
  id: string;
  version: number;
  state: string;
  description: string;
  checklist: Array<{
    id: string;
    label: string;
    done: boolean;
    completedBy?: string | null;
  }>;
  conditions: Array<unknown>;
};
type GraphRead = {
  roots: string[];
  children: Record<string, string[]>;
  prerequisites: Record<string, string[]>;
  joins: string[];
  ready: string[];
};
type TaskRead = TaskSummary & {
  state: string;
  configurationRevisionId: string;
  prompt: string;
  milestones: MilestoneRead[];
  units: UnitRead[];
  graph: GraphRead;
  revisions: Array<{ id: string; version: number }>;
};
type PreviewRead = {
  changed: boolean;
  proposedVersion: number;
  changes: Array<{ kind: string; id?: string; action: string; fields?: string[] }>;
  graph: GraphRead;
};
type WaitingReason = {
  kind: string;
  conditionId?: string;
  status?: string;
  reason?: string;
};
type TransitionTargetRead = {
  target: { kind: string; unitId?: string };
  state: string;
  version: number;
  graphReady: boolean;
  readyTransitions: string[];
  waitingReasons: WaitingReason[];
  dependencyWaitingReasons: Array<{ workItemId: string }>;
  drift: Array<{
    blocking: boolean;
    requiredAction: string;
    pinnedPublicationVersion: number;
    latestPublicationVersion: number;
  }>;
  assertions: Array<{
    version: number;
    asserted: boolean;
    simulation?: Record<string, unknown> | null;
  }>;
};
type TransitionRead = {
  version: number;
  readyUnits: string[];
  task: TransitionTargetRead;
  units: TransitionTargetRead[];
};
type TransitionResult = {
  fired: boolean;
  taskVersion: number;
  state: string;
  unitVersion?: number | null;
  reason?: string;
};
type AssertionResult = {
  id: string;
  version: number;
  asserted: boolean;
  taskVersion: number;
  simulation?: Record<string, unknown> | null;
};
type DocumentSummary = {
  id: string;
  version: number;
  name: string;
  currentRevision: { id: string; version: number; role: string | null; mediaType: string };
};
type DocumentRevisionRead = { id: string; content: string; role: string | null };
type MessageSummary = {
  id: string;
  kind: string;
  threadId: string;
  replyToMessageId: string | null;
  documentId: string | null;
  documentRevisionId: string | null;
};
type MessageRead = MessageSummary & { body: string };
type PublicationSummary = {
  id: string;
  version: number;
  acceptance: { status: string; version: number; accepted: boolean };
};
type HandoffSummary = {
  id: string;
  version: number;
  currentRevision: {
    id: string;
    version: number;
    kind: string;
    summary: string;
    notes: string;
    outputPublicationIds: string[];
  };
};
type DiscoveryRead = {
  handoff: HandoffSummary | null;
  revisions: Array<{ id: string; version: number }>;
  dependencies: Array<{ unitId: string; handoff: HandoffSummary | null }>;
  unitResults: Array<{
    unitId: string;
    handoff: HandoffSummary | null;
    outputs: Array<{ id: string }>;
  }>;
};

async function loadRoutes() {
  const [
    configurations,
    configuration,
    configurationRevision,
    tasks,
    task,
    preview,
    taskRevisions,
    taskJournal,
    transitions,
    assertions,
    documents,
    document,
    documentRevision,
    messages,
    message,
    artifacts,
    artifact,
    accept,
    consumers,
    consumptions,
    acknowledge,
    handoffs,
    handoff,
    handoffRevision,
    discovery,
  ] = await Promise.all([
    import('@/app/api/kfactory/configurations/route'),
    import('@/app/api/kfactory/configurations/[configurationId]/route'),
    import('@/app/api/kfactory/configurations/[configurationId]/revisions/[revisionId]/route'),
    import('@/app/api/kfactory/tasks/route'),
    import('@/app/api/kfactory/tasks/[taskId]/route'),
    import('@/app/api/kfactory/tasks/[taskId]/preview/route'),
    import('@/app/api/kfactory/tasks/[taskId]/revisions/[revisionId]/route'),
    import('@/app/api/kfactory/tasks/[taskId]/journal/route'),
    import('@/app/api/kfactory/tasks/[taskId]/transitions/route'),
    import('@/app/api/kfactory/tasks/[taskId]/assertions/route'),
    import('@/app/api/kfactory/tasks/[taskId]/documents/route'),
    import('@/app/api/kfactory/tasks/[taskId]/documents/[documentId]/route'),
    import('@/app/api/kfactory/tasks/[taskId]/documents/[documentId]/revisions/[revisionId]/route'),
    import('@/app/api/kfactory/tasks/[taskId]/messages/route'),
    import('@/app/api/kfactory/tasks/[taskId]/messages/[messageId]/route'),
    import('@/app/api/kfactory/tasks/[taskId]/artifacts/route'),
    import('@/app/api/kfactory/tasks/[taskId]/artifacts/[publicationId]/route'),
    import('@/app/api/kfactory/tasks/[taskId]/artifacts/[publicationId]/accept/route'),
    import('@/app/api/kfactory/tasks/[taskId]/artifacts/[publicationId]/consumers/route'),
    import('@/app/api/kfactory/tasks/[taskId]/consumptions/route'),
    import('@/app/api/kfactory/tasks/[taskId]/consumptions/[consumptionId]/acknowledge/route'),
    import('@/app/api/kfactory/tasks/[taskId]/handoffs/route'),
    import('@/app/api/kfactory/tasks/[taskId]/handoffs/[handoffId]/route'),
    import('@/app/api/kfactory/tasks/[taskId]/handoffs/[handoffId]/revisions/[revisionId]/route'),
    import('@/app/api/kfactory/tasks/[taskId]/units/[unitId]/discovery/route'),
  ]);
  return {
    configurations,
    configuration,
    configurationRevision,
    tasks,
    task,
    preview,
    taskRevisions,
    taskJournal,
    transitions,
    assertions,
    documents,
    document,
    documentRevision,
    messages,
    message,
    artifacts,
    artifact,
    accept,
    consumers,
    consumptions,
    acknowledge,
    handoffs,
    handoff,
    handoffRevision,
    discovery,
  };
}

type Routes = Awaited<ReturnType<typeof loadRoutes>>;

const taskParams = (taskId: string) => ({ params: Promise.resolve({ taskId }) });
const configParams = (configurationId: string) => ({
  params: Promise.resolve({ configurationId }),
});
const configRevisionParams = (configurationId: string, revisionId: string) => ({
  params: Promise.resolve({ configurationId, revisionId }),
});
const documentParams = (taskId: string, documentId: string) => ({
  params: Promise.resolve({ taskId, documentId }),
});
const documentRevisionParams = (taskId: string, documentId: string, revisionId: string) => ({
  params: Promise.resolve({ taskId, documentId, revisionId }),
});
const taskRevisionParams = (taskId: string, revisionId: string) => ({
  params: Promise.resolve({ taskId, revisionId }),
});
const messageParams = (taskId: string, messageId: string) => ({
  params: Promise.resolve({ taskId, messageId }),
});
const publicationParams = (taskId: string, publicationId: string) => ({
  params: Promise.resolve({ taskId, publicationId }),
});
const handoffParams = (taskId: string, handoffId: string) => ({
  params: Promise.resolve({ taskId, handoffId }),
});
const handoffRevisionParams = (taskId: string, handoffId: string, revisionId: string) => ({
  params: Promise.resolve({ taskId, handoffId, revisionId }),
});
const discoveryParams = (taskId: string, unitId: string) => ({
  params: Promise.resolve({ taskId, unitId }),
});

function unitRead(transitionsRead: TransitionRead, unitId: string) {
  const found = transitionsRead.units.find(
    unit => unit.target.kind === 'unit' && unit.target.unitId === unitId
  );
  if (!found) throw new Error(`Missing transition read for unit ${unitId}`);
  return found;
}

describe('KFactory local planning routes', () => {
  const databaseName = `kfactory_local_planning_${randomUUID().replaceAll('-', '')}`;
  let admin: pg.Client | undefined;
  let client: pg.Client | undefined;
  let pool: pg.Pool | undefined;
  let db: ReturnType<typeof openKFactoryDatabase>['db'];
  let routes: Routes;
  let restoreEnv: (() => void) | undefined;
  let created = false;

  beforeAll(async () => {
    const url = new URL(process.env.POSTGRES_URL ?? '');
    if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
      throw new Error('KFactory local planning tests require loopback PostgreSQL');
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
    pool = new pg.Pool({ ...config, database: databaseName });
    pool.on('error', () => console.error('Idle KFactory local planning connection failed'));
    db = drizzle(pool);
    routes = await loadRoutes();
    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      FACTORY_ENABLED: 'true',
      FACTORY_DATABASE_URL: databaseName,
    });
    restoreEnv = () => env.restore();
    jest.mocked(openKFactoryDatabase).mockReturnValue({ db, pool: pool as pg.Pool });
  });

  afterAll(async () => {
    restoreEnv?.();
    await pool?.end();
    await client?.end();
    try {
      if (created) await admin?.query(`DROP DATABASE "${databaseName}"`);
    } finally {
      await admin?.end();
    }
  });

  async function useMemoryStore() {
    const { store } = memoryStore();
    jest.mocked(kfactoryBlobStore).mockResolvedValue(store);
    return store;
  }

  async function createOwnerToken() {
    const owner = await insertTestUser({ is_admin: true, can_access_factory: true });
    return { owner, token: await createDeviceToken(owner) };
  }

  async function createOwnerTokens() {
    const owner = await insertTestUser({ is_admin: true, can_access_factory: true });
    return {
      owner,
      tokenOne: await createDeviceToken(owner),
      tokenTwo: await createDeviceToken(owner),
    };
  }

  async function createConfiguration(
    token: string,
    workflow: KFactoryWorkflowDefinition,
    key: string
  ): Promise<ConfigSummary> {
    const response = await routes.configurations.POST(
      kfRequest(token, 'POST', '/configurations', { key, body: { workflow } })
    );
    return readJson<ConfigSummary>(response, 201);
  }

  async function getTask(token: string, taskId: string) {
    const response = await routes.task.GET(
      kfRequest(token, 'GET', `/tasks/${taskId}`),
      taskParams(taskId)
    );
    return readJson<TaskRead>(response, 200);
  }

  async function getTransitions(token: string, taskId: string) {
    const response = await routes.transitions.GET(
      kfRequest(token, 'GET', `/tasks/${taskId}/transitions`),
      taskParams(taskId)
    );
    return readJson<TransitionRead>(response, 200);
  }

  async function createTask(
    token: string,
    config: ConfigSummary,
    body: Record<string, unknown>,
    key: string
  ) {
    const response = await routes.tasks.POST(
      kfRequest(token, 'POST', '/tasks', {
        key,
        body: {
          configurationId: config.id,
          configurationRevisionId: config.currentRevisionId,
          ...body,
        },
      })
    );
    return readJson<TaskSummary>(response, 201);
  }

  async function fireTransition(
    token: string,
    taskId: string,
    key: string,
    body: Record<string, unknown>
  ) {
    const response = await routes.transitions.POST(
      kfRequest(token, 'POST', `/tasks/${taskId}/transitions`, { key, body }),
      taskParams(taskId)
    );
    return readJson<TransitionResult>(response, 200);
  }

  async function createDocument(
    token: string,
    taskId: string,
    key: string,
    body: Record<string, unknown>
  ) {
    const response = await routes.documents.POST(
      kfRequest(token, 'POST', `/tasks/${taskId}/documents`, { key, body }),
      taskParams(taskId)
    );
    return readJson<DocumentSummary>(response, 201);
  }

  it('loads the published skill into an editable pinned revision and enforces config conflicts', async () => {
    await useMemoryStore();
    const { owner, token } = await createOwnerToken();
    const skillText = readFileSync(
      path.resolve(__dirname, '../../../../..', 'docs/kfactory-skills/kfactory-planning/SKILL.md'),
      'utf8'
    );
    const createKey = `config-create-${randomUUID()}`;
    const createBody = { workflow: quickFixWorkflow };
    const createdResponse = await routes.configurations.POST(
      kfRequest(token, 'POST', '/configurations', { key: createKey, body: createBody })
    );
    const created = await readJson<ConfigSummary>(createdResponse, 201);
    expect(created.version).toBe(1);

    const replayResponse = await routes.configurations.POST(
      kfRequest(token, 'POST', '/configurations', { key: createKey, body: createBody })
    );
    const replay = await readJson<ConfigSummary>(replayResponse, 200);
    expect(replay.id).toBe(created.id);

    const conflictResponse = await routes.configurations.POST(
      kfRequest(token, 'POST', '/configurations', {
        key: createKey,
        body: { workflow: prdDrivenWorkflow },
      })
    );
    await readError(conflictResponse, 409, 'idempotency_conflict');

    const initialRevisionResponse = await routes.configurationRevision.GET(
      kfRequest(
        token,
        'GET',
        `/configurations/${created.id}/revisions/${created.currentRevisionId}`
      ),
      configRevisionParams(created.id, created.currentRevisionId)
    );
    const initialRevision = await readJson<ConfigRevision>(initialRevisionResponse, 200);
    expect(initialRevision.prompt).toBe(KFACTORY_STARTER_PROMPT);
    expect(initialRevision.skills).toEqual([]);
    expect(initialRevision.workflow.decompositionStrategy).toBe('single_unit');

    const editedPrompt = 'Local planner prompt: preview before apply and confirm every change.';
    const editKey = `config-edit-${randomUUID()}`;
    const editBody = {
      expectedVersion: 1,
      prompt: editedPrompt,
      skills: [{ name: 'kfactory-planning', text: skillText }],
    };
    const editedResponse = await routes.configuration.PATCH(
      kfRequest(token, 'PATCH', `/configurations/${created.id}`, {
        key: editKey,
        body: editBody,
      }),
      configParams(created.id)
    );
    const edited = await readJson<ConfigSummary>(editedResponse, 200);
    expect(edited.version).toBe(2);
    expect(edited.currentRevisionId).not.toBe(created.currentRevisionId);

    const editedRevisionResponse = await routes.configurationRevision.GET(
      kfRequest(
        token,
        'GET',
        `/configurations/${created.id}/revisions/${edited.currentRevisionId}`
      ),
      configRevisionParams(created.id, edited.currentRevisionId)
    );
    const editedRevision = await readJson<ConfigRevision>(editedRevisionResponse, 200);
    expect(editedRevision.prompt).toBe(editedPrompt);
    expect(editedRevision.skills).toEqual([{ name: 'kfactory-planning', text: skillText }]);
    expect(editedRevision.workflow.decompositionStrategy).toBe('single_unit');

    const oldRevisionResponse = await routes.configurationRevision.GET(
      kfRequest(
        token,
        'GET',
        `/configurations/${created.id}/revisions/${created.currentRevisionId}`
      ),
      configRevisionParams(created.id, created.currentRevisionId)
    );
    const oldRevision = await readJson<ConfigRevision>(oldRevisionResponse, 200);
    expect(oldRevision.prompt).toBe(KFACTORY_STARTER_PROMPT);
    expect(oldRevision.skills).toEqual([]);

    const staleResponse = await routes.configuration.PATCH(
      kfRequest(token, 'PATCH', `/configurations/${created.id}`, {
        key: `config-stale-${randomUUID()}`,
        body: { expectedVersion: 1, prompt: 'Stale overwrite attempt.' },
      }),
      configParams(created.id)
    );
    await readError(staleResponse, 409, 'stale_version');

    const editReplayResponse = await routes.configuration.PATCH(
      kfRequest(token, 'PATCH', `/configurations/${created.id}`, {
        key: editKey,
        body: editBody,
      }),
      configParams(created.id)
    );
    const editReplay = await readJson<ConfigSummary>(editReplayResponse, 200);
    expect(editReplay.currentRevisionId).toBe(edited.currentRevisionId);

    const editConflictResponse = await routes.configuration.PATCH(
      kfRequest(token, 'PATCH', `/configurations/${created.id}`, {
        key: editKey,
        body: { expectedVersion: 2, prompt: 'Different payload under the same key.' },
      }),
      configParams(created.id)
    );
    await readError(editConflictResponse, 409, 'idempotency_conflict');

    const currentResponse = await routes.configuration.GET(
      kfRequest(token, 'GET', `/configurations/${created.id}`),
      configParams(created.id)
    );
    const current = await readJson<ConfigSummary>(currentResponse, 200);
    expect(current.version).toBe(2);
    expect(current.currentRevisionId).toBe(edited.currentRevisionId);

    expect(
      editedRevision.skills.some(
        skill => skill.text === skillText && skill.name === 'kfactory-planning'
      )
    ).toBe(true);
    expect(owner.id).toBeTruthy();
  });

  it('keeps a quick-fix clarification turn read-only, creates no PRD/group and refreshes stale edits', async () => {
    await useMemoryStore();
    const { owner, token } = await createOwnerToken();
    const config = await createConfiguration(
      token,
      quickFixWorkflow,
      `quick-config-${randomUUID()}`
    );
    const taskSummary = await createTask(
      token,
      config,
      {
        prompt: 'Fix the broken CSV export header.',
        units: [
          {
            id: 'fix',
            description: 'Correct the export header and add a regression check.',
          },
        ],
      },
      `quick-task-${randomUUID()}`
    );
    const taskId = taskSummary.id;
    const initialTask = await getTask(token, taskId);
    expect(initialTask.version).toBe(1);
    expect(initialTask.milestones).toEqual([]);
    expect(initialTask.units).toHaveLength(1);
    expect(initialTask.units[0]).toMatchObject({
      id: 'fix',
      version: 1,
      state: 'todo',
      description: 'Correct the export header and add a regression check.',
      checklist: [],
    });
    expect(initialTask.graph).toMatchObject({
      roots: ['fix'],
      children: { fix: [] },
      prerequisites: { fix: [] },
      joins: [],
      ready: ['fix'],
    });

    const documentsResponse = await routes.documents.GET(
      kfRequest(token, 'GET', `/tasks/${taskId}/documents`),
      taskParams(taskId)
    );
    const documentsBody = await readJson<{ documents: DocumentSummary[] }>(documentsResponse, 200);
    expect(documentsBody.documents).toEqual([]);

    const journalBeforeResponse = await routes.taskJournal.GET(
      kfRequest(token, 'GET', `/tasks/${taskId}/journal?limit=100`),
      taskParams(taskId)
    );
    const journalBefore = await readJson<{
      entries: Array<{ action: string; target: string }>;
      nextCursor: string | null;
    }>(journalBeforeResponse, 200);
    expect(journalBefore.entries).toHaveLength(1);
    expect(journalBefore.entries[0]?.action).toBe('create_task');
    expect(JSON.stringify(journalBefore)).not.toContain('Fix the broken CSV export header.');
    expect(JSON.stringify(journalBefore)).not.toContain('Correct the export header');

    const clarificationTask = await getTask(token, taskId);
    const clarificationTransitions = await getTransitions(token, taskId);
    const clarificationRevisionResponse = await routes.configurationRevision.GET(
      kfRequest(token, 'GET', `/configurations/${config.id}/revisions/${config.currentRevisionId}`),
      configRevisionParams(config.id, config.currentRevisionId)
    );
    const clarificationRevision = await readJson<ConfigRevision>(
      clarificationRevisionResponse,
      200
    );
    expect(clarificationRevision.workflow.decompositionStrategy).toBe('single_unit');
    expect(clarificationTask.version).toBe(1);
    expect(clarificationTransitions.units).toHaveLength(1);
    const journalAfterClarificationResponse = await routes.taskJournal.GET(
      kfRequest(token, 'GET', `/tasks/${taskId}/journal?limit=100`),
      taskParams(taskId)
    );
    const journalAfterClarification = await readJson<{
      entries: Array<{ action: string }>;
      nextCursor: string | null;
    }>(journalAfterClarificationResponse, 200);
    expect(journalAfterClarification.entries).toEqual(journalBefore.entries);

    const checklistBody = {
      expectedVersion: 1,
      units: [
        {
          id: 'fix',
          description: 'Correct the export header and add a regression check.',
          checklist: [{ id: 'verify', label: 'Run the focused export test', done: true }],
        },
      ],
    };
    const previewResponse = await routes.preview.POST(
      kfRequest(token, 'POST', `/tasks/${taskId}/preview`, { body: checklistBody }),
      taskParams(taskId)
    );
    const preview = await readJson<PreviewRead>(previewResponse, 200);
    expect(preview).toMatchObject({ changed: true, proposedVersion: 2 });
    expect(preview.changes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'checklist', id: 'verify', action: 'added' }),
      ])
    );
    expect(preview.graph).toMatchObject({ roots: ['fix'], joins: [] });

    const unchangedAfterPreview = await getTask(token, taskId);
    expect(unchangedAfterPreview.version).toBe(1);
    expect(unchangedAfterPreview.units[0]?.checklist).toEqual([]);

    const applyKey = `quick-checklist-${randomUUID()}`;
    const applyResponse = await routes.task.PATCH(
      kfRequest(token, 'PATCH', `/tasks/${taskId}`, { key: applyKey, body: checklistBody }),
      taskParams(taskId)
    );
    const applied = await readJson<TaskSummary>(applyResponse, 200);
    expect(applied.version).toBe(2);
    const checklistTask = await getTask(token, taskId);
    expect(checklistTask.milestones).toEqual([]);
    expect(checklistTask.units).toHaveLength(1);
    expect(checklistTask.units[0]).toMatchObject({
      id: 'fix',
      state: 'todo',
      description: 'Correct the export header and add a regression check.',
      checklist: [
        {
          id: 'verify',
          label: 'Run the focused export test',
          done: true,
          completedBy: owner.id,
        },
      ],
    });

    const applyReplayResponse = await routes.task.PATCH(
      kfRequest(token, 'PATCH', `/tasks/${taskId}`, { key: applyKey, body: checklistBody }),
      taskParams(taskId)
    );
    const applyReplay = await readJson<TaskSummary>(applyReplayResponse, 200);
    expect(applyReplay.version).toBe(2);

    const applyConflictResponse = await routes.task.PATCH(
      kfRequest(token, 'PATCH', `/tasks/${taskId}`, {
        key: applyKey,
        body: { expectedVersion: 1, prompt: 'Different payload for the same key.' },
      }),
      taskParams(taskId)
    );
    await readError(applyConflictResponse, 409, 'idempotency_conflict');

    const stalePreviewResponse = await routes.preview.POST(
      kfRequest(token, 'POST', `/tasks/${taskId}/preview`, { body: checklistBody }),
      taskParams(taskId)
    );
    await readError(stalePreviewResponse, 409, 'stale_version');

    const staleApplyResponse = await routes.task.PATCH(
      kfRequest(token, 'PATCH', `/tasks/${taskId}`, {
        key: `quick-stale-${randomUUID()}`,
        body: checklistBody,
      }),
      taskParams(taskId)
    );
    await readError(staleApplyResponse, 409, 'stale_version');

    const refreshedTask = await getTask(token, taskId);
    expect(refreshedTask.version).toBe(2);
    const refreshBody = {
      expectedVersion: refreshedTask.version,
      prompt: 'Fix the broken CSV export header with documented verification.',
    };
    const refreshPreviewResponse = await routes.preview.POST(
      kfRequest(token, 'POST', `/tasks/${taskId}/preview`, { body: refreshBody }),
      taskParams(taskId)
    );
    const refreshPreview = await readJson<PreviewRead>(refreshPreviewResponse, 200);
    expect(refreshPreview).toMatchObject({ changed: true, proposedVersion: 3 });
    expect(refreshPreview.changes).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: 'prompt', action: 'updated' })])
    );
    const refreshApplyResponse = await routes.task.PATCH(
      kfRequest(token, 'PATCH', `/tasks/${taskId}`, {
        key: `quick-refreshed-${randomUUID()}`,
        body: refreshBody,
      }),
      taskParams(taskId)
    );
    const refreshed = await readJson<TaskSummary>(refreshApplyResponse, 200);
    expect(refreshed.version).toBe(3);
    const finalTask = await getTask(token, taskId);
    expect(finalTask.prompt).toBe('Fix the broken CSV export header with documented verification.');
    expect(finalTask.milestones).toEqual([]);
    expect(finalTask.units).toHaveLength(1);
    expect(finalTask.units[0]?.checklist[0]?.done).toBe(true);

    const journalPageOneResponse = await routes.taskJournal.GET(
      kfRequest(token, 'GET', `/tasks/${taskId}/journal?limit=1`),
      taskParams(taskId)
    );
    const journalPageOne = await readJson<{
      entries: Array<{ action: string }>;
      nextCursor: string | null;
    }>(journalPageOneResponse, 200);
    expect(journalPageOne.entries).toHaveLength(1);
    expect(journalPageOne.nextCursor).not.toBeNull();
    const journalPageTwoResponse = await routes.taskJournal.GET(
      kfRequest(
        token,
        'GET',
        `/tasks/${taskId}/journal?limit=100&cursor=${encodeURIComponent(journalPageOne.nextCursor ?? '')}`
      ),
      taskParams(taskId)
    );
    const journalPageTwo = await readJson<{
      entries: Array<{ action: string; target: string }>;
      nextCursor: string | null;
    }>(journalPageTwoResponse, 200);
    const allJournalEntries = [...journalPageOne.entries, ...journalPageTwo.entries];
    expect(allJournalEntries.map(entry => entry.action).sort()).toEqual([
      'create_task',
      'revise_task',
      'revise_task',
    ]);
    expect(JSON.stringify(allJournalEntries)).not.toContain('broken CSV');
    expect(JSON.stringify(allJournalEntries)).not.toContain('Run the focused export test');
  });

  it('drives a two-milestone PRD task with a fresh client, branches, a join, revisions and messages', async () => {
    await useMemoryStore();
    const { tokenOne: ownerTokenOne, tokenTwo: ownerTokenTwo } = await createOwnerTokens();
    const config = await createConfiguration(
      ownerTokenOne,
      prdDrivenWorkflow,
      `structured-config-${randomUUID()}`
    );
    const taskSummary = await createTask(
      ownerTokenOne,
      config,
      {
        prompt: 'Plan and build the private export feature.',
        milestones: [
          {
            id: 'foundation',
            plan: 'Design the export API and persistence.',
            exitCriteria: 'Contract accepted and units A/B/C complete.',
          },
          { id: 'proof', outline: true },
        ],
        units: [
          {
            id: 'A',
            milestoneId: 'foundation',
            description: 'Define and document the export contract.',
            checklist: [{ id: 'draft-contract', label: 'Draft the contract document' }],
          },
          {
            id: 'B',
            milestoneId: 'foundation',
            description: 'Implement the export endpoint.',
            conditions: [{ condition: 'builtin:work_item_state', workItemId: 'A', state: 'done' }],
          },
          {
            id: 'C',
            milestoneId: 'foundation',
            description: 'Implement the export client.',
            conditions: [{ condition: 'builtin:work_item_state', workItemId: 'A', state: 'done' }],
          },
          {
            id: 'D',
            milestoneId: 'proof',
            description: 'Verify both branches together.',
            conditions: [
              { condition: 'builtin:work_item_state', workItemId: 'B', state: 'done' },
              { condition: 'builtin:work_item_state', workItemId: 'C', state: 'done' },
            ],
          },
        ],
      },
      `structured-task-${randomUUID()}`
    );
    const taskId = taskSummary.id;
    const createdTask = await getTask(ownerTokenOne, taskId);
    const initialRevisionId = createdTask.revisions[0]?.id;
    if (!initialRevisionId) throw new Error('Expected initial task revision');
    expect(createdTask.milestones).toEqual([
      {
        id: 'foundation',
        position: 0,
        plan: 'Design the export API and persistence.',
        exitCriteria: 'Contract accepted and units A/B/C complete.',
        outline: false,
      },
      { id: 'proof', position: 1, plan: null, exitCriteria: null, outline: true },
    ]);
    expect(createdTask.graph).toMatchObject({
      roots: ['A'],
      children: { A: ['B', 'C'], B: ['D'], C: ['D'], D: [] },
      prerequisites: { A: [], B: ['A'], C: ['A'], D: ['B', 'C'] },
      joins: ['D'],
      ready: ['A'],
    });
    expect(createdTask.units.find(unit => unit.id === 'B')).toMatchObject({
      state: 'draft',
      version: 1,
    });

    const journalResponse = await routes.taskJournal.GET(
      kfRequest(ownerTokenOne, 'GET', `/tasks/${taskId}/journal?limit=100`),
      taskParams(taskId)
    );
    const journalBefore = await readJson<{
      entries: Array<{ action: string }>;
      nextCursor: string | null;
    }>(journalResponse, 200);
    expect(journalBefore.entries).toHaveLength(1);

    const freshReadTask = await getTask(ownerTokenTwo, taskId);
    expect(freshReadTask.version).toBe(1);
    const freshReadTransitions = await getTransitions(ownerTokenTwo, taskId);
    expect(unitRead(freshReadTransitions, 'A')).toMatchObject({
      graphReady: true,
      readyTransitions: [],
    });
    expect(unitRead(freshReadTransitions, 'B')).toMatchObject({
      graphReady: false,
      readyTransitions: [],
    });
    expect(unitRead(freshReadTransitions, 'B').dependencyWaitingReasons).toHaveLength(1);
    expect(unitRead(freshReadTransitions, 'D').dependencyWaitingReasons).toHaveLength(2);
    const freshOpenQuestionsResponse = await routes.messages.GET(
      kfRequest(ownerTokenTwo, 'GET', `/tasks/${taskId}/messages?openQuestions=true`),
      taskParams(taskId)
    );
    await expect(readJson(freshOpenQuestionsResponse, 200)).resolves.toEqual({
      messages: [],
      nextCursor: null,
    });
    const journalAfterClarificationResponse = await routes.taskJournal.GET(
      kfRequest(ownerTokenTwo, 'GET', `/tasks/${taskId}/journal?limit=100`),
      taskParams(taskId)
    );
    const journalAfterClarification = await readJson<{
      entries: Array<{ action: string }>;
      nextCursor: string | null;
    }>(journalAfterClarificationResponse, 200);
    expect(journalAfterClarification.entries).toEqual(journalBefore.entries);
    expect((await getTask(ownerTokenTwo, taskId)).version).toBe(1);

    const prdContentV1 = '# Export PRD\n\n## Decisions\n- Export runs asynchronously.\n';
    const prd = await createDocument(ownerTokenTwo, taskId, `prd-create-${randomUUID()}`, {
      name: 'prd.md',
      role: 'prd',
      mediaType: 'text/markdown',
      content: prdContentV1,
    });
    expect(prd).toMatchObject({
      version: 1,
      currentRevision: { version: 1, role: 'prd', mediaType: 'text/markdown' },
    });
    const afterPrdTransitions = await getTransitions(ownerTokenTwo, taskId);
    expect(afterPrdTransitions.task.readyTransitions).toEqual(['plan']);
    expect(unitRead(afterPrdTransitions, 'A').readyTransitions).toEqual(['submit-plan']);
    expect(unitRead(afterPrdTransitions, 'B').readyTransitions).toEqual([]);
    expect(unitRead(afterPrdTransitions, 'D').readyTransitions).toEqual([]);

    const planTask = await fireTransition(ownerTokenOne, taskId, `plan-task-${randomUUID()}`, {
      target: { kind: 'task' },
      transitionId: 'plan',
      expectedVersion: 1,
    });
    expect(planTask).toMatchObject({ fired: true, taskVersion: 2, state: 'planned' });
    const submitPlanA = await fireTransition(ownerTokenOne, taskId, `submit-a-${randomUUID()}`, {
      target: { kind: 'unit', unitId: 'A' },
      transitionId: 'submit-plan',
      expectedVersion: 2,
      expectedUnitVersion: 1,
    });
    expect(submitPlanA).toMatchObject({
      fired: true,
      taskVersion: 3,
      state: 'implementing',
      unitVersion: 2,
    });

    const contract = await createDocument(
      ownerTokenOne,
      taskId,
      `contract-create-${randomUUID()}`,
      {
        name: 'contracts/export.md',
        role: 'contract',
        mediaType: 'text/markdown',
        content: '# Export contract\n\nrevision: 1\n',
      }
    );
    const publishResponse = await routes.artifacts.POST(
      kfRequest(ownerTokenOne, 'POST', `/tasks/${taskId}/artifacts`, {
        key: `publish-contract-${randomUUID()}`,
        body: { producerUnitId: 'A', documentRevisionId: contract.currentRevision.id },
      }),
      taskParams(taskId)
    );
    const publication = await readJson<PublicationSummary>(publishResponse, 201);
    expect(publication).toMatchObject({
      version: 1,
      acceptance: { status: 'pending', version: 0, accepted: false },
    });
    const acceptResponse = await routes.accept.POST(
      kfRequest(ownerTokenOne, 'POST', `/tasks/${taskId}/artifacts/${publication.id}/accept`, {
        key: `accept-contract-${randomUUID()}`,
        body: { expectedVersion: 0 },
      }),
      publicationParams(taskId, publication.id)
    );
    await readJson(acceptResponse, 200);
    const staleAcceptResponse = await routes.accept.POST(
      kfRequest(ownerTokenOne, 'POST', `/tasks/${taskId}/artifacts/${publication.id}/accept`, {
        key: `accept-stale-${randomUUID()}`,
        body: { expectedVersion: 0 },
      }),
      publicationParams(taskId, publication.id)
    );
    await readError(staleAcceptResponse, 409, 'stale_acceptance');

    const handoffResponse = await routes.handoffs.POST(
      kfRequest(ownerTokenOne, 'POST', `/tasks/${taskId}/handoffs`, {
        key: `structured-handoff-${randomUUID()}`,
        body: {
          unitId: 'A',
          expectedVersion: 0,
          kind: 'intermediate',
          summary: 'Contract revision 1 published.',
          notes: 'HANDOFF_PRIVATE_NOTE: accepted contract revision 1.',
          outputPublicationIds: [publication.id],
        },
      }),
      taskParams(taskId)
    );
    const handoff = await readJson<HandoffSummary>(handoffResponse, 201);
    expect(JSON.stringify(handoff)).not.toContain('HANDOFF_PRIVATE_NOTE');
    const validateA = await fireTransition(ownerTokenOne, taskId, `validate-a-${randomUUID()}`, {
      target: { kind: 'unit', unitId: 'A' },
      transitionId: 'validate',
      expectedVersion: 3,
      expectedUnitVersion: 2,
    });
    expect(validateA).toMatchObject({
      fired: true,
      taskVersion: 4,
      state: 'validating',
      unitVersion: 3,
    });
    await createDocument(ownerTokenOne, taskId, `validation-note-${randomUUID()}`, {
      name: 'validation-note.md',
      role: 'validation-note',
      content: 'Unit A contract handoff validated.',
    });
    const finishA = await fireTransition(ownerTokenOne, taskId, `finish-a-${randomUUID()}`, {
      target: { kind: 'unit', unitId: 'A' },
      transitionId: 'finish',
      expectedVersion: 4,
      expectedUnitVersion: 3,
    });
    expect(finishA).toMatchObject({
      fired: true,
      taskVersion: 5,
      state: 'done',
      unitVersion: 4,
    });

    const branchedTransitions = await getTransitions(ownerTokenTwo, taskId);
    expect(branchedTransitions.readyUnits).toEqual(['B', 'C']);
    expect(unitRead(branchedTransitions, 'B')).toMatchObject({
      graphReady: true,
      readyTransitions: ['submit-plan'],
    });
    expect(unitRead(branchedTransitions, 'C')).toMatchObject({
      graphReady: true,
      readyTransitions: ['submit-plan'],
    });
    expect(unitRead(branchedTransitions, 'D')).toMatchObject({
      graphReady: false,
      readyTransitions: [],
    });

    const detailBody = {
      expectedVersion: 5,
      milestones: [
        {
          id: 'foundation',
          plan: 'Design the export API and persistence.',
          exitCriteria: 'Contract accepted and units A/B/C complete.',
        },
        {
          id: 'proof',
          plan: 'Validate both branches together against the contract.',
          exitCriteria: 'Join D complete with a validation note.',
        },
      ],
    };
    const detailPreviewResponse = await routes.preview.POST(
      kfRequest(ownerTokenTwo, 'POST', `/tasks/${taskId}/preview`, { body: detailBody }),
      taskParams(taskId)
    );
    const detailPreview = await readJson<PreviewRead>(detailPreviewResponse, 200);
    expect(detailPreview).toMatchObject({ changed: true, proposedVersion: 6 });
    expect(
      detailPreview.changes.some(change => change.kind === 'milestone' && change.id === 'proof')
    ).toBe(true);
    expect((await getTask(ownerTokenTwo, taskId)).milestones[1]).toMatchObject({
      id: 'proof',
      outline: true,
      plan: null,
    });
    const detailApplyResponse = await routes.task.PATCH(
      kfRequest(ownerTokenTwo, 'PATCH', `/tasks/${taskId}`, {
        key: `detail-proof-${randomUUID()}`,
        body: detailBody,
      }),
      taskParams(taskId)
    );
    const detailApplied = await readJson<TaskSummary>(detailApplyResponse, 200);
    expect(detailApplied.version).toBe(6);
    const reopenedTask = await getTask(ownerTokenTwo, taskId);
    expect(reopenedTask.milestones[1]).toEqual({
      id: 'proof',
      position: 1,
      plan: 'Validate both branches together against the contract.',
      exitCriteria: 'Join D complete with a validation note.',
      outline: false,
    });
    expect(reopenedTask.units).toHaveLength(4);

    const oldRevisionResponse = await routes.taskRevisions.GET(
      kfRequest(ownerTokenTwo, 'GET', `/tasks/${taskId}/revisions/${initialRevisionId}`),
      taskRevisionParams(taskId, initialRevisionId)
    );
    const oldRevision = await readJson<TaskRead>(oldRevisionResponse, 200);
    expect(oldRevision.milestones[1]).toEqual({
      id: 'proof',
      position: 1,
      plan: null,
      exitCriteria: null,
      outline: true,
    });
    expect(oldRevision.version).toBe(1);

    const discoveryResponse = await routes.discovery.GET(
      kfRequest(ownerTokenTwo, 'GET', `/tasks/${taskId}/units/D/discovery`),
      discoveryParams(taskId, 'D')
    );
    const discovery = await readJson<DiscoveryRead>(discoveryResponse, 200);
    expect(discovery.dependencies.map(dependency => dependency.unitId)).toEqual(['B', 'C']);
    expect(
      discovery.unitResults.find(result => result.unitId === 'A')?.handoff?.currentRevision.version
    ).toBe(1);
    expect(JSON.stringify(discovery)).not.toContain('HANDOFF_PRIVATE_NOTE');
    const handoffReadResponse = await routes.handoff.GET(
      kfRequest(ownerTokenTwo, 'GET', `/tasks/${taskId}/handoffs/${handoff.id}`),
      handoffParams(taskId, handoff.id)
    );
    const handoffRead = await readJson<{ currentRevision: HandoffSummary['currentRevision'] }>(
      handoffReadResponse,
      200
    );
    expect(handoffRead.currentRevision.notes).toContain('HANDOFF_PRIVATE_NOTE');
    expect(handoffRead.currentRevision.outputPublicationIds).toEqual([publication.id]);
    const handoffOldRevisionResponse = await routes.handoffRevision.GET(
      kfRequest(
        ownerTokenTwo,
        'GET',
        `/tasks/${taskId}/handoffs/${handoff.id}/revisions/${handoff.currentRevision.id}`
      ),
      handoffRevisionParams(taskId, handoff.id, handoff.currentRevision.id)
    );
    await readJson(handoffOldRevisionResponse, 200);

    const prdContentV2 =
      '# Export PRD\n\n## Decisions\n- Export runs asynchronously.\n- Retention windows are explicit.\n\n## Open questions\n- Who owns cleanup?\n';
    const prdReviseResponse = await routes.document.PATCH(
      kfRequest(ownerTokenTwo, 'PATCH', `/tasks/${taskId}/documents/${prd.id}`, {
        key: `prd-revise-${randomUUID()}`,
        body: { expectedVersion: 1, content: prdContentV2 },
      }),
      documentParams(taskId, prd.id)
    );
    const prdRev2 = await readJson<DocumentSummary>(prdReviseResponse, 200);
    expect(prdRev2.version).toBe(2);
    const oldPrdRevisionResponse = await routes.documentRevision.GET(
      kfRequest(
        ownerTokenTwo,
        'GET',
        `/tasks/${taskId}/documents/${prd.id}/revisions/${prd.currentRevision.id}`
      ),
      documentRevisionParams(taskId, prd.id, prd.currentRevision.id)
    );
    const oldPrdRevision = await readJson<DocumentRevisionRead>(oldPrdRevisionResponse, 200);
    expect(oldPrdRevision.content).toBe(prdContentV1);
    const currentPrdRevisionResponse = await routes.documentRevision.GET(
      kfRequest(
        ownerTokenOne,
        'GET',
        `/tasks/${taskId}/documents/${prd.id}/revisions/${prdRev2.currentRevision.id}`
      ),
      documentRevisionParams(taskId, prd.id, prdRev2.currentRevision.id)
    );
    const currentPrdRevision = await readJson<DocumentRevisionRead>(
      currentPrdRevisionResponse,
      200
    );
    expect(currentPrdRevision.content).toBe(prdContentV2);
    expect(currentPrdRevision.content).not.toBe(oldPrdRevision.content);

    const questionResponse = await routes.messages.POST(
      kfRequest(ownerTokenOne, 'POST', `/tasks/${taskId}/messages`, {
        key: `question-${randomUUID()}`,
        body: {
          kind: 'question',
          body: 'QUESTION_PRIVATE: Which retention decision applies?',
          sourceUnitId: 'A',
          targetUnitId: 'B',
          documentRevisionId: prd.currentRevision.id,
        },
      }),
      taskParams(taskId)
    );
    const question = await readJson<MessageSummary>(questionResponse, 201);
    expect(question).toMatchObject({
      kind: 'question',
      threadId: question.id,
      replyToMessageId: null,
      documentId: prd.id,
      documentRevisionId: prd.currentRevision.id,
    });
    const openQuestionsResponse = await routes.messages.GET(
      kfRequest(ownerTokenTwo, 'GET', `/tasks/${taskId}/messages?openQuestions=true`),
      taskParams(taskId)
    );
    const openQuestions = await readJson<{ messages: MessageSummary[] }>(
      openQuestionsResponse,
      200
    );
    expect(openQuestions.messages.map(item => item.id)).toEqual([question.id]);
    const readQuestionResponse = await routes.message.GET(
      kfRequest(ownerTokenTwo, 'GET', `/tasks/${taskId}/messages/${question.id}`),
      messageParams(taskId, question.id)
    );
    const readQuestion = await readJson<MessageRead>(readQuestionResponse, 200);
    expect(readQuestion.body).toBe('QUESTION_PRIVATE: Which retention decision applies?');
    const replyResponse = await routes.messages.POST(
      kfRequest(ownerTokenTwo, 'POST', `/tasks/${taskId}/messages`, {
        key: `reply-${randomUUID()}`,
        body: {
          kind: 'reply',
          body: 'Use the decisions in PRD revision 2.',
          replyToMessageId: question.id,
          sourceUnitId: 'B',
          targetUnitId: 'A',
          documentRevisionId: prdRev2.currentRevision.id,
        },
      }),
      taskParams(taskId)
    );
    const reply = await readJson<MessageSummary>(replyResponse, 201);
    expect(reply).toMatchObject({
      kind: 'reply',
      threadId: question.id,
      replyToMessageId: question.id,
      documentRevisionId: prdRev2.currentRevision.id,
    });
    const noOpenQuestionsResponse = await routes.messages.GET(
      kfRequest(ownerTokenTwo, 'GET', `/tasks/${taskId}/messages?openQuestions=true`),
      taskParams(taskId)
    );
    await expect(readJson(noOpenQuestionsResponse, 200)).resolves.toEqual({
      messages: [],
      nextCursor: null,
    });
    expect((await getTask(ownerTokenTwo, taskId)).version).toBe(6);
  });

  it('runs maximum-safe-parallel assertions, withdrawal, contract invalidation, join and fresh-session resume', async () => {
    await useMemoryStore();
    const { owner, tokenOne: ownerTokenOne, tokenTwo: ownerTokenTwo } = await createOwnerTokens();
    const config = await createConfiguration(
      ownerTokenOne,
      maximumSafeParallelWorkflow,
      `parallel-config-${randomUUID()}`
    );
    const taskSummary = await createTask(
      ownerTokenOne,
      config,
      {
        prompt: 'Deliver the shared API change in parallel from one accepted contract.',
        units: [
          { id: 'P', description: 'Produce the contract and implementation plan.' },
          { id: 'B', description: 'Consume the contract on the service branch.' },
          { id: 'C', description: 'Consume the contract on the client branch.' },
          {
            id: 'D',
            description: 'Join both consumer branches.',
            conditions: [
              { condition: 'builtin:work_item_state', workItemId: 'B', state: 'done' },
              { condition: 'builtin:work_item_state', workItemId: 'C', state: 'done' },
            ],
          },
        ],
      },
      `parallel-task-${randomUUID()}`
    );
    const taskId = taskSummary.id;
    const contractV1Content = '# Contract\n\nrevision: 1\n- Async job submission\n';
    const contract = await createDocument(ownerTokenOne, taskId, `contract-${randomUUID()}`, {
      name: 'contracts/export.md',
      role: 'contract',
      mediaType: 'text/markdown',
      content: contractV1Content,
    });
    const publishV1Response = await routes.artifacts.POST(
      kfRequest(ownerTokenOne, 'POST', `/tasks/${taskId}/artifacts`, {
        key: `publish-v1-${randomUUID()}`,
        body: { producerUnitId: 'P', documentRevisionId: contract.currentRevision.id },
      }),
      taskParams(taskId)
    );
    const publicationV1 = await readJson<PublicationSummary>(publishV1Response, 201);
    expect(publicationV1).toMatchObject({ version: 1 });
    const acceptV1Response = await routes.accept.POST(
      kfRequest(ownerTokenOne, 'POST', `/tasks/${taskId}/artifacts/${publicationV1.id}/accept`, {
        key: `accept-v1-${randomUUID()}`,
        body: { expectedVersion: 0 },
      }),
      publicationParams(taskId, publicationV1.id)
    );
    await readJson(acceptV1Response, 200);

    for (const consumerUnitId of ['B', 'C']) {
      const pinResponse = await routes.consumers.POST(
        kfRequest(
          ownerTokenOne,
          'POST',
          `/tasks/${taskId}/artifacts/${publicationV1.id}/consumers`,
          {
            key: `pin-${consumerUnitId}-v1-${randomUUID()}`,
            body: { consumerUnitId, expectedConsumptionVersion: 0 },
          }
        ),
        publicationParams(taskId, publicationV1.id)
      );
      await readJson(pinResponse, 201);
    }
    const stalePinResponse = await routes.consumers.POST(
      kfRequest(ownerTokenOne, 'POST', `/tasks/${taskId}/artifacts/${publicationV1.id}/consumers`, {
        key: `pin-stale-${randomUUID()}`,
        body: { consumerUnitId: 'B', expectedConsumptionVersion: 0 },
      }),
      publicationParams(taskId, publicationV1.id)
    );
    await readError(stalePinResponse, 409, 'stale_version');

    const handoffV1Response = await routes.handoffs.POST(
      kfRequest(ownerTokenOne, 'POST', `/tasks/${taskId}/handoffs`, {
        key: `p-handoff-v1-${randomUUID()}`,
        body: {
          unitId: 'P',
          expectedVersion: 0,
          kind: 'intermediate',
          summary: 'Contract revision 1 published.',
          notes: 'HANDOFF_V1_PRIVATE: consumers pin revision 1.',
          outputPublicationIds: [publicationV1.id],
          implementationRefs: [{ kind: 'ref', value: 'planning-only' }],
        },
      }),
      taskParams(taskId)
    );
    const handoffV1 = await readJson<HandoffSummary>(handoffV1Response, 201);
    expect(handoffV1).toMatchObject({
      version: 1,
      currentRevision: { version: 1, outputPublicationIds: [publicationV1.id] },
    });

    const activate = await fireTransition(ownerTokenOne, taskId, `activate-${randomUUID()}`, {
      target: { kind: 'task' },
      transitionId: 'activate',
      expectedVersion: 1,
    });
    expect(activate).toMatchObject({ fired: true, taskVersion: 2, state: 'active' });
    const startB = await fireTransition(ownerTokenOne, taskId, `start-b-${randomUUID()}`, {
      target: { kind: 'unit', unitId: 'B' },
      transitionId: 'start-consumer',
      expectedVersion: 2,
      expectedUnitVersion: 1,
    });
    expect(startB).toMatchObject({
      fired: true,
      taskVersion: 3,
      state: 'implementing',
      unitVersion: 2,
    });
    const startC = await fireTransition(ownerTokenOne, taskId, `start-c-${randomUUID()}`, {
      target: { kind: 'unit', unitId: 'C' },
      transitionId: 'start-consumer',
      expectedVersion: 3,
      expectedUnitVersion: 1,
    });
    expect(startC).toMatchObject({
      fired: true,
      taskVersion: 4,
      state: 'implementing',
      unitVersion: 2,
    });
    const producerStillPlanned = await getTask(ownerTokenOne, taskId);
    expect(producerStillPlanned.units.find(unit => unit.id === 'P')?.state).toBe('planned');

    const beforeAssertion = await getTransitions(ownerTokenOne, taskId);
    expect(unitRead(beforeAssertion, 'B')).toMatchObject({
      state: 'implementing',
      readyTransitions: [],
    });
    expect(unitRead(beforeAssertion, 'B').waitingReasons).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'condition',
          conditionId: 'deployment-asserted',
          reason: 'manual_assertion_unsatisfied',
        }),
      ])
    );

    const simulationV1 = {
      contractPublicationId: publicationV1.id,
      environment: 'staging-sim',
      build: 'sim-build-1',
    };
    const assertBResponse = await routes.assertions.POST(
      kfRequest(ownerTokenOne, 'POST', `/tasks/${taskId}/assertions`, {
        key: `assert-b-v1-${randomUUID()}`,
        body: {
          target: { kind: 'unit', unitId: 'B' },
          conditionId: 'deployment-asserted',
          asserted: true,
          expectedVersion: 4,
          expectedAssertionVersion: 0,
          simulation: simulationV1,
        },
      }),
      taskParams(taskId)
    );
    const assertB = await readJson<AssertionResult>(assertBResponse, 201);
    expect(assertB).toMatchObject({ version: 1, asserted: true, taskVersion: 4 });
    expect(assertB.simulation).toMatchObject(simulationV1);
    const assertCResponse = await routes.assertions.POST(
      kfRequest(ownerTokenOne, 'POST', `/tasks/${taskId}/assertions`, {
        key: `assert-c-v1-${randomUUID()}`,
        body: {
          target: { kind: 'unit', unitId: 'C' },
          conditionId: 'deployment-asserted',
          asserted: true,
          expectedVersion: 4,
          expectedAssertionVersion: 0,
          simulation: simulationV1,
        },
      }),
      taskParams(taskId)
    );
    await readJson<AssertionResult>(assertCResponse, 201);
    const eligibleV1 = await getTransitions(ownerTokenOne, taskId);
    expect(unitRead(eligibleV1, 'B').readyTransitions).toEqual(['start-validation']);
    expect(unitRead(eligibleV1, 'C').readyTransitions).toEqual(['start-validation']);

    const withdrawBResponse = await routes.assertions.POST(
      kfRequest(ownerTokenOne, 'POST', `/tasks/${taskId}/assertions`, {
        key: `withdraw-b-v1-${randomUUID()}`,
        body: {
          target: { kind: 'unit', unitId: 'B' },
          conditionId: 'deployment-asserted',
          asserted: false,
          expectedVersion: 4,
          expectedAssertionVersion: 1,
        },
      }),
      taskParams(taskId)
    );
    const withdrawal = await readJson<AssertionResult>(withdrawBResponse, 201);
    expect(withdrawal).toMatchObject({ version: 2, asserted: false, taskVersion: 4 });
    const afterWithdrawal = await getTransitions(ownerTokenOne, taskId);
    expect(unitRead(afterWithdrawal, 'B').readyTransitions).toEqual([]);
    expect(unitRead(afterWithdrawal, 'B').waitingReasons).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'condition',
          conditionId: 'deployment-asserted',
          reason: 'manual_assertion_withdrawn',
        }),
      ])
    );
    expect(unitRead(afterWithdrawal, 'C').readyTransitions).toEqual(['start-validation']);

    const reassertBResponse = await routes.assertions.POST(
      kfRequest(ownerTokenOne, 'POST', `/tasks/${taskId}/assertions`, {
        key: `reassert-b-v1-${randomUUID()}`,
        body: {
          target: { kind: 'unit', unitId: 'B' },
          conditionId: 'deployment-asserted',
          asserted: true,
          expectedVersion: 4,
          expectedAssertionVersion: 2,
          simulation: simulationV1,
        },
      }),
      taskParams(taskId)
    );
    await readJson<AssertionResult>(reassertBResponse, 201);
    expect(unitRead(await getTransitions(ownerTokenOne, taskId), 'B').readyTransitions).toEqual([
      'start-validation',
    ]);

    const contractV2Content =
      '# Contract\n\nrevision: 2\n- Async job submission\n- Idempotency key required\n';
    const reviseV2Response = await routes.document.PATCH(
      kfRequest(ownerTokenOne, 'PATCH', `/tasks/${taskId}/documents/${contract.id}`, {
        key: `revise-contract-v2-${randomUUID()}`,
        body: { expectedVersion: 1, content: contractV2Content },
      }),
      documentParams(taskId, contract.id)
    );
    const contractV2 = await readJson<DocumentSummary>(reviseV2Response, 200);
    expect(contractV2.version).toBe(2);
    const publishV2Response = await routes.artifacts.POST(
      kfRequest(ownerTokenOne, 'POST', `/tasks/${taskId}/artifacts`, {
        key: `publish-v2-${randomUUID()}`,
        body: { producerUnitId: 'P', documentRevisionId: contractV2.currentRevision.id },
      }),
      taskParams(taskId)
    );
    const publicationV2 = await readJson<PublicationSummary>(publishV2Response, 201);
    expect(publicationV2.version).toBe(2);
    const acceptV2Response = await routes.accept.POST(
      kfRequest(ownerTokenOne, 'POST', `/tasks/${taskId}/artifacts/${publicationV2.id}/accept`, {
        key: `accept-v2-${randomUUID()}`,
        body: { expectedVersion: 0 },
      }),
      publicationParams(taskId, publicationV2.id)
    );
    await readJson(acceptV2Response, 200);

    const staleSimulation = await getTransitions(ownerTokenTwo, taskId);
    for (const unitId of ['B', 'C']) {
      const unit = unitRead(staleSimulation, unitId);
      expect(unit.readyTransitions).toEqual([]);
      expect(unit.waitingReasons).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'condition',
            conditionId: 'deployment-asserted',
            reason: 'simulation_contract_superseded',
          }),
          expect.objectContaining({
            kind: 'drift',
            reason: 'consumer_revalidation_required',
          }),
        ])
      );
      expect(unit.drift).toEqual([
        expect.objectContaining({
          blocking: true,
          requiredAction: 'revalidate',
          pinnedPublicationVersion: 1,
          latestPublicationVersion: 2,
        }),
      ]);
      expect(unit.assertions[0]?.simulation).toMatchObject(simulationV1);
    }
    const staleAdvance = await fireTransition(
      ownerTokenOne,
      taskId,
      `stale-advance-${randomUUID()}`,
      {
        target: { kind: 'unit', unitId: 'B' },
        expectedVersion: 4,
        expectedUnitVersion: 2,
      }
    );
    expect(staleAdvance).toMatchObject({ fired: false, state: 'implementing' });

    for (const consumerUnitId of ['B', 'C']) {
      const repinResponse = await routes.consumers.POST(
        kfRequest(
          ownerTokenOne,
          'POST',
          `/tasks/${taskId}/artifacts/${publicationV2.id}/consumers`,
          {
            key: `pin-${consumerUnitId}-v2-${randomUUID()}`,
            body: { consumerUnitId, expectedConsumptionVersion: 1 },
          }
        ),
        publicationParams(taskId, publicationV2.id)
      );
      await readJson(repinResponse, 201);
    }
    const reconciled = await getTransitions(ownerTokenTwo, taskId);
    for (const unitId of ['B', 'C']) {
      const unit = unitRead(reconciled, unitId);
      expect(unit.drift).toEqual([]);
      expect(unit.readyTransitions).toEqual([]);
      expect(unit.waitingReasons).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'condition',
            conditionId: 'deployment-asserted',
            reason: 'simulation_contract_superseded',
          }),
        ])
      );
    }

    const handoffV2Response = await routes.handoffs.POST(
      kfRequest(ownerTokenOne, 'POST', `/tasks/${taskId}/handoffs`, {
        key: `p-handoff-v2-${randomUUID()}`,
        body: {
          unitId: 'P',
          expectedVersion: 1,
          kind: 'final',
          summary: 'Contract revision 2 published.',
          notes: 'HANDOFF_V2_PRIVATE: consumers must repin to revision 2.',
          outputPublicationIds: [publicationV2.id],
          implementationRefs: [{ kind: 'ref', value: 'planning-only' }],
        },
      }),
      taskParams(taskId)
    );
    const handoffV2 = await readJson<HandoffSummary>(handoffV2Response, 201);
    expect(handoffV2).toMatchObject({
      id: handoffV1.id,
      version: 2,
      currentRevision: { version: 2, outputPublicationIds: [publicationV2.id] },
    });
    const discoveryResponse = await routes.discovery.GET(
      kfRequest(ownerTokenTwo, 'GET', `/tasks/${taskId}/units/D/discovery`),
      discoveryParams(taskId, 'D')
    );
    const discovery = await readJson<DiscoveryRead>(discoveryResponse, 200);
    expect(discovery.dependencies.map(dependency => dependency.unitId)).toEqual(['B', 'C']);
    const producerResult = discovery.unitResults.find(result => result.unitId === 'P');
    expect(producerResult?.handoff?.currentRevision.version).toBe(2);
    expect(producerResult?.outputs.map(output => output.id)).toEqual([publicationV2.id]);
    expect(JSON.stringify(discovery)).not.toContain('HANDOFF_V2_PRIVATE');
    const handoffCurrentResponse = await routes.handoff.GET(
      kfRequest(ownerTokenTwo, 'GET', `/tasks/${taskId}/handoffs/${handoffV1.id}`),
      handoffParams(taskId, handoffV1.id)
    );
    const handoffCurrent = await readJson<{
      currentRevision: HandoffSummary['currentRevision'];
      revisions: Array<{ id: string; version: number }>;
    }>(handoffCurrentResponse, 200);
    expect(handoffCurrent.currentRevision.notes).toContain('HANDOFF_V2_PRIVATE');
    expect(handoffCurrent.revisions.map(revision => revision.version)).toEqual([1, 2]);
    const handoffOldResponse = await routes.handoffRevision.GET(
      kfRequest(
        ownerTokenTwo,
        'GET',
        `/tasks/${taskId}/handoffs/${handoffV1.id}/revisions/${handoffV1.currentRevision.id}`
      ),
      handoffRevisionParams(taskId, handoffV1.id, handoffV1.currentRevision.id)
    );
    const handoffOld = await readJson<{ notes: string }>(handoffOldResponse, 200);
    expect(handoffOld.notes).toContain('HANDOFF_V1_PRIVATE');
    const handoffNewResponse = await routes.handoffRevision.GET(
      kfRequest(
        ownerTokenTwo,
        'GET',
        `/tasks/${taskId}/handoffs/${handoffV1.id}/revisions/${handoffV2.currentRevision.id}`
      ),
      handoffRevisionParams(taskId, handoffV1.id, handoffV2.currentRevision.id)
    );
    const handoffNew = await readJson<{ notes: string }>(handoffNewResponse, 200);
    expect(handoffNew.notes).toContain('HANDOFF_V2_PRIVATE');

    const oldContractRevisionResponse = await routes.documentRevision.GET(
      kfRequest(
        ownerTokenTwo,
        'GET',
        `/tasks/${taskId}/documents/${contract.id}/revisions/${contract.currentRevision.id}`
      ),
      documentRevisionParams(taskId, contract.id, contract.currentRevision.id)
    );
    const oldContractRevision = await readJson<DocumentRevisionRead>(
      oldContractRevisionResponse,
      200
    );
    expect(oldContractRevision.content).toBe(contractV1Content);
    const currentContractRevisionResponse = await routes.documentRevision.GET(
      kfRequest(
        ownerTokenTwo,
        'GET',
        `/tasks/${taskId}/documents/${contract.id}/revisions/${contractV2.currentRevision.id}`
      ),
      documentRevisionParams(taskId, contract.id, contractV2.currentRevision.id)
    );
    const currentContractRevision = await readJson<DocumentRevisionRead>(
      currentContractRevisionResponse,
      200
    );
    expect(currentContractRevision.content).toBe(contractV2Content);
    expect(currentContractRevision.content).not.toBe(oldContractRevision.content);

    const questionResponse = await routes.messages.POST(
      kfRequest(ownerTokenOne, 'POST', `/tasks/${taskId}/messages`, {
        key: `question-${randomUUID()}`,
        body: {
          kind: 'question',
          body: 'QUESTION_PRIVATE: Did the contract change for consumers?',
          sourceUnitId: 'B',
          targetUnitId: 'C',
          documentRevisionId: contract.currentRevision.id,
        },
      }),
      taskParams(taskId)
    );
    const question = await readJson<MessageSummary>(questionResponse, 201);
    const openQuestionsResponse = await routes.messages.GET(
      kfRequest(ownerTokenTwo, 'GET', `/tasks/${taskId}/messages?openQuestions=true`),
      taskParams(taskId)
    );
    const openQuestions = await readJson<{ messages: MessageSummary[] }>(
      openQuestionsResponse,
      200
    );
    expect(openQuestions.messages.map(item => item.id)).toEqual([question.id]);
    const readQuestionResponse = await routes.message.GET(
      kfRequest(ownerTokenTwo, 'GET', `/tasks/${taskId}/messages/${question.id}`),
      messageParams(taskId, question.id)
    );
    const readQuestion = await readJson<MessageRead>(readQuestionResponse, 200);
    expect(readQuestion.body).toContain('QUESTION_PRIVATE');
    const replyResponse = await routes.messages.POST(
      kfRequest(ownerTokenTwo, 'POST', `/tasks/${taskId}/messages`, {
        key: `reply-${randomUUID()}`,
        body: {
          kind: 'reply',
          body: 'Yes. Revision 2 requires an idempotency key and consumers must repin.',
          replyToMessageId: question.id,
          sourceUnitId: 'C',
          targetUnitId: 'B',
          documentRevisionId: contractV2.currentRevision.id,
        },
      }),
      taskParams(taskId)
    );
    const reply = await readJson<MessageSummary>(replyResponse, 201);
    expect(reply).toMatchObject({
      threadId: question.id,
      replyToMessageId: question.id,
      documentId: contract.id,
      documentRevisionId: contractV2.currentRevision.id,
    });
    const explainResponse = await routes.messages.POST(
      kfRequest(ownerTokenTwo, 'POST', `/tasks/${taskId}/messages`, {
        key: `explain-${randomUUID()}`,
        body: {
          kind: 'update',
          body: 'Contract revision 2 adds the idempotency key; repin before re-asserting.',
          documentRevisionId: contractV2.currentRevision.id,
        },
      }),
      taskParams(taskId)
    );
    const explanation = await readJson<MessageSummary>(explainResponse, 201);
    expect(explanation).toMatchObject({
      documentId: contract.id,
      documentRevisionId: contractV2.currentRevision.id,
    });
    expect((await getTransitions(ownerTokenTwo, taskId)).version).toBe(4);

    const simulationV2 = {
      contractPublicationId: publicationV2.id,
      environment: 'staging-sim',
      build: 'sim-build-2',
    };
    const reassertBV2Response = await routes.assertions.POST(
      kfRequest(ownerTokenOne, 'POST', `/tasks/${taskId}/assertions`, {
        key: `assert-b-v2-${randomUUID()}`,
        body: {
          target: { kind: 'unit', unitId: 'B' },
          conditionId: 'deployment-asserted',
          asserted: true,
          expectedVersion: 4,
          expectedAssertionVersion: 3,
          simulation: simulationV2,
        },
      }),
      taskParams(taskId)
    );
    await readJson<AssertionResult>(reassertBV2Response, 201);
    const assertCV2Response = await routes.assertions.POST(
      kfRequest(ownerTokenOne, 'POST', `/tasks/${taskId}/assertions`, {
        key: `assert-c-v2-${randomUUID()}`,
        body: {
          target: { kind: 'unit', unitId: 'C' },
          conditionId: 'deployment-asserted',
          asserted: true,
          expectedVersion: 4,
          expectedAssertionVersion: 1,
          simulation: simulationV2,
        },
      }),
      taskParams(taskId)
    );
    await readJson<AssertionResult>(assertCV2Response, 201);
    const eligibleV2 = await getTransitions(ownerTokenTwo, taskId);
    expect(unitRead(eligibleV2, 'B').readyTransitions).toEqual(['start-validation']);
    expect(unitRead(eligibleV2, 'C').readyTransitions).toEqual(['start-validation']);

    const validateB = await fireTransition(ownerTokenOne, taskId, `validate-b-${randomUUID()}`, {
      target: { kind: 'unit', unitId: 'B' },
      transitionId: 'start-validation',
      expectedVersion: 4,
      expectedUnitVersion: 2,
    });
    expect(validateB).toMatchObject({
      fired: true,
      taskVersion: 5,
      state: 'validating',
      unitVersion: 3,
    });
    const validateC = await fireTransition(ownerTokenOne, taskId, `validate-c-${randomUUID()}`, {
      target: { kind: 'unit', unitId: 'C' },
      transitionId: 'start-validation',
      expectedVersion: 5,
      expectedUnitVersion: 2,
    });
    expect(validateC).toMatchObject({
      fired: true,
      taskVersion: 6,
      state: 'validating',
      unitVersion: 3,
    });
    await createDocument(ownerTokenOne, taskId, `validation-note-${randomUUID()}`, {
      name: 'validation-note.md',
      role: 'validation-note',
      content: 'Both consumers validated against contract revision 2.',
    });
    const completeB = await fireTransition(ownerTokenOne, taskId, `complete-b-${randomUUID()}`, {
      target: { kind: 'unit', unitId: 'B' },
      transitionId: 'complete',
      expectedVersion: 6,
      expectedUnitVersion: 3,
    });
    expect(completeB).toMatchObject({
      fired: true,
      taskVersion: 7,
      state: 'done',
      unitVersion: 4,
    });
    const afterB = await getTransitions(ownerTokenTwo, taskId);
    expect(unitRead(afterB, 'D')).toMatchObject({ graphReady: false, readyTransitions: [] });
    expect(unitRead(afterB, 'D').dependencyWaitingReasons).toHaveLength(1);
    const completeC = await fireTransition(ownerTokenOne, taskId, `complete-c-${randomUUID()}`, {
      target: { kind: 'unit', unitId: 'C' },
      transitionId: 'complete',
      expectedVersion: 7,
      expectedUnitVersion: 3,
    });
    expect(completeC).toMatchObject({
      fired: true,
      taskVersion: 8,
      state: 'done',
      unitVersion: 4,
    });
    const afterBoth = await getTransitions(ownerTokenTwo, taskId);
    expect(unitRead(afterBoth, 'D')).toMatchObject({
      graphReady: true,
      readyTransitions: ['start-consumer'],
    });

    const startD = await fireTransition(ownerTokenOne, taskId, `start-d-${randomUUID()}`, {
      target: { kind: 'unit', unitId: 'D' },
      transitionId: 'start-consumer',
      expectedVersion: 8,
      expectedUnitVersion: 1,
    });
    expect(startD).toMatchObject({
      fired: true,
      taskVersion: 9,
      state: 'implementing',
      unitVersion: 2,
    });
    const assertDResponse = await routes.assertions.POST(
      kfRequest(ownerTokenOne, 'POST', `/tasks/${taskId}/assertions`, {
        key: `assert-d-${randomUUID()}`,
        body: {
          target: { kind: 'unit', unitId: 'D' },
          conditionId: 'deployment-asserted',
          asserted: true,
          expectedVersion: 9,
          expectedAssertionVersion: 0,
          simulation: simulationV2,
        },
      }),
      taskParams(taskId)
    );
    await readJson<AssertionResult>(assertDResponse, 201);
    const validateD = await fireTransition(ownerTokenOne, taskId, `validate-d-${randomUUID()}`, {
      target: { kind: 'unit', unitId: 'D' },
      transitionId: 'start-validation',
      expectedVersion: 9,
      expectedUnitVersion: 2,
    });
    expect(validateD).toMatchObject({
      fired: true,
      taskVersion: 10,
      state: 'validating',
      unitVersion: 3,
    });
    const completeD = await fireTransition(ownerTokenOne, taskId, `complete-d-${randomUUID()}`, {
      target: { kind: 'unit', unitId: 'D' },
      transitionId: 'complete',
      expectedVersion: 10,
      expectedUnitVersion: 3,
    });
    expect(completeD).toMatchObject({
      fired: true,
      taskVersion: 11,
      state: 'done',
      unitVersion: 4,
    });

    const startP = await fireTransition(ownerTokenOne, taskId, `start-p-${randomUUID()}`, {
      target: { kind: 'unit', unitId: 'P' },
      transitionId: 'start-consumer',
      expectedVersion: 11,
      expectedUnitVersion: 1,
    });
    expect(startP).toMatchObject({
      fired: true,
      taskVersion: 12,
      state: 'implementing',
      unitVersion: 2,
    });
    const assertPResponse = await routes.assertions.POST(
      kfRequest(ownerTokenOne, 'POST', `/tasks/${taskId}/assertions`, {
        key: `assert-p-${randomUUID()}`,
        body: {
          target: { kind: 'unit', unitId: 'P' },
          conditionId: 'deployment-asserted',
          asserted: true,
          expectedVersion: 12,
          expectedAssertionVersion: 0,
          simulation: simulationV2,
        },
      }),
      taskParams(taskId)
    );
    await readJson<AssertionResult>(assertPResponse, 201);
    const validateP = await fireTransition(ownerTokenOne, taskId, `validate-p-${randomUUID()}`, {
      target: { kind: 'unit', unitId: 'P' },
      transitionId: 'start-validation',
      expectedVersion: 12,
      expectedUnitVersion: 2,
    });
    expect(validateP).toMatchObject({
      fired: true,
      taskVersion: 13,
      state: 'validating',
      unitVersion: 3,
    });
    const completeP = await fireTransition(ownerTokenOne, taskId, `complete-p-${randomUUID()}`, {
      target: { kind: 'unit', unitId: 'P' },
      transitionId: 'complete',
      expectedVersion: 13,
      expectedUnitVersion: 3,
    });
    expect(completeP).toMatchObject({
      fired: true,
      taskVersion: 14,
      state: 'done',
      unitVersion: 4,
    });
    const completeTask = await fireTransition(
      ownerTokenOne,
      taskId,
      `complete-task-${randomUUID()}`,
      {
        target: { kind: 'task' },
        transitionId: 'complete',
        expectedVersion: 14,
      }
    );
    expect(completeTask).toMatchObject({ fired: true, taskVersion: 15, state: 'done' });

    await cloudDb
      .update(kilocode_users)
      .set({ can_access_factory: false })
      .where(eq(kilocode_users.id, owner.id));
    const revokedTaskResponse = await routes.task.GET(
      kfRequest(ownerTokenOne, 'GET', `/tasks/${taskId}`),
      taskParams(taskId)
    );
    expect(revokedTaskResponse.status).toBe(404);
    expect(revokedTaskResponse.headers.get('cache-control')).toBe('private, no-store');
    await expect(revokedTaskResponse.text()).resolves.toBe('');
    const revokedWriteResponse = await routes.task.PATCH(
      kfRequest(ownerTokenOne, 'PATCH', `/tasks/${taskId}`, {
        key: `revoked-write-${randomUUID()}`,
        body: { expectedVersion: 15, prompt: 'Revoked write.' },
      }),
      taskParams(taskId)
    );
    expect(revokedWriteResponse.status).toBe(404);
    const revokedFreshResponse = await routes.task.GET(
      kfRequest(ownerTokenTwo, 'GET', `/tasks/${taskId}`),
      taskParams(taskId)
    );
    expect(revokedFreshResponse.status).toBe(404);
  });
});
