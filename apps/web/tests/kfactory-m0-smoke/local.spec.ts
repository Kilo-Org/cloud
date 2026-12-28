import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { test, expect, type APIRequestContext } from '@playwright/test';
import { organizations, organization_memberships } from '@kilocode/db/schema';
import { kfactoryViewerPrimaryBaseUrl } from '../kfactory-viewer/env';
import type { FakeBlobServer } from '../kfactory-viewer/fake-blob-server';
import type { FakeUtsServer } from '../kfactory-viewer/fake-uts-server';
import {
  apiCall,
  createViewerDb,
  createViewerOwner,
  setFactoryPermission,
  seedViewerScenario,
  setupViewerStorage,
  setupViewerUts,
  storageStateFor,
  trackKFactoryApiWrites,
  viewerText,
  type ViewerOwner,
  type ViewerScenario,
} from '../kfactory-viewer/fixture';
import { writeBrowserCases } from '../../src/lib/kfactory/m0-smoke/report';
import type { TaskTransitionsRead } from '../../src/lib/kfactory/m0-smoke/api-types';
import type {
  SmokeCaseResult,
  SmokeConfigurationManifest,
  SmokeManifest,
  SmokeTaskManifest,
  SmokeTransitionTargetManifest,
} from '../../src/lib/kfactory/m0-smoke/types';
import {
  DESKTOP_VIEWPORT,
  checkCrossWorkspaceViewer,
  checkDeniedActorViewer,
  checkWorkspaceViewer,
  recordBrowserCase,
} from './browser-checks';

test.describe.configure({ mode: 'serial' });

const localReportDir = path.resolve(
  process.cwd(),
  process.env.KFACTORY_M0_LOCAL_REPORT_DIR ?? 'test-results/kfactory-m0-smoke-local'
);
const screenshotDir = path.join(localReportDir, 'browser');
const baseUrl = kfactoryViewerPrimaryBaseUrl();
const cases: SmokeCaseResult[] = [];

let blobServer: FakeBlobServer;
let utsServer: FakeUtsServer;
let grantee: ViewerOwner;
let deniedOwner: ViewerOwner;
let scenario: ViewerScenario;
let manifest: SmokeManifest;

type JournalResponse = {
  entries: Array<{
    action: string;
    actor?: { kind?: string; userId?: string | null };
    version?: number | null;
  }>;
};

type MessagesResponse = {
  messages: Array<{
    id: string;
    kind: string;
    threadId: string;
    replyToMessageId: string | null;
    sourceUnitId: string | null;
    targetUnitId: string | null;
  }>;
};

type DocumentListResponse = {
  documents: Array<{
    id: string;
    name: string;
    scope: 'task' | 'milestone' | 'unit';
    unitId: string | null;
    milestoneId?: string;
    version: number;
    currentRevision: {
      id: string;
      version: number;
      role: string | null;
      mediaType: string;
    };
  }>;
};

function journalEntries(entries: JournalResponse['entries']) {
  return entries.map(entry => ({
    action: entry.action,
    actorKind: entry.actor?.kind ?? null,
    actorUserId: entry.actor?.userId ?? null,
    version: entry.version ?? null,
  }));
}

function transitionManifests(transitions: TaskTransitionsRead): SmokeTransitionTargetManifest[] {
  const mapTarget = (target: TaskTransitionsRead['task']): SmokeTransitionTargetManifest => ({
    target:
      target.target.kind === 'unit'
        ? { kind: 'unit', unitId: target.target.unitId ?? '' }
        : { kind: 'task' },
    state: target.state,
    readyTransitions: [...target.readyTransitions],
    waitingReasons: target.waitingReasons.map(reason => ({
      kind: reason.kind,
      conditionId: reason.conditionId ?? null,
      status: reason.status ?? null,
      reason: reason.reason ?? null,
    })),
  });
  return [mapTarget(transitions.task), ...transitions.units.map(mapTarget)];
}

