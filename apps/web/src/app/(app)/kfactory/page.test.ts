import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import React from 'react';
import { renderToPipeableStream, renderToStaticMarkup } from 'react-dom/server';
import { SessionCheckUnavailableError } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import type { KFactoryViewerData } from './viewer-data';

const mockGetUserFromAuth = jest.fn();
const mockResolveWorkspaceAccess = jest.fn();
const mockKfactoryPageSelection = jest.fn();
const mockLoadKFactoryViewer = jest.fn();
const mockRedirect = jest.fn((path: string) => {
  throw new Error(`Redirect to ${path}`);
});

(globalThis as typeof globalThis & { React: typeof React }).React = React;

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn() }),
  notFound: () => {
    throw new Error('Not found');
  },
  redirect: mockRedirect,
}));
jest.mock('next/headers', () => ({
  headers: async () => new Headers(),
}));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({ getUserFromAuth: mockGetUserFromAuth }));
jest.mock('@/lib/kfactory/workspace', () => ({
  kfactoryPageSelection: mockKfactoryPageSelection,
  resolveKFactoryWorkspaceAccess: mockResolveWorkspaceAccess,
}));
jest.mock('./viewer-data', () => ({ loadKFactoryViewer: mockLoadKFactoryViewer }));
jest.mock('@/components/SetPageTitle', () => ({
  SetPageTitle: ({ title, children }: { title: string; children?: React.ReactNode }) =>
    React.createElement('div', null, React.createElement('h1', null, title), children),
}));
jest.mock('@/components/SetPageActions', () => ({
  SetPageActions: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', null, children),
}));
jest.mock('react-markdown', () => ({
  __esModule: true,
  default: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', null, children),
}));
jest.mock('remark-gfm', () => ({ __esModule: true, default: () => undefined }));

const user = { id: 'oauth/factory-user', is_admin: true };
const personalOwnerId = `user:${user.id}`;

const emptyViewerData: KFactoryViewerData = {
  status: 'ready',
  configurations: [],
  tasks: [],
  configuration: { kind: 'none' },
  task: { kind: 'none' },
};

const untrusted = {
  prompt:
    '<script>alert("prompt")</script>\n[click](https://evil.example/private) https://provider.example/secret',
  milestonePlan: '<img src=x onerror=alert(1)>',
  milestoneExit: '<svg onload=alert(1)>exit</svg>',
  unitDescription: '<iframe src="https://evil.example"></iframe>',
  checklistLabel: '<b onmouseover=alert(1)>checklist</b>',
  documentName: '<object data="https://evil.example/document"></object>',
  documentContent: '<script>alert("document")</script>\nOld document text',
  messageBody: '<a href="https://evil.example/message">message link</a>',
  handoffSummary: '<style>body{display:none}</style>Handoff summary',
  handoffNotes: '<script>alert("handoff")</script>Handoff notes',
  profilePrompt: '<script>alert("profile")</script>Profile prompt',
  skillText: '<img src=x onerror=alert(2)>Skill text',
};

function buildFullViewerData() {
  const ids = {
    owner: 'oauth/viewer-owner',
    configuration: randomUUID(),
    configurationRevisionCurrent: randomUUID(),
    configurationRevisionPrior: randomUUID(),
    task: randomUUID(),
    taskRevisionCurrent: randomUUID(),
    taskRevisionPrior: randomUUID(),
    unitDirect: randomUUID(),
    document: randomUUID(),
    documentRevisionCurrent: randomUUID(),
    documentRevisionPrior: randomUUID(),
    publication: randomUUID(),
    handoff: randomUUID(),
    handoffRevisionCurrent: randomUUID(),
    handoffRevisionPrior: randomUUID(),
    message: randomUUID(),
    journal: randomUUID(),
    documentsCursor: randomUUID(),
    consumption: randomUUID(),
  };

  const now = '2026-01-02T00:00:00.000Z';
  const earlier = '2026-01-01T00:00:00.000Z';

  const taskSummary = {
    id: ids.task,
    version: 2,
    currentRevisionId: ids.taskRevisionCurrent,
    configurationId: ids.configuration,
    configurationRevisionId: ids.configurationRevisionCurrent,
    machineVersion: 1,
    createdAt: earlier,
    updatedAt: now,
  };
  const milestones = [
    {
      id: 'm1',
      position: 1,
      plan: untrusted.milestonePlan,
      exitCriteria: untrusted.milestoneExit,
      outline: false,
    },
  ];
  const units = [
    {
      id: 'a',
      position: 1,
      milestoneId: 'm1',
      description: untrusted.unitDescription,
      machineVersion: 1,
      state: 'pending',
      version: 1,
      checklist: [
        {
          id: randomUUID(),
          position: 1,
          label: untrusted.checklistLabel,
          done: false,
          completedBy: null,
          completedAt: null,
        },
      ],
      conditions: [
        { condition: 'builtin:work_item_state', workItemId: 'x-not', state: 'done' },
        { condition: 'builtin:work_item_state', workItemId: 'x', state: 'not-done' },
      ],
    },
    {
      id: 'b',
      position: 2,
      milestoneId: null,
      description: 'Direct unit',
      machineVersion: 1,
      state: 'done',
      version: 1,
      checklist: [],
      conditions: [],
    },
  ];
  const graph = {
    roots: ['a'],
    children: { a: ['b'] },
    prerequisites: { b: ['a'] },
    joins: ['b'],
    ready: ['a'],
    waiting: {
      b: [
        {
          condition: 'builtin:work_item_state',
          workItemId: 'a',
          expectedState: 'done',
          currentState: 'pending',
          reason: 'work_item_state_unsatisfied',
        },
      ],
    },
  };
  const task = {
    ...taskSummary,
    revisions: [
      {
        id: ids.taskRevisionPrior,
        version: 1,
        configurationId: ids.configuration,
        configurationRevisionId: ids.configurationRevisionPrior,
        machineVersion: 1,
        createdAt: earlier,
      },
      {
        id: ids.taskRevisionCurrent,
        version: 2,
        configurationId: ids.configuration,
        configurationRevisionId: ids.configurationRevisionCurrent,
        machineVersion: 1,
        createdAt: now,
      },
    ],
    taskMachineVersion: 1,
    state: 'planned',
    prompt: untrusted.prompt,
    milestones,
    units,
    graph,
  };
  const taskRevision = {
    id: ids.taskRevisionCurrent,
    taskId: ids.task,
    version: 2,
    configurationId: ids.configuration,
    configurationRevisionId: ids.configurationRevisionCurrent,
    machineVersion: 1,
    taskMachineVersion: 1,
    state: 'planned',
    createdAt: now,
    prompt: untrusted.prompt,
    milestones,
    units,
    graph,
  };
  const conditionEvaluation = {
    conditionId: 'review-complete',
    implementation: 'manual:assertion',
    bindings: { manual: true },
    satisfied: false,
    status: 'unsatisfied',
    reason: 'Waiting on review',
    evidence: { simulation: 'local', contractPublicationId: ids.publication },
  };
  const baseTarget = {
    target: { kind: 'task' },
    state: 'planned',
    machineVersion: 1,
    version: 2,
    terminal: false,
    graphReady: true,
    dependencyWaitingReasons: [],
    pendingEdges: [],
    readyTransitions: ['start'],
    commandEdges: [],
    waitingReasons: [],
    evidence: [],
    assertions: [],
    drift: [],
  };
  const taskTarget = {
    ...baseTarget,
    waitingReasons: [
      {
        kind: 'condition',
        conditionId: 'review-complete',
        status: 'unsatisfied',
        reason: 'Waiting on review',
      },
    ],
    evidence: [conditionEvaluation],
    assertions: [
      {
        id: randomUUID(),
        conditionId: 'review-complete',
        asserted: false,
        version: 1,
        namespace: 'planning',
        simulation: null,
        createdBy: ids.owner,
        createdAt: now,
      },
    ],
    drift: [
      {
        documentId: ids.document,
        consumptionId: ids.consumption,
        pinnedPublicationId: ids.publication,
        pinnedPublicationVersion: 1,
        latestPublicationId: ids.publication,
        latestPublicationVersion: 1,
        policy: 'revalidate',
        requiredAction: 'revalidate',
        acknowledged: false,
        blocking: false,
        reason: 'Consumer needs revalidation',
      },
    ],
    pendingEdges: [
      {
        id: 'start',
        from: 'planned',
        to: 'building',
        priority: 1,
        kind: 'conditional',
        ready: false,
        conditions: [conditionEvaluation],
        dependencyWaitingReasons: [],
        driftBlocking: false,
        waitingReasons: [
          {
            kind: 'condition',
            conditionId: 'review-complete',
            status: 'unsatisfied',
            reason: 'Waiting on review',
          },
        ],
      },
    ],
  };
  const unitTarget = {
    ...baseTarget,
    target: { kind: 'unit', unitId: 'a' },
    machineVersion: 1,
    version: 1,
    pendingEdges: [
      {
        id: 'ship',
        from: 'pending',
        to: 'done',
        priority: 2,
        kind: 'command',
        ready: true,
        conditions: [
          {
            conditionId: 'unit-ready',
            implementation: 'builtin:work_item_state',
            bindings: { workItemId: 'a', state: 'pending' },
            satisfied: true,
            status: 'satisfied',
            reason: null,
            evidence: { workItemId: 'a' },
          },
        ],
        dependencyWaitingReasons: [],
        driftBlocking: false,
        waitingReasons: [],
      },
    ],
    readyTransitions: ['ship'],
  };

  const publication = {
    id: ids.publication,
    taskId: ids.task,
    producerUnitId: 'a',
    documentId: ids.document,
    documentName: untrusted.documentName,
    documentScope: 'task',
    documentUnitId: null,
    documentRetiredAt: null,
    version: 1,
    revision: {
      id: ids.documentRevisionCurrent,
      documentId: ids.document,
      version: 2,
      role: 'report',
      mediaType: 'text/markdown',
      createdBy: ids.owner,
      createdAt: now,
    },
    supersedesPublicationId: null,
    acceptance: {
      accepted: true,
      status: 'accepted',
      version: 1,
      decidedAt: now,
      decidedBy: ids.owner,
    },
    createdBy: ids.owner,
    createdAt: now,
    objectKey: 'private/object-key',
    providerUrl: 'https://provider.example/secret-provider-url',
  };
  const pointer = {
    publicationId: ids.publication,
    publicationVersion: 1,
    documentId: ids.document,
    documentRevisionId: ids.documentRevisionCurrent,
    documentRevisionVersion: 2,
    revisionUrl: '/api/kfactory/private-provider-secret',
    downloadUrl: 'https://provider.example/secret-url',
  };

  const data = {
    status: 'ready',
    configurations: [
      {
        id: ids.configuration,
        version: 2,
        currentRevisionId: ids.configurationRevisionCurrent,
        createdAt: earlier,
        updatedAt: now,
      },
    ],
    tasks: [
      {
        ...taskSummary,
        title: '<script>alert("prompt")</script>',
        progress: { total: 2, done: 1, inProgress: 0 },
        milestones: [
          {
            id: 'm1',
            title: '<img src=x onerror=alert(1)>',
            progress: { total: 1, done: 0, inProgress: 0 },
          },
        ],
      },
    ],
    configuration: {
      kind: 'ready',
      configuration: {
        id: ids.configuration,
        version: 2,
        currentRevisionId: ids.configurationRevisionCurrent,
        createdAt: earlier,
        updatedAt: now,
      },
      revisions: [
        {
          id: ids.configurationRevisionPrior,
          configurationId: ids.configuration,
          version: 1,
          createdAt: earlier,
        },
        {
          id: ids.configurationRevisionCurrent,
          configurationId: ids.configuration,
          version: 2,
          createdAt: now,
        },
      ],
      revision: {
        kind: 'revision',
        revision: {
          id: ids.configurationRevisionPrior,
          configurationId: ids.configuration,
          version: 1,
          createdAt: earlier,
          prompt: untrusted.profilePrompt,
          skills: [{ name: 'skill-one', text: untrusted.skillText }],
          workflow: { name: 'default', version: 1 },
        },
      },
      journal: {
        items: [
          {
            id: ids.journal,
            timestamp: now,
            actor: { kind: 'user', userId: ids.owner },
            action: 'revise_configuration',
            target: `configuration:${ids.configuration}`,
            outcome: 'accepted',
            planId: null,
            configurationId: ids.configuration,
            revisionId: ids.configurationRevisionPrior,
          },
        ],
        nextCursor: null,
        cursorStale: false,
      },
    },
    task: {
      kind: 'ready',
      task,
      promptRevision: { kind: 'current', revision: taskRevision },
      transitions: {
        taskId: ids.task,
        version: 2,
        currentRevisionId: ids.taskRevisionCurrent,
        configurationId: ids.configuration,
        configurationRevisionId: ids.configurationRevisionCurrent,
        consumerChangePolicy: 'revalidate',
        readyUnits: ['a'],
        task: taskTarget,
        units: [unitTarget],
      },
      documents: [
        {
          id: ids.document,
          taskId: ids.task,
          scope: 'task',
          unitId: null,
          name: untrusted.documentName,
          version: 2,
          currentRevision: {
            id: ids.documentRevisionCurrent,
            version: 2,
            role: 'report',
            mediaType: 'text/markdown',
            createdBy: ids.owner,
            createdAt: now,
          },
          retiredAt: null,
          createdAt: earlier,
          updatedAt: now,
        },
      ],
      document: {
        kind: 'ready',
        links: {},
        document: {
          id: ids.document,
          taskId: ids.task,
          scope: 'task',
          unitId: null,
          name: untrusted.documentName,
          version: 2,
          currentRevision: {
            id: ids.documentRevisionCurrent,
            version: 2,
            role: 'report',
            mediaType: 'text/markdown',
            createdBy: ids.owner,
            createdAt: now,
          },
          revisions: [
            {
              id: ids.documentRevisionPrior,
              version: 1,
              role: 'report',
              mediaType: 'text/markdown',
              createdBy: ids.owner,
              createdAt: earlier,
            },
            {
              id: ids.documentRevisionCurrent,
              version: 2,
              role: 'report',
              mediaType: 'text/markdown',
              createdBy: ids.owner,
              createdAt: now,
            },
          ],
          retiredAt: null,
          content: 'Current document text',
          createdAt: earlier,
          updatedAt: now,
        },
        revision: {
          kind: 'revision',
          revision: {
            id: ids.documentRevisionPrior,
            documentId: ids.document,
            taskId: ids.task,
            version: 1,
            role: 'report',
            mediaType: 'text/markdown',
            content: untrusted.documentContent,
            createdBy: ids.owner,
            createdAt: earlier,
          },
        },
      },
      activity: {
        publications: {
          items: [
            {
              publication,
              consumers: {
                publication,
                policy: 'revalidate',
                affectedCount: 1,
                consumers: [
                  {
                    consumerUnitId: 'b',
                    relation: 'input',
                    affected: true,
                    requiredAction: 'revalidate',
                    acknowledged: false,
                    acknowledgment: null,
                    pinned: pointer,
                    target: pointer,
                    consumption: {
                      id: ids.consumption,
                      consumerUnitId: 'b',
                      relation: 'input',
                      version: 1,
                      publicationId: ids.publication,
                      publicationVersion: 1,
                      documentRevisionId: ids.documentRevisionCurrent,
                      documentRevisionVersion: 2,
                      createdBy: ids.owner,
                      createdAt: now,
                      attemptId: null,
                      objectKey: 'private/consumption-object-key',
                    },
                  },
                ],
              },
            },
          ],
          nextCursor: null,
          cursorStale: false,
        },
        handoffs: {
          items: [
            {
              id: ids.handoff,
              taskId: ids.task,
              producerUnitId: 'a',
              version: 2,
              currentRevision: {
                id: ids.handoffRevisionCurrent,
                handoffId: ids.handoff,
                taskId: ids.task,
                producerUnitId: 'a',
                version: 2,
                kind: 'final',
                attemptId: null,
                outputPublicationIds: [ids.publication],
                implementationRefs: [{ kind: 'path', value: 'src/lib/example.ts' }],
                createdBy: ids.owner,
                createdAt: now,
              },
              createdAt: earlier,
              updatedAt: now,
            },
          ],
          nextCursor: null,
          cursorStale: false,
        },
        handoff: {
          kind: 'ready',
          handoff: {
            id: ids.handoff,
            taskId: ids.task,
            producerUnitId: 'a',
            version: 2,
            currentRevision: {
              id: ids.handoffRevisionCurrent,
              handoffId: ids.handoff,
              taskId: ids.task,
              producerUnitId: 'a',
              version: 2,
              kind: 'final',
              attemptId: null,
              outputPublicationIds: [ids.publication],
              implementationRefs: [{ kind: 'path', value: 'src/lib/example.ts' }],
              createdBy: ids.owner,
              createdAt: now,
              summary: untrusted.handoffSummary,
              notes: untrusted.handoffNotes,
              outputs: [publication],
            },
            revisions: [
              {
                id: ids.handoffRevisionPrior,
                handoffId: ids.handoff,
                taskId: ids.task,
                producerUnitId: 'a',
                version: 1,
                kind: 'attempt',
                attemptId: 'attempt-1',
                outputPublicationIds: [],
                implementationRefs: [],
                createdBy: ids.owner,
                createdAt: earlier,
              },
              {
                id: ids.handoffRevisionCurrent,
                handoffId: ids.handoff,
                taskId: ids.task,
                producerUnitId: 'a',
                version: 2,
                kind: 'final',
                attemptId: null,
                outputPublicationIds: [ids.publication],
                implementationRefs: [{ kind: 'path', value: 'src/lib/example.ts' }],
                createdBy: ids.owner,
                createdAt: now,
              },
            ],
            createdAt: earlier,
            updatedAt: now,
          },
          revision: {
            kind: 'revision',
            revision: {
              id: ids.handoffRevisionPrior,
              handoffId: ids.handoff,
              taskId: ids.task,
              producerUnitId: 'a',
              version: 1,
              kind: 'attempt',
              attemptId: 'attempt-1',
              outputPublicationIds: [],
              implementationRefs: [],
              createdBy: ids.owner,
              createdAt: earlier,
              summary: untrusted.handoffSummary,
              notes: untrusted.handoffNotes,
              outputs: [],
            },
          },
        },
        messages: {
          items: [
            {
              id: ids.message,
              taskId: ids.task,
              kind: 'question',
              actor: { kind: 'user', userId: ids.owner },
              sourceUnitId: 'a',
              targetUnitId: 'b',
              replyToMessageId: null,
              threadId: randomUUID(),
              documentId: ids.document,
              documentRevisionId: ids.documentRevisionCurrent,
              version: 1,
              createdAt: now,
            },
          ],
          nextCursor: null,
          cursorStale: false,
        },
        messagesView: 'all',
        message: {
          kind: 'ready',
          message: {
            id: ids.message,
            taskId: ids.task,
            kind: 'question',
            actor: { kind: 'user', userId: ids.owner },
            sourceUnitId: 'a',
            targetUnitId: 'b',
            replyToMessageId: null,
            threadId: randomUUID(),
            documentId: ids.document,
            documentRevisionId: ids.documentRevisionCurrent,
            version: 1,
            createdAt: now,
            body: untrusted.messageBody,
          },
        },
        journal: {
          items: [
            {
              id: ids.journal,
              timestamp: now,
              actor: { kind: 'user', userId: ids.owner },
              action: 'create_task',
              target: `task:${ids.task}`,
              outcome: 'accepted',
              planId: null,
              taskId: ids.task,
              taskRevisionId: ids.taskRevisionCurrent,
              version: 2,
              evidence: { workItemId: 'a' },
            },
          ],
          nextCursor: null,
          cursorStale: false,
        },
      },
    },
  };

  return { data: data as unknown as KFactoryViewerData, ids };
}