function configurationManifest(
  workspaceKey: SmokeConfigurationManifest['workspaceKey']
): SmokeConfigurationManifest {
  return {
    id: scenario.quickConfiguration.id,
    label: 'quick configuration',
    workspaceKey,
    version: scenario.quickConfigurationV2.version,
    currentRevisionId: scenario.quickConfigurationV2.currentRevisionId,
    current: {
      revisionId: scenario.quickConfigurationV2.currentRevisionId,
      version: scenario.quickConfigurationV2.version,
      prompt: viewerText.quickConfigPromptV2,
      skills: [],
      workflow: {
        decompositionStrategy: 'single_unit',
        consumerChangePolicy: 'notify',
        documentRoles: [],
        taskMachineVersion: 1,
        unitMachineVersion: 1,
      },
    },
    historical: [
      {
        revisionId: scenario.quickConfigurationRevisionV1.id,
        version: 1,
        prompt: scenario.quickConfigurationRevisionV1.prompt,
        skills: [],
        workflow: {
          decompositionStrategy: 'single_unit',
          consumerChangePolicy: 'notify',
          documentRoles: [],
          taskMachineVersion: 1,
          unitMachineVersion: 1,
        },
      },
    ],
  };
}

async function buildManifest(
  api: APIRequestContext,
  owner: ViewerOwner,
  organizationId: string
): Promise<SmokeManifest> {
  const quickJournal = await apiCall<JournalResponse>(
    api,
    'GET',
    `/api/kfactory/tasks/${scenario.quickTaskV1.id}/journal?limit=100`
  );
  const featureJournal = await apiCall<JournalResponse>(
    api,
    'GET',
    `/api/kfactory/tasks/${scenario.featureTaskV1.id}/journal?limit=100`
  );
  const messages = await apiCall<MessagesResponse>(
    api,
    'GET',
    `/api/kfactory/tasks/${scenario.featureTaskV1.id}/messages?limit=100`
  );
  const quickTransitions = await apiCall<TaskTransitionsRead>(
    api,
    'GET',
    `/api/kfactory/tasks/${scenario.quickTaskV1.id}/transitions`
  );
  const featureTransitions = await apiCall<TaskTransitionsRead>(
    api,
    'GET',
    `/api/kfactory/tasks/${scenario.featureTaskV1.id}/transitions`
  );
  const bodyById = new Map<string, string>();
  bodyById.set(scenario.question.id, viewerText.questionBody);
  bodyById.set(scenario.openQuestion.id, viewerText.openQuestionBody);
  const reply = messages.messages.find(message => message.kind === 'reply');
  if (reply) bodyById.set(reply.id, viewerText.replyBody);

  const documentsResponse = await apiCall<DocumentListResponse>(
    api,
    'GET',
    `/api/kfactory/tasks/${scenario.featureTaskV1.id}/documents?status=all&limit=100`
  );
  const scopedDocuments: SmokeTaskManifest['documents'] = [];
  for (const document of documentsResponse.documents) {
    if (document.scope === 'task') continue;
    if (
      !(
        (document.scope === 'unit' && document.unitId === 'D') ||
        (document.scope === 'milestone' && document.milestoneId === 'foundation')
      )
    ) {
      continue;
    }
    const detail = await apiCall<{ content: string }>(
      api,
      'GET',
      `/api/kfactory/tasks/${scenario.featureTaskV1.id}/documents/${document.id}`
    );
    scopedDocuments.push({
      id: document.id,
      name: document.name,
      scope: document.scope,
      scopeId: document.scope === 'unit' ? document.unitId : (document.milestoneId ?? null),
      role: document.currentRevision.role,
      mediaType: document.currentRevision.mediaType,
      version: document.version,
      retiredAt: null,
      current: {
        revisionId: document.currentRevision.id,
        version: document.currentRevision.version,
        content: detail.content,
        role: document.currentRevision.role,
        mediaType: document.currentRevision.mediaType,
      },
      historical: [],
    });
  }

  const quickTask: SmokeTaskManifest = {
    id: scenario.quickTaskV1.id,
    label: 'quick task',
    workspaceKey: 'a-personal',
    version: scenario.quickTaskV2.version,
    currentRevisionId: scenario.quickTaskV2.currentRevisionId,
    currentPrompt: viewerText.quickPromptV2,
    currentState: 'todo',
    historical: [
      {
        revisionId: scenario.quickTaskV1.currentRevisionId,
        version: 1,
        prompt: viewerText.quickPromptV1,
        state: 'open',
        milestones: [],
        units: [],
      },
    ],
    milestones: [],
    units: [
      {
        id: 'only',
        milestoneId: null,
        description: viewerText.quickUnitV2,
        state: 'todo',
        version: 2,
        checklist: [{ id: 'check-1', label: viewerText.quickChecklist, done: false }],
        conditions: [],
      },
    ],
    documents: [],
    handoffs: [],
    messages: [],
    transitions: transitionManifests(quickTransitions),
    journalEntries: journalEntries(quickJournal.entries),
    journalNextCursor: null,
  };

  const featureTask: SmokeTaskManifest = {
    id: scenario.featureTaskV1.id,
    label: 'feature task',
    workspaceKey: 'a-personal',
    version: scenario.featureTaskV2.version,
    currentRevisionId: scenario.featureTaskV2.currentRevisionId,
    currentPrompt: viewerText.featurePromptV2,
    currentState: 'open',
    historical: [
      {
        revisionId: scenario.featureTaskV1.currentRevisionId,
        version: 1,
        prompt: viewerText.featurePromptV1,
        state: 'open',
        milestones: [],
        units: [],
      },
    ],
    milestones: [
      {
        id: 'foundation',
        plan: 'Implement the foundation unit.',
        exitCriteria: 'Foundation exits when the API round-trips.',
        outline: false,
      },
      { id: 'proof', plan: null, exitCriteria: null, outline: true },
    ],
    units: [
      {
        id: 'A',
        milestoneId: 'foundation',
        description: 'Implement the task store.',
        state: 'pending',
        version: 1,
        checklist: [],
        conditions: [],
      },
      {
        id: 'B',
        milestoneId: 'foundation',
        description: 'Implement task reads.',
        state: 'pending',
        version: 1,
        checklist: [],
        conditions: [],
      },
      {
        id: 'C',
        milestoneId: 'foundation',
        description: 'Implement task edits.',
        state: 'pending',
        version: 1,
        checklist: [],
        conditions: [],
      },
      {
        id: 'D',
        milestoneId: 'proof',
        description: 'Verify both branches together.',
        state: 'pending',
        version: 1,
        checklist: [],
        conditions: [],
      },
    ],
    documents: [
      {
        id: scenario.featureDocumentV1.id,
        name: 'docs/prd.md',
        scope: 'task',
        scopeId: null,
        role: null,
        mediaType: 'text/markdown',
        version: scenario.featureDocumentV2.version,
        retiredAt: null,
        current: {
          revisionId: scenario.featureDocumentV2.currentRevision.id,
          version: 2,
          content: viewerText.featureDocV2,
          role: null,
          mediaType: 'text/markdown',
        },
        historical: [
          {
            revisionId: scenario.featureDocumentV1.currentRevision.id,
            version: 1,
            content: viewerText.featureDocV1,
            role: null,
            mediaType: 'text/markdown',
          },
        ],
      },
      ...scopedDocuments,
    ],
    handoffs: [
      {
        id: scenario.handoffV2.id,
        unitId: 'A',
        version: scenario.handoffV2.version,
        current: {
          revisionId: scenario.handoffV2.currentRevision.id,
          version: 2,
          kind: 'final',
          summary: viewerText.handoffSummaryV2,
          notes: viewerText.handoffNotesV2,
          outputPublicationIds: [],
        },
        historical: [
          {
            revisionId: scenario.handoffV1.currentRevision.id,
            version: 1,
            kind: 'intermediate',
            summary: viewerText.handoffSummaryV1,
            notes: viewerText.handoffNotesV1,
            outputPublicationIds: [],
          },
        ],
      },
    ],
    messages: messages.messages
      .filter(message => bodyById.has(message.id))
      .map(message => ({
        id: message.id,
        kind: message.kind,
        body: bodyById.get(message.id) ?? '',
        replyToMessageId: message.replyToMessageId,
        threadId: message.threadId,
        sourceUnitId: message.sourceUnitId,
        targetUnitId: message.targetUnitId,
      })),
    transitions: transitionManifests(featureTransitions),
    journalEntries: journalEntries(featureJournal.entries),
    journalNextCursor: null,
  };

  const scopeHeaders = { 'X-KiloCode-OrganizationId': organizationId };
  const orgConfiguration = await apiCall<{
    id: string;
    version: number;
    currentRevisionId: string;
  }>(api, 'POST', '/api/kfactory/configurations', {}, scopeHeaders);
  const orgTask = await apiCall<{
    id: string;
    version: number;
    currentRevisionId: string;
  }>(
    api,
    'POST',
    '/api/kfactory/tasks',
    {
      configurationId: orgConfiguration.id,
      configurationRevisionId: orgConfiguration.currentRevisionId,
      prompt: 'Organization viewer prompt.',
      units: [{ id: 'A', description: 'Organization viewer unit.' }],
    },
    scopeHeaders
  );
  const orgJournal = await apiCall<JournalResponse>(
    api,
    'GET',
    `/api/kfactory/tasks/${orgTask.id}/journal?limit=100`,
    undefined,
    scopeHeaders
  );
  const orgTransitions = await apiCall<TaskTransitionsRead>(
    api,
    'GET',
    `/api/kfactory/tasks/${orgTask.id}/transitions`,
    undefined,
    scopeHeaders
  );
  const orgTaskManifest: SmokeTaskManifest = {
    id: orgTask.id,
    label: 'organization task',
    workspaceKey: 'a-x',
    version: orgTask.version,
    currentRevisionId: orgTask.currentRevisionId,
    currentPrompt: 'Organization viewer prompt.',
    currentState: 'open',
    historical: [],
    milestones: [],
    units: [
      {
        id: 'A',
        milestoneId: null,
        description: 'Organization viewer unit.',
        state: 'pending',
        version: 1,
        checklist: [],
        conditions: [],
      },
    ],
    documents: [],
    handoffs: [],
    messages: [],
    transitions: transitionManifests(orgTransitions),
    journalEntries: journalEntries(orgJournal.entries),
    journalNextCursor: null,
  };

  return {
    version: 1,
    runId: randomUUID(),
    createdAt: new Date().toISOString(),
    baseUrl,
    skillVersion: 'kfactory-planning@2',
    deploymentSha: null,
    schemaMigrations: null,
    organizations: { x: organizationId, y: randomUUID() },
    workspaces: {
      'a-personal': {
        workspaceKey: 'a-personal',
        scope: { kind: 'personal' },
        viewerPath: '/kfactory',
        configurations: [configurationManifest('a-personal')],
        tasks: [quickTask, featureTask],
        deniedTaskIds: [orgTask.id],
        deniedConfigurationIds: [orgConfiguration.id],
      },
      'a-x': {
        workspaceKey: 'a-x',
        scope: { kind: 'organization', organizationId },
        viewerPath: `/organizations/${organizationId}/kfactory`,
        configurations: [],
        tasks: [orgTaskManifest],
        deniedTaskIds: [quickTask.id, featureTask.id],
        deniedConfigurationIds: [scenario.quickConfiguration.id, scenario.featureConfiguration.id],
      },
    },
  };
}