function searchParamsFromQuery(query: Record<string, string>) {
  return Promise.resolve(query);
}

function renderStreamed(element: React.ReactNode): Promise<string> {
  return new Promise((resolve, reject) => {
    let html = '';
    const writable = new Writable({
      write(chunk, _encoding, callback) {
        html += chunk.toString();
        callback();
      },
    });
    writable.on('finish', () => resolve(html));
    writable.on('error', reject);
    const { pipe } = renderToPipeableStream(element, {
      onAllReady() {
        pipe(writable);
      },
      onError(error) {
        reject(error);
      },
    });
  });
}

describe('KFactoryPage', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetUserFromAuth.mockResolvedValue({
      user,
      credential: 'session',
      authFailedResponse: null,
    });
    mockKfactoryPageSelection.mockReturnValue({ kind: 'personal' });
    mockResolveWorkspaceAccess.mockResolvedValue({
      status: 'allowed',
      actorUserId: user.id,
      workspace: { kind: 'personal', ownerId: personalOwnerId, organizationId: null },
      credential: 'browser',
    });
    mockLoadKFactoryViewer.mockResolvedValue(emptyViewerData);
  });

  it('shows the empty task explorer for an allowed UTS browser session', async () => {
    mockGetUserFromAuth.mockResolvedValue({
      user,
      credential: 'uts_session',
      authFailedResponse: null,
    });
    const { default: KFactoryPage } = await import('./page');

    const html = await renderStreamed(await KFactoryPage());

    expect(html).toContain('<h1>KFactory</h1>');
    expect(html).toContain('Task explorer');
    expect(html).toContain('No KFactory plans yet.');
    expect(html).toContain('section=profiles');
    expect(html).toContain('Refresh');
    expect(mockResolveWorkspaceAccess).toHaveBeenCalledWith(
      expect.objectContaining({ user }),
      { kind: 'personal' },
      { browserOnly: true }
    );
    expect(mockLoadKFactoryViewer).toHaveBeenCalledWith(personalOwnerId, {
      query: {},
      invalid: new Set(),
    });
  });

  it('streams an accessible loading fallback before rendering the viewer', async () => {
    const { default: KFactoryPage } = await import('./page');
    const pendingViewer = Promise.withResolvers<KFactoryViewerData>();
    mockLoadKFactoryViewer.mockReturnValueOnce(pendingViewer.promise);

    const fallback = renderToStaticMarkup(await KFactoryPage());

    expect(fallback).toContain('role="status"');
    expect(fallback).toContain('aria-busy="true"');
    expect(fallback).toContain('Loading KFactory');
    expect(fallback).not.toContain('Task explorer');
    expect(mockLoadKFactoryViewer).toHaveBeenCalledWith(personalOwnerId, {
      query: {},
      invalid: new Set(),
    });

    pendingViewer.resolve(emptyViewerData);
    mockLoadKFactoryViewer.mockResolvedValue(emptyViewerData);
    const completed = await renderStreamed(await KFactoryPage());
    expect(completed).toContain('Task explorer');
    expect(completed).toContain('No KFactory plans yet.');
    expect(completed).not.toContain('Loading KFactory');
  });

  it('shows a generic retry state when KFactory is unavailable', async () => {
    mockResolveWorkspaceAccess.mockResolvedValue({ status: 'unavailable' });
    const taskId = randomUUID();
    const { default: KFactoryPage } = await import('./page');

    const html = renderToStaticMarkup(
      await KFactoryPage({
        searchParams: searchParamsFromQuery({ task: taskId, configuration: 'invalid' }),
      })
    );

    expect(html).toContain('KFactory is temporarily unavailable.');
    expect(html).toContain('Refresh');
    expect(html).not.toContain('invalid');
    expect(mockLoadKFactoryViewer).not.toHaveBeenCalled();
  });

  it('shows a distinct retry state when the viewer data read fails', async () => {
    mockLoadKFactoryViewer.mockResolvedValue({ status: 'error' });
    const taskId = randomUUID();
    const { default: KFactoryPage } = await import('./page');

    const html = renderToStaticMarkup(
      await KFactoryPage({ searchParams: searchParamsFromQuery({ task: taskId }) })
    );

    expect(html).toContain('KFactory couldn&#x27;t load this view. Refresh to try again.');
    expect(html).not.toContain('KFactory is temporarily unavailable.');
    expect(html).toContain('Refresh');
  });

  it('renders the read-only viewer with inert untrusted text and no leaked private fields', async () => {
    const { data, ids } = buildFullViewerData();
    mockLoadKFactoryViewer.mockResolvedValue(data);
    const { default: KFactoryPage } = await import('./page');

    const profile = await renderStreamed(
      await KFactoryPage({
        searchParams: searchParamsFromQuery({
          configuration: ids.configuration,
          configurationRevision: ids.configurationRevisionPrior,
        }),
      })
    );
    if (data.status !== 'ready') throw new Error('Expected owner data');
    mockLoadKFactoryViewer.mockResolvedValue({ ...data, configuration: { kind: 'none' } });
    const render = async (params: Record<string, string>) =>
      renderStreamed(
        await KFactoryPage({ searchParams: searchParamsFromQuery({ task: ids.task, ...params }) })
      );
    const files = await render({
      document: ids.document,
      documentRevision: ids.documentRevisionPrior,
    });
    const execution = await render({
      tab: 'execution',
      handoff: ids.handoff,
      handoffRevision: ids.handoffRevisionPrior,
      message: ids.message,
    });
    const unit = await render({ milestone: 'm1', unit: 'a' });
    expect(files).toContain('aria-label="Document content"');
    expect(files).not.toContain('aria-label="Work units"');
    expect(execution).toContain('aria-label="Work units"');
    expect(execution).not.toContain('aria-label="Document content"');
    expect(unit).not.toContain('Direct unit');
    const html = profile + files + execution + unit;

    expect(html).toContain('<h1>KFactory</h1>');
    expect(html).toContain('Profile detail');
    expect(html).toContain('Task details');
    expect(html).toContain('Transition readiness and evidence');
    expect(html).toContain('Consumer drift');
    expect(html).toContain('Waiting on review');
    expect(html).toContain('not-done');
    expect(html).toContain('Journal entries');
    expect(html).toContain(ids.configurationRevisionPrior);
    expect(html).toContain(ids.documentRevisionPrior);
    expect(html).toContain(ids.handoffRevisionPrior);

    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).toContain('&lt;iframe src=&quot;https://evil.example&quot;&gt;');
    expect(html).toContain('&lt;b onmouseover=alert(1)&gt;checklist&lt;/b&gt;');
    expect(html).toContain('&lt;img src=x onerror=alert(2)&gt;Skill text');
    expect(html).not.toMatch(/<(script|img|iframe|object|style|b)[\s>]|<svg[^>]*onload/i);
    expect(html).not.toContain('href="https://evil.example');
    expect(html).not.toContain('href="https://provider.example');
    expect(html).not.toContain('private/object-key');
    expect(html).not.toContain('private/consumption-object-key');
    expect(html).not.toContain('private-provider-secret');
    expect(html).not.toContain('https://provider.example/secret-url');
    expect(html).not.toContain('https://provider.example/secret-provider-url');

    expect(html).not.toContain('<form');
    expect(html).not.toMatch(
      /<button(?![^>]*(role="tab"|aria-controls="(?:task-tree|milestones-[0-9a-f-]+)"|aria-label="Refresh"|aria-label="Document actions"))/
    );
    expect(html).not.toContain('method="post"');

    expect(mockLoadKFactoryViewer).toHaveBeenCalledWith(
      personalOwnerId,
      expect.objectContaining({
        query: expect.objectContaining({
          task: ids.task,
          tab: 'execution',
          handoff: ids.handoff,
          handoffRevision: ids.handoffRevisionPrior,
          message: ids.message,
        }),
      })
    );
  });

  it('renders ready units whose IDs match inherited Object properties', async () => {
    const { data, ids } = buildFullViewerData();
    if (data.status !== 'ready' || data.task.kind !== 'ready') {
      throw new Error('Expected viewer fixture');
    }
    const prototypeUnits = ['constructor', 'hasOwnProperty'].map((id, position) => ({
      id,
      position: data.task.kind === 'ready' ? data.task.task.units.length + position + 1 : position,
      milestoneId: null,
      description: `Prototype unit ${id}`,
      machineVersion: 1,
      state: 'pending',
      version: 1,
      checklist: [],
      conditions: [],
    }));
    const task = {
      ...data.task.task,
      units: [...data.task.task.units, ...prototypeUnits],
      graph: {
        ...data.task.task.graph,
        prerequisites: {
          ...data.task.task.graph.prerequisites,
          constructor: [],
          hasOwnProperty: [],
        },
        waiting: { ...data.task.task.graph.waiting },
      },
    };
    mockLoadKFactoryViewer.mockResolvedValue({
      ...data,
      configuration: { kind: 'none' },
      task: { ...data.task, task },
    });
    const { default: KFactoryPage } = await import('./page');

    const html = renderToStaticMarkup(
      await KFactoryPage({
        searchParams: searchParamsFromQuery({
          task: ids.task,
          tab: 'execution',
          unit: 'constructor',
        }),
      })
    );

    expect(html).toContain('Prototype unit constructor');
    expect(html).toContain('Prototype unit hasOwnProperty');
    expect(html).toContain('Waiting on a');
    expect(html).not.toContain('Waiting on constructor');
  });

  it('links an off-page parent message from message detail', async () => {
    const { data, ids } = buildFullViewerData();
    if (
      data.status !== 'ready' ||
      data.task.kind !== 'ready' ||
      data.task.activity?.message.kind !== 'ready'
    ) {
      throw new Error('Expected viewer fixture');
    }
    const parentMessageId = randomUUID();
    mockLoadKFactoryViewer.mockResolvedValue({
      ...data,
      configuration: { kind: 'none' },
      task: {
        ...data.task,
        activity: {
          ...data.task.activity,
          message: {
            kind: 'ready',
            message: {
              ...data.task.activity.message.message,
              replyToMessageId: parentMessageId,
            },
          },
        },
      },
    });
    const { default: KFactoryPage } = await import('./page');

    const html = renderToStaticMarkup(
      await KFactoryPage({
        searchParams: searchParamsFromQuery({
          task: ids.task,
          tab: 'execution',
          message: ids.message,
        }),
      })
    );

    expect(html).toContain(`aria-label="Open parent message ${parentMessageId}"`);
    expect(html).toContain(
      `href="/kfactory?task=${ids.task}&amp;message=${parentMessageId}&amp;tab=execution"`
    );
    expect(html).toContain('(not on this page)');
  });

  it('uses the selected prompt revision snapshot for the task header', async () => {
    const { data, ids } = buildFullViewerData();
    if (data.status !== 'ready' || data.task.kind !== 'ready') {
      throw new Error('Expected viewer fixture');
    }
    const priorRevision = {
      id: ids.taskRevisionPrior,
      taskId: ids.task,
      version: 1,
      configurationId: ids.configuration,
      configurationRevisionId: ids.configurationRevisionPrior,
      machineVersion: 1,
      taskMachineVersion: 1,
      state: 'historic-state',
      createdAt: '2026-01-01T00:00:00.000Z',
      prompt: 'Historic prompt headline\nHistoric detail',
      milestones: [],
      units: [],
      graph: { roots: [], children: {}, prerequisites: {}, joins: [], ready: [], waiting: {} },
    };
    mockLoadKFactoryViewer.mockResolvedValue({
      ...data,
      configuration: { kind: 'none' },
      task: {
        ...data.task,
        task: {
          ...data.task.task,
          prompt: 'Current prompt headline\nCurrent detail',
          state: 'current-state',
        },
        promptRevision: { kind: 'revision', revision: priorRevision },
      },
    });
    const { default: KFactoryPage } = await import('./page');

    const html = await renderStreamed(
      await KFactoryPage({
        searchParams: searchParamsFromQuery({
          task: ids.task,
          revision: ids.taskRevisionPrior,
          tab: 'execution',
        }),
      })
    );
    const header = html.slice(html.indexOf('<header'), html.indexOf('</header>'));

    expect(header).toContain('Historic prompt headline');
    expect(header).toContain('historic-state');
    expect(header).not.toContain('Current prompt headline');
    expect(header).not.toContain('current-state');
  });

  it('shows the stale prompt revision notice in the milestone view', async () => {
    const { data, ids } = buildFullViewerData();
    if (data.status !== 'ready' || data.task.kind !== 'ready') {
      throw new Error('Expected viewer fixture');
    }
    mockLoadKFactoryViewer.mockResolvedValue({
      ...data,
      configuration: { kind: 'none' },
      task: { ...data.task, promptRevision: { kind: 'stale', reason: 'not_available' } },
    });
    const { default: KFactoryPage } = await import('./page');

    const html = await renderStreamed(
      await KFactoryPage({
        searchParams: searchParamsFromQuery({
          task: ids.task,
          milestone: 'm1',
          revision: ids.taskRevisionPrior,
          tab: 'execution',
        }),
      })
    );

    expect(html.match(/The selected prompt version is not available\./g)).toHaveLength(1);
    expect(html).toContain('Show current prompt');
    expect(html).toContain('Milestone plan and exit criteria');
  });

  it('shows generic stale notices for unavailable selections', async () => {
    mockLoadKFactoryViewer.mockResolvedValue({
      status: 'ready',
      configurations: [],
      tasks: [],
      configuration: { kind: 'stale', reason: 'not_available' },
      task: { kind: 'stale', reason: 'not_available' },
    } satisfies KFactoryViewerData);
    const { default: KFactoryPage } = await import('./page');

    const html = await renderStreamed(
      await KFactoryPage({
        searchParams: searchParamsFromQuery({
          configuration: randomUUID(),
          task: randomUUID(),
        }),
      })
    );

    expect(html).toContain('The selected profile is not available.');
    expect(html).toContain('Clear profile selection');

    mockLoadKFactoryViewer.mockResolvedValue({
      status: 'ready',
      configurations: [],
      tasks: [],
      configuration: { kind: 'none' },
      task: { kind: 'stale', reason: 'not_available' },
    } satisfies KFactoryViewerData);
    const taskHtml = renderToStaticMarkup(
      await KFactoryPage({ searchParams: searchParamsFromQuery({ task: randomUUID() }) })
    );
    expect(taskHtml).toContain('The selected plan is not available.');
    expect(taskHtml).toContain('Clear plan selection');
  });

  it('passes invalid selection parameters to the loader as invalid instead of querying them', async () => {
    const { default: KFactoryPage } = await import('./page');

    await renderStreamed(
      await KFactoryPage({
        searchParams: searchParamsFromQuery({ task: 'not-a-uuid', messagesView: 'other' }),
      })
    );

    expect(mockLoadKFactoryViewer).toHaveBeenCalledWith(personalOwnerId, {
      query: { tab: 'execution' },
      invalid: new Set(['task', 'messagesView']),
    });
  });

  it('does not bypass a denied KFactory permission for a Cloud admin', async () => {
    mockResolveWorkspaceAccess.mockResolvedValue({ status: 'denied' });
    const { default: KFactoryPage } = await import('./page');

    await expect(KFactoryPage()).rejects.toThrow('Not found');
    expect(mockLoadKFactoryViewer).not.toHaveBeenCalled();
  });

  it('requires a browser session through browser-only workspace resolution', async () => {
    mockGetUserFromAuth.mockResolvedValue({
      user,
      credential: 'human_bearer',
      authFailedResponse: null,
    });
    mockResolveWorkspaceAccess.mockResolvedValue({ status: 'denied' });
    const { default: KFactoryPage } = await import('./page');

    await expect(KFactoryPage()).rejects.toThrow('Not found');
    expect(mockResolveWorkspaceAccess).toHaveBeenCalledWith(
      expect.objectContaining({ credential: 'human_bearer' }),
      { kind: 'personal' },
      { browserOnly: true }
    );
    expect(mockLoadKFactoryViewer).not.toHaveBeenCalled();
  });

  it('denies a page whose route conflicts with an explicit organization header selection', async () => {
    mockKfactoryPageSelection.mockReturnValue(null);
    const { default: KFactoryPage } = await import('./page');

    await expect(KFactoryPage()).rejects.toThrow('Not found');
    expect(mockResolveWorkspaceAccess).not.toHaveBeenCalled();
    expect(mockLoadKFactoryViewer).not.toHaveBeenCalled();
  });

  it('sends an unauthenticated visitor to sign-in with the KFactory callback', async () => {
    mockGetUserFromAuth.mockResolvedValue({ user: null, authFailedResponse: { status: 401 } });
    const { default: KFactoryPage } = await import('./page');

    await expect(KFactoryPage()).rejects.toThrow(
      'Redirect to /users/sign_in?callbackPath=/kfactory'
    );
    expect(mockResolveWorkspaceAccess).not.toHaveBeenCalled();
    expect(mockLoadKFactoryViewer).not.toHaveBeenCalled();
  });

  it('preserves the existing retry boundary for an unchecked browser session', async () => {
    mockGetUserFromAuth.mockResolvedValue({
      user: null,
      authFailedResponse: { status: 503 },
      sessionCheckUnavailable: { retryAfterSeconds: 7 },
    });
    const { default: KFactoryPage } = await import('./page');

    await expect(KFactoryPage()).rejects.toBeInstanceOf(SessionCheckUnavailableError);
    expect(mockRedirect).not.toHaveBeenCalled();
    expect(mockResolveWorkspaceAccess).not.toHaveBeenCalled();
  });
});

describe('KFactoryViewer organization base path', () => {
  it('keeps viewer links, profiles and stale notices inside the organization route', async () => {
    const { KFactoryViewer } = await import('./viewer');
    const { data, ids } = buildFullViewerData();
    const basePath = '/organizations/11111111-1111-4111-8111-111111111111/kfactory';
    const html = renderToStaticMarkup(
      React.createElement(KFactoryViewer, {
        data,
        query: { task: ids.task, tab: 'execution' },
        basePath,
      })
    );

    expect(html).toContain(`href="${basePath}`);
    expect(html).toContain(`href="${basePath}?section=profiles"`);
    expect(html).not.toMatch(/href="\/kfactory(?:\?|"|#)/);
    expect(html).toContain(`href="${basePath}?task=${ids.task}`);
  });
});