test.beforeAll(async ({ playwright }) => {
  mkdirSync(screenshotDir, { recursive: true });
  blobServer = await setupViewerStorage();
  utsServer = await setupViewerUts();
  const { db, close } = createViewerDb();
  const organizationId = randomUUID();
  try {
    grantee = await createViewerOwner(db, 'm0-grantee');
    deniedOwner = await createViewerOwner(db, 'm0-denied', { isAdmin: false });
    await setFactoryPermission(db, deniedOwner.id, false);
    await db.insert(organizations).values({
      id: organizationId,
      name: 'Playwright M0 Smoke Organization',
      created_by_kilo_user_id: grantee.id,
    });
    await db.insert(organization_memberships).values({
      organization_id: organizationId,
      kilo_user_id: grantee.id,
      role: 'member',
    });
  } finally {
    await close();
  }
  const api = await playwright.request.newContext({
    baseURL: baseUrl,
    storageState: storageStateFor(grantee),
  });
  try {
    scenario = await seedViewerScenario(api);
    manifest = await buildManifest(api, grantee, organizationId);
  } finally {
    await api.dispose();
  }
});

test.afterAll(async () => {
  writeBrowserCases(localReportDir, cases);
  await blobServer?.close();
  await utsServer?.close();
});

test('local viewer checks pass for personal and organization manifest workspaces', async ({
  browser,
}) => {
  const context = await browser.newContext({
    baseURL: baseUrl,
    storageState: storageStateFor(grantee),
    viewport: DESKTOP_VIEWPORT,
  });
  const page = await context.newPage();
  const writes = trackKFactoryApiWrites(context);
  try {
    for (const workspace of Object.values(manifest.workspaces)) {
      if (!workspace) continue;
      await recordBrowserCase(
        cases,
        {
          id: `browser.local.${workspace.workspaceKey}`,
          area: 'viewer',
          title: `Local viewer checks for ${workspace.workspaceKey}`,
          expected:
            'sidebar placement, manifest prompts/documents/handoffs/messages/journal, hard reload and read-only viewer verified',
        },
        () =>
          checkWorkspaceViewer({
            page,
            baseUrl,
            manifest,
            workspace,
            screenshotDir,
          })
      );
    }
    expect(writes).toEqual([]);
  } finally {
    await context.close();
  }
});

test('local cross-workspace deep links deny foreign tasks without leaking content', async ({
  browser,
}) => {
  const context = await browser.newContext({
    baseURL: baseUrl,
    storageState: storageStateFor(grantee),
    viewport: DESKTOP_VIEWPORT,
  });
  const page = await context.newPage();
  const writes = trackKFactoryApiWrites(context);
  try {
    for (const workspace of Object.values(manifest.workspaces)) {
      if (!workspace) continue;
      await recordBrowserCase(
        cases,
        {
          id: `browser.local.${workspace.workspaceKey}.cross-workspace`,
          area: 'viewer',
          title: `Local cross-workspace denial for ${workspace.workspaceKey}`,
          expected: 'foreign task deep link shows a non-disclosing state without manifest content',
        },
        async () => {
          const result = await checkCrossWorkspaceViewer({
            page,
            baseUrl,
            manifest,
            workspace,
            screenshotDir,
          });
          return { actual: result.actual, details: result.details };
        }
      );
    }
    expect(writes).toEqual([]);
  } finally {
    await context.close();
  }
});

test('local ungranted account hides navigation and is denied the viewer', async ({ browser }) => {
  const context = await browser.newContext({
    baseURL: baseUrl,
    storageState: storageStateFor(deniedOwner),
    viewport: DESKTOP_VIEWPORT,
  });
  const page = await context.newPage();
  const writes = trackKFactoryApiWrites(context);
  try {
    await recordBrowserCase(
      cases,
      {
        id: 'browser.local.ungranted.denied',
        area: 'viewer',
        title: 'Local ungranted account is denied the viewer',
        expected:
          'no KFactory sidebar or popup entry; personal, task and organization viewer routes denied without content leaks',
      },
      () =>
        checkDeniedActorViewer({
          page,
          baseUrl,
          manifest,
          screenshotDir,
        })
    );
    expect(writes).toEqual([]);
  } finally {
    await context.close();
  }
});
