import { randomUUID } from 'node:crypto';
import { KFactoryArtifactCursorError } from '@/lib/kfactory/artifacts';
import { KFactoryHandoffCursorError } from '@/lib/kfactory/handoffs';
import { KFactoryJournalCursorError } from '@/lib/kfactory/journal';
import { KFactoryMessageCursorError } from '@/lib/kfactory/messages';
import { parseKFactoryViewerQuery } from './viewer-query';
import { loadKFactoryViewer, type KFactoryViewerTaskSelection } from './viewer-data';

jest.mock('@/lib/kfactory/runtime', () => ({
  listKFactoryConfigurationsForOwner: jest.fn(),
  listKFactoryConfigurationRevisionsForOwner: jest.fn(),
  getKFactoryConfigurationForOwner: jest.fn(),
  readKFactoryConfigurationRevisionForOwner: jest.fn(),
  readKFactoryConfigurationJournalForOwner: jest.fn(),
  listKFactoryTaskTreeForOwner: jest.fn(),
  getKFactoryTaskForOwner: jest.fn(),
  readKFactoryTaskRevisionForOwner: jest.fn(),
  getKFactoryTaskTransitionsForOwner: jest.fn(),
  listKFactoryDocumentsForOwner: jest.fn(),
  getKFactoryDocumentForOwner: jest.fn(),
  readKFactoryDocumentRevisionForOwner: jest.fn(),
  listKFactoryMessagesForOwner: jest.fn(),
  getKFactoryMessageForOwner: jest.fn(),
  readKFactoryTaskJournalForOwner: jest.fn(),
}));

jest.mock('@/lib/kfactory/handoff-runtime', () => ({
  listKFactoryArtifactsForOwner: jest.fn(),
  getKFactoryArtifactConsumersBatchForOwner: jest.fn(),
  getKFactoryArtifactConsumersForOwner: jest.fn(),
  listKFactoryHandoffsForOwner: jest.fn(),
  getKFactoryHandoffForOwner: jest.fn(),
  getKFactoryHandoffRevisionForOwner: jest.fn(),
}));

import * as runtime from '@/lib/kfactory/runtime';
import * as handoffRuntime from '@/lib/kfactory/handoff-runtime';

const runtimeMock = runtime as jest.Mocked<typeof runtime>;
const handoffRuntimeMock = handoffRuntime as jest.Mocked<typeof handoffRuntime>;

const ownerId = 'owner-viewer';
const taskId = randomUUID();
const currentRevisionId = randomUUID();
const priorRevisionId = randomUUID();
const configurationId = randomUUID();
const configurationCurrentRevisionId = randomUUID();
const configurationPriorRevisionId = randomUUID();
const documentId = randomUUID();
const documentCurrentRevisionId = randomUUID();
const documentPriorRevisionId = randomUUID();
const handoffId = randomUUID();
const handoffCurrentRevisionId = randomUUID();
const handoffPriorRevisionId = randomUUID();
const messageId = randomUUID();
const publicationId = randomUUID();
const journalCursor = randomUUID();

function configSummary() {
  return {
    id: configurationId,
    version: 2,
    currentRevisionId: configurationCurrentRevisionId,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
  };
}

function configRevision(id: string, version: number, prompt: string) {
  return {
    id,
    configurationId,
    version,
    createdAt: '2026-01-02T00:00:00.000Z',
    prompt,
    skills: [],
    workflow: { version: 1, states: [], transitions: [] },
  };
}

function taskSummary() {
  return {
    id: taskId,
    version: 2,
    currentRevisionId,
    configurationId,
    configurationRevisionId: configurationCurrentRevisionId,
    machineVersion: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
  };
}

function task() {
  return {
    ...taskSummary(),
    revisions: [
      {
        id: priorRevisionId,
        version: 1,
        configurationId,
        configurationRevisionId: configurationCurrentRevisionId,
        machineVersion: 1,
        createdAt: '2026-01-01T00:00:00.000Z',
      },
      {
        id: currentRevisionId,
        version: 2,
        configurationId,
        configurationRevisionId: configurationCurrentRevisionId,
        machineVersion: 1,
        createdAt: '2026-01-02T00:00:00.000Z',
      },
    ],
    taskMachineVersion: 1,
    state: 'planned',
    prompt: 'Current prompt',
    milestones: [],
    units: [],
    graph: { roots: [], children: {}, prerequisites: {}, joins: [], ready: [], waiting: {} },
  };
}

function transitions() {
  const target = {
    target: { kind: 'task' as const },
    state: 'planned',
    machineVersion: 1,
    version: 2,
    terminal: false,
    graphReady: true,
    dependencyWaitingReasons: [],
    pendingEdges: [],
    readyTransitions: [],
    commandEdges: [],
    waitingReasons: [],
    evidence: [],
    assertions: [],
    drift: [],
  };
  return {
    taskId,
    version: 2,
    currentRevisionId,
    configurationId,
    configurationRevisionId: configurationCurrentRevisionId,
    consumerChangePolicy: 'notify' as const,
    readyUnits: [],
    task: target,
    units: [],
  };
}

function document() {
  const currentRevision = {
    id: documentCurrentRevisionId,
    version: 2,
    role: 'report' as const,
    mediaType: 'text/markdown',
    createdBy: ownerId,
    createdAt: '2026-01-02T00:00:00.000Z',
  };
  return {
    id: documentId,
    taskId,
    scope: 'task' as const,
    unitId: null,
    name: 'Report',
    version: 2,
    currentRevision,
    revisions: [
      {
        id: documentPriorRevisionId,
        version: 1,
        role: 'report' as const,
        mediaType: 'text/markdown',
        createdBy: ownerId,
        createdAt: '2026-01-01T00:00:00.000Z',
      },
      currentRevision,
    ],
    retiredAt: null,
    content: 'Current document text',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
  };
}

function handoff() {
  const currentRevision = {
    id: handoffCurrentRevisionId,
    handoffId,
    taskId,
    producerUnitId: 'a',
    version: 2,
    kind: 'final' as const,
    attemptId: null,
    outputPublicationIds: [],
    implementationRefs: [],
    createdBy: ownerId,
    createdAt: '2026-01-02T00:00:00.000Z',
    summary: 'Current handoff summary',
    notes: 'Current handoff notes',
    outputs: [],
  };
  return {
    id: handoffId,
    taskId,
    producerUnitId: 'a',
    version: 2,
    currentRevision,
    revisions: [
      {
        ...currentRevision,
        id: handoffPriorRevisionId,
        version: 1,
        summary: undefined,
        notes: undefined,
        outputs: undefined,
      },
      currentRevision,
    ],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
  };
}

function message() {
  return {
    id: messageId,
    taskId,
    kind: 'question' as const,
    actor: { kind: 'user' as const, userId: ownerId },
    sourceUnitId: 'a',
    targetUnitId: 'b',
    replyToMessageId: null,
    threadId: randomUUID(),
    documentId: null,
    documentRevisionId: null,
    version: 1,
    createdAt: '2026-01-02T00:00:00.000Z',
    body: 'Current message body',
  };
}

function publication() {
  return {
    id: publicationId,
    taskId,
    producerUnitId: 'a',
    documentId,
    documentName: 'Report',
    documentScope: 'task' as const,
    documentUnitId: null,
    documentRetiredAt: null,
    version: 1,
    revision: {
      id: documentCurrentRevisionId,
      documentId,
      version: 2,
      role: 'report' as const,
      mediaType: 'text/markdown',
      createdBy: ownerId,
      createdAt: '2026-01-02T00:00:00.000Z',
    },
    supersedesPublicationId: null,
    acceptance: {
      accepted: true,
      status: 'accepted' as const,
      version: 1,
      decidedAt: '2026-01-02T00:00:00.000Z',
      decidedBy: ownerId,
    },
    createdBy: ownerId,
    createdAt: '2026-01-02T00:00:00.000Z',
  };
}

function journalPage(
  entries: Array<{ id: string; timestamp: Date; action: string }>,
  nextCursor: string | null = null
) {
  return {
    entries: entries.map(entry => ({
      id: entry.id,
      timestamp: entry.timestamp,
      action: entry.action,
      target: `task:${taskId}`,
      outcome: 'accepted',
      planId: null,
      actor: { kind: 'user' as const, userId: ownerId },
    })),
    nextCursor,
  };
}

function taskJournalPage(
  entries: Array<{ id: string; timestamp: Date; action: string }>,
  nextCursor: string | null = null
) {
  return { status: 'ok' as const, ...journalPage(entries, nextCursor) };
}

function baseMocks() {
  runtimeMock.listKFactoryConfigurationsForOwner.mockResolvedValue([configSummary()]);
  runtimeMock.listKFactoryTaskTreeForOwner.mockResolvedValue([
    {
      ...taskSummary(),
      title: 'Current prompt',
      progress: { total: 0, done: 0, inProgress: 0 },
      milestones: [],
    },
  ]);
  handoffRuntimeMock.listKFactoryArtifactsForOwner.mockResolvedValue({
    status: 'ok',
    artifacts: [],
    nextCursor: null,
  });
  handoffRuntimeMock.getKFactoryArtifactConsumersBatchForOwner.mockResolvedValue(new Map());
  handoffRuntimeMock.listKFactoryHandoffsForOwner.mockResolvedValue({
    status: 'ok',
    handoffs: [],
    nextCursor: null,
  });
  runtimeMock.listKFactoryDocumentsForOwner.mockResolvedValue({
    status: 'ok',
    documents: [],
    nextCursor: null,
  });
  runtimeMock.listKFactoryMessagesForOwner.mockResolvedValue({
    status: 'ok',
    messages: [],
    nextCursor: null,
  });
  runtimeMock.readKFactoryTaskJournalForOwner.mockResolvedValue(
    taskJournalPage([
      { id: randomUUID(), timestamp: new Date('2026-01-03T00:00:00.000Z'), action: 'create_task' },
    ])
  );
}

function readyTask(result: Awaited<ReturnType<typeof loadKFactoryViewer>>) {
  if (result.status !== 'ready' || result.task.kind !== 'ready') {
    throw new Error('Expected ready task');
  }
  return result.task as Extract<KFactoryViewerTaskSelection, { kind: 'ready' }>;
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  baseMocks();
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('loadKFactoryViewer', () => {
  it('loads empty owner lists without task-scoped reads', async () => {
    runtimeMock.listKFactoryConfigurationsForOwner.mockResolvedValue([]);
    runtimeMock.listKFactoryTaskTreeForOwner.mockResolvedValue([]);

    const result = await loadKFactoryViewer(ownerId, parseKFactoryViewerQuery({}));

    expect(result).toEqual({
      status: 'ready',
      configurations: [],
      tasks: [],
      configuration: { kind: 'none' },
      task: { kind: 'none' },
    });
    expect(runtimeMock.listKFactoryConfigurationsForOwner).toHaveBeenCalledWith(ownerId);
    expect(runtimeMock.listKFactoryTaskTreeForOwner).toHaveBeenCalledWith(ownerId);
    expect(runtimeMock.getKFactoryTaskForOwner).not.toHaveBeenCalled();
    expect(runtimeMock.getKFactoryConfigurationForOwner).not.toHaveBeenCalled();
  });

  it('loads selected task details, current and prior versions, drift, messages and journal with the owner id', async () => {
    runtimeMock.getKFactoryTaskForOwner.mockResolvedValue(task() as never);
    runtimeMock.getKFactoryTaskTransitionsForOwner.mockResolvedValue(transitions());
    runtimeMock.readKFactoryTaskRevisionForOwner.mockResolvedValue({
      id: priorRevisionId,
      taskId,
      version: 1,
      configurationId,
      configurationRevisionId: configurationCurrentRevisionId,
      machineVersion: 1,
      taskMachineVersion: 1,
      state: 'planned',
      createdAt: '2026-01-01T00:00:00.000Z',
      prompt: 'Prior prompt',
      milestones: [],
      units: [],
      graph: { roots: [], children: {}, prerequisites: {}, joins: [], ready: [], waiting: {} },
    });
    runtimeMock.listKFactoryDocumentsForOwner.mockResolvedValue({
      status: 'ok',
      documents: [document() as never],
      nextCursor: null,
    });
    runtimeMock.getKFactoryDocumentForOwner.mockResolvedValue(document() as never);
    runtimeMock.readKFactoryDocumentRevisionForOwner.mockResolvedValue({
      id: documentPriorRevisionId,
      documentId,
      taskId,
      version: 1,
      role: 'report',
      mediaType: 'text/markdown',
      content: 'Prior document text',
      createdBy: ownerId,
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    handoffRuntimeMock.listKFactoryArtifactsForOwner.mockResolvedValue({
      status: 'ok',
      artifacts: [publication() as never],
      nextCursor: null,
    });
    handoffRuntimeMock.getKFactoryArtifactConsumersBatchForOwner.mockResolvedValue(
      new Map([
        [
          publicationId,
          {
            publication: publication() as never,
            policy: 'notify',
            consumers: [],
            affectedCount: 0,
          },
        ],
      ])
    );
    handoffRuntimeMock.listKFactoryHandoffsForOwner.mockResolvedValue({
      status: 'ok',
      handoffs: [handoff() as never],
      nextCursor: null,
    });
    handoffRuntimeMock.getKFactoryHandoffForOwner.mockResolvedValue(handoff() as never);
    handoffRuntimeMock.getKFactoryHandoffRevisionForOwner.mockResolvedValue({
      ...handoff().currentRevision,
      id: handoffPriorRevisionId,
      version: 1,
      summary: 'Prior handoff summary',
      notes: 'Prior handoff notes',
    });
    runtimeMock.listKFactoryMessagesForOwner.mockResolvedValue({
      status: 'ok',
      messages: [message() as never],
      nextCursor: null,
    });
    runtimeMock.getKFactoryMessageForOwner.mockResolvedValue(message() as never);
    runtimeMock.readKFactoryTaskJournalForOwner.mockResolvedValue(
      taskJournalPage(
        [
          {
            id: randomUUID(),
            timestamp: new Date('2026-01-03T00:00:00.000Z'),
            action: 'revise_task',
          },
        ],
        randomUUID()
      )
    );

    const prior = readyTask(
      await loadKFactoryViewer(
        ownerId,
        parseKFactoryViewerQuery({
          task: taskId,
          revision: priorRevisionId,
        })
      )
    );
    expect(prior.activity).toBeNull();
    expect(prior.transitions).toBeNull();
    const files = readyTask(
      await loadKFactoryViewer(
        ownerId,
        parseKFactoryViewerQuery({
          task: taskId,
          document: documentId,
          documentRevision: documentPriorRevisionId,
        })
      )
    );
    expect(files.activity).toBeNull();
    expect(files.transitions).toBeNull();
    const parsed = parseKFactoryViewerQuery({
      task: taskId,
      handoff: handoffId,
      handoffRevision: handoffPriorRevisionId,
      message: messageId,
      publicationsCursor: randomUUID(),
      handoffsCursor: randomUUID(),
      messagesCursor: randomUUID(),
      journalCursor,
      messagesView: 'open-questions',
    });
    const result = await loadKFactoryViewer(ownerId, parsed);
    const selected = readyTask(result);

    expect(selected.task.currentRevisionId).toBe(currentRevisionId);
    expect(prior.promptRevision).toMatchObject({
      kind: 'revision',
      revision: { id: priorRevisionId, prompt: 'Prior prompt' },
    });
    expect(files.document).toMatchObject({
      kind: 'ready',
      revision: {
        kind: 'revision',
        revision: { id: documentPriorRevisionId, content: 'Prior document text' },
      },
    });
    expect(selected.activity?.handoff).toMatchObject({
      kind: 'ready',
      revision: {
        kind: 'revision',
        revision: { id: handoffPriorRevisionId, summary: 'Prior handoff summary' },
      },
    });
    expect(selected.activity?.message).toMatchObject({
      kind: 'ready',
      message: { body: 'Current message body' },
    });
    expect(selected.activity?.publications.items[0]?.consumers?.affectedCount).toBe(0);
    expect(selected.activity?.journal.items[0]?.timestamp).toBe('2026-01-03T00:00:00.000Z');
    expect(selected.activity?.journal.cursorStale).toBe(false);
    expect(selected.activity?.messagesView).toBe('open-questions');

    expect(runtimeMock.getKFactoryTaskForOwner).toHaveBeenCalledWith(ownerId, taskId);
    expect(runtimeMock.readKFactoryTaskRevisionForOwner).toHaveBeenCalledWith(
      ownerId,
      taskId,
      priorRevisionId
    );
    expect(runtimeMock.readKFactoryDocumentRevisionForOwner).toHaveBeenCalledWith(
      ownerId,
      taskId,
      documentId,
      documentPriorRevisionId
    );
    expect(runtimeMock.readKFactoryTaskJournalForOwner).toHaveBeenCalledWith(ownerId, taskId, {
      limit: 20,
      cursor: journalCursor,
    });
    expect(runtimeMock.listKFactoryMessagesForOwner).toHaveBeenCalledWith(ownerId, taskId, {
      openQuestions: true,
      limit: 20,
      cursor: expect.any(String),
    });
    expect(handoffRuntimeMock.getKFactoryArtifactConsumersBatchForOwner).toHaveBeenCalledWith(
      ownerId,
      taskId,
      [publicationId]
    );
    expect(handoffRuntimeMock.getKFactoryArtifactConsumersForOwner).not.toHaveBeenCalled();
  });

  it('batches consumer state for every publication on a page and keeps missing entries null', async () => {
    const secondPublicationId = randomUUID();
    const secondPublication = { ...publication(), id: secondPublicationId };
    const consumers = {
      publication: publication() as never,
      policy: 'notify' as const,
      consumers: [],
      affectedCount: 0,
    };
    runtimeMock.getKFactoryTaskForOwner.mockResolvedValue(task());
    runtimeMock.getKFactoryTaskTransitionsForOwner.mockResolvedValue(transitions());
    handoffRuntimeMock.listKFactoryArtifactsForOwner.mockResolvedValue({
      status: 'ok',
      artifacts: [publication() as never, secondPublication as never],
      nextCursor: null,
    });
    handoffRuntimeMock.getKFactoryArtifactConsumersBatchForOwner.mockResolvedValue(
      new Map([[publicationId, consumers]])
    );

    const selected = readyTask(
      await loadKFactoryViewer(
        ownerId,
        parseKFactoryViewerQuery({ task: taskId, tab: 'execution' })
      )
    );

    expect(handoffRuntimeMock.getKFactoryArtifactConsumersBatchForOwner).toHaveBeenCalledTimes(1);
    expect(handoffRuntimeMock.getKFactoryArtifactConsumersBatchForOwner).toHaveBeenCalledWith(
      ownerId,
      taskId,
      [publicationId, secondPublicationId]
    );
    expect(handoffRuntimeMock.getKFactoryArtifactConsumersForOwner).not.toHaveBeenCalled();
    expect(selected.activity?.publications.items).toEqual([
      { publication: publication(), consumers },
      { publication: secondPublication, consumers: null },
    ]);
  });

  it('does not issue a consumer lookup for an empty publications page', async () => {
    runtimeMock.getKFactoryTaskForOwner.mockResolvedValue(task());
    runtimeMock.getKFactoryTaskTransitionsForOwner.mockResolvedValue(transitions());

    const selected = readyTask(
      await loadKFactoryViewer(
        ownerId,
        parseKFactoryViewerQuery({ task: taskId, tab: 'execution' })
      )
    );

    expect(selected.activity?.publications).toEqual({
      items: [],
      nextCursor: null,
      cursorStale: false,
    });
    expect(handoffRuntimeMock.getKFactoryArtifactConsumersBatchForOwner).not.toHaveBeenCalled();
    expect(handoffRuntimeMock.getKFactoryArtifactConsumersForOwner).not.toHaveBeenCalled();
  });

  it('starts independent activity section reads concurrently', async () => {
    let resolveArtifacts: (value: {
      status: 'ok';
      artifacts: never[];
      nextCursor: null;
    }) => void = () => undefined;
    const artifactsPromise = new Promise<{
      status: 'ok';
      artifacts: never[];
      nextCursor: null;
    }>(resolve => {
      resolveArtifacts = resolve;
    });
    runtimeMock.getKFactoryTaskForOwner.mockResolvedValue(task());
    runtimeMock.getKFactoryTaskTransitionsForOwner.mockResolvedValue(transitions());
    handoffRuntimeMock.listKFactoryArtifactsForOwner.mockReturnValue(artifactsPromise);
    handoffRuntimeMock.getKFactoryHandoffForOwner.mockResolvedValue(handoff() as never);
    runtimeMock.getKFactoryMessageForOwner.mockResolvedValue(message() as never);

    const pending = loadKFactoryViewer(
      ownerId,
      parseKFactoryViewerQuery({ task: taskId, handoff: handoffId, message: messageId })
    );
    await new Promise(resolve => setTimeout(resolve, 0));
    try {
      expect(handoffRuntimeMock.listKFactoryHandoffsForOwner).toHaveBeenCalledTimes(1);
      expect(handoffRuntimeMock.getKFactoryHandoffForOwner).toHaveBeenCalledTimes(1);
      expect(runtimeMock.listKFactoryMessagesForOwner).toHaveBeenCalledTimes(1);
      expect(runtimeMock.getKFactoryMessageForOwner).toHaveBeenCalledTimes(1);
      expect(runtimeMock.readKFactoryTaskJournalForOwner).toHaveBeenCalledTimes(1);
    } finally {
      resolveArtifacts({ status: 'ok', artifacts: [], nextCursor: null });
    }

    const selected = readyTask(await pending);
    expect(selected.activity?.handoffs.items).toEqual([]);
    expect(selected.activity?.messages.items).toEqual([]);
    expect(selected.activity?.journal.items).toHaveLength(1);
  });

  it('loads configuration revision history and journals for the selected profile', async () => {
    runtimeMock.getKFactoryConfigurationForOwner.mockResolvedValue(configSummary());
    runtimeMock.listKFactoryConfigurationRevisionsForOwner.mockResolvedValue([
      {
        id: configurationPriorRevisionId,
        configurationId,
        version: 1,
        createdAt: '2026-01-01T00:00:00.000Z',
      },
      {
        id: configurationCurrentRevisionId,
        configurationId,
        version: 2,
        createdAt: '2026-01-02T00:00:00.000Z',
      },
    ]);
    runtimeMock.readKFactoryConfigurationRevisionForOwner.mockResolvedValue(
      configRevision(configurationPriorRevisionId, 1, 'Prior profile prompt') as never
    );
    runtimeMock.readKFactoryConfigurationJournalForOwner.mockResolvedValue(
      journalPage([
        {
          id: randomUUID(),
          timestamp: new Date('2026-01-02T00:00:00.000Z'),
          action: 'revise_configuration',
        },
      ])
    );

    const result = await loadKFactoryViewer(
      ownerId,
      parseKFactoryViewerQuery({
        configuration: configurationId,
        configurationRevision: configurationPriorRevisionId,
      })
    );

    expect(result.status).toBe('ready');
    if (result.status !== 'ready' || result.configuration.kind !== 'ready') {
      throw new Error('Expected ready configuration');
    }
    expect(result.configuration.revisions).toHaveLength(2);
    expect(result.configuration.revision).toMatchObject({
      kind: 'revision',
      revision: { id: configurationPriorRevisionId, prompt: 'Prior profile prompt' },
    });
    expect(result.configuration.journal.items[0]?.action).toBe('revise_configuration');
    expect(runtimeMock.listKFactoryConfigurationRevisionsForOwner).toHaveBeenCalledWith(
      ownerId,
      configurationId
    );
    expect(runtimeMock.readKFactoryConfigurationRevisionForOwner).toHaveBeenCalledWith(
      ownerId,
      configurationId,
      configurationPriorRevisionId
    );
  });

  it('returns stale selections without querying foreign task or document content', async () => {
    runtimeMock.getKFactoryTaskForOwner.mockResolvedValue(null);

    const result = await loadKFactoryViewer(
      ownerId,
      parseKFactoryViewerQuery({ task: taskId, document: documentId })
    );

    expect(result.status).toBe('ready');
    if (result.status !== 'ready') throw new Error('Expected ready result');
    expect(result.task).toEqual({ kind: 'stale', reason: 'not_available' });
    expect(runtimeMock.getKFactoryTaskTransitionsForOwner).not.toHaveBeenCalled();
    expect(runtimeMock.listKFactoryDocumentsForOwner).not.toHaveBeenCalled();
    expect(runtimeMock.getKFactoryDocumentForOwner).not.toHaveBeenCalled();
  });

  it('builds a complete file index and rejects cross-scope selections before reading file text', async () => {
    const milestone = { id: 'M-1', outline: true, position: 0, plan: null, exitCriteria: null };
    runtimeMock.getKFactoryTaskForOwner.mockResolvedValue({ ...task(), milestones: [milestone] });
    runtimeMock.getKFactoryTaskTransitionsForOwner.mockResolvedValue(transitions());
    const taskFile = document();
    const milestoneFile = {
      ...taskFile,
      id: randomUUID(),
      scope: 'milestone' as const,
      milestoneId: milestone.id,
    };
    runtimeMock.listKFactoryDocumentsForOwner
      .mockResolvedValueOnce({ status: 'ok', documents: [taskFile], nextCursor: documentId })
      .mockResolvedValueOnce({ status: 'ok', documents: [milestoneFile], nextCursor: null });
    const result = readyTask(
      await loadKFactoryViewer(
        ownerId,
        parseKFactoryViewerQuery({
          task: taskId,
          milestone: milestone.id,
          document: documentId,
        })
      )
    );
    expect(result.documents).toEqual([milestoneFile]);
    expect(result.document.kind).toBe('stale');
    expect(runtimeMock.getKFactoryDocumentForOwner).not.toHaveBeenCalled();
    expect(runtimeMock.readKFactoryTaskJournalForOwner).not.toHaveBeenCalled();
    expect(handoffRuntimeMock.listKFactoryArtifactsForOwner).not.toHaveBeenCalled();
  });

  it('does not fall back to the task for a missing milestone or unrelated unit', async () => {
    runtimeMock.getKFactoryTaskForOwner.mockResolvedValue(task());
    runtimeMock.getKFactoryTaskTransitionsForOwner.mockResolvedValue(transitions());
    for (const params of [{ milestone: 'missing' }, { milestone: '../bad' }, { unit: 'other' }]) {
      const result = await loadKFactoryViewer(
        ownerId,
        parseKFactoryViewerQuery({ task: taskId, ...params })
      );
      expect(result).toMatchObject({ status: 'ready', task: { kind: 'stale' } });
    }
    expect(runtimeMock.listKFactoryDocumentsForOwner).not.toHaveBeenCalled();
  });

  it('returns stale selections for invalid ids and unknown versions without reading content', async () => {
    runtimeMock.getKFactoryTaskForOwner.mockResolvedValue(task() as never);
    runtimeMock.getKFactoryTaskTransitionsForOwner.mockResolvedValue(transitions());
    runtimeMock.listKFactoryDocumentsForOwner.mockResolvedValue({
      status: 'ok',
      documents: [document() as never],
      nextCursor: null,
    });
    runtimeMock.getKFactoryDocumentForOwner.mockResolvedValue(document() as never);
    runtimeMock.getKFactoryConfigurationForOwner.mockResolvedValue(configSummary());
    runtimeMock.listKFactoryConfigurationRevisionsForOwner.mockResolvedValue([]);
    runtimeMock.readKFactoryConfigurationJournalForOwner.mockResolvedValue(journalPage([]));

    const invalid = await loadKFactoryViewer(ownerId, parseKFactoryViewerQuery({ task: 'bad-id' }));
    expect(invalid.status).toBe('ready');
    if (invalid.status !== 'ready') throw new Error('Expected ready result');
    expect(invalid.task).toEqual({ kind: 'stale', reason: 'invalid' });
    expect(runtimeMock.getKFactoryTaskForOwner).not.toHaveBeenCalled();

    const missingRevision = await loadKFactoryViewer(
      ownerId,
      parseKFactoryViewerQuery({
        task: taskId,
        revision: randomUUID(),
        document: documentId,
        documentRevision: randomUUID(),
        configuration: configurationId,
        configurationRevision: randomUUID(),
      })
    );
    if (missingRevision.status !== 'ready') throw new Error('Expected ready result');
    const selected = readyTask(missingRevision);
    expect(selected.promptRevision).toEqual({ kind: 'stale', reason: 'not_available' });
    const files = readyTask(
      await loadKFactoryViewer(
        ownerId,
        parseKFactoryViewerQuery({
          task: taskId,
          document: documentId,
          documentRevision: randomUUID(),
        })
      )
    );
    if (files.document.kind !== 'ready') throw new Error('Expected ready document');
    expect(files.document.revision).toEqual({ kind: 'stale', reason: 'not_available' });
    expect(missingRevision.configuration).toMatchObject({
      kind: 'ready',
      revision: { kind: 'stale', reason: 'not_available' },
    });
    expect(runtimeMock.readKFactoryTaskRevisionForOwner).not.toHaveBeenCalled();
    expect(runtimeMock.readKFactoryDocumentRevisionForOwner).not.toHaveBeenCalled();
    expect(runtimeMock.readKFactoryConfigurationRevisionForOwner).not.toHaveBeenCalled();
  });

  it('retries the first page when a cursor is invalid or not found and flags it stale', async () => {
    runtimeMock.getKFactoryTaskForOwner.mockResolvedValue(task() as never);
    runtimeMock.getKFactoryTaskTransitionsForOwner.mockResolvedValue(transitions());
    runtimeMock.readKFactoryTaskJournalForOwner
      .mockRejectedValueOnce(new KFactoryJournalCursorError())
      .mockResolvedValueOnce(taskJournalPage([]));
    handoffRuntimeMock.listKFactoryHandoffsForOwner.mockRejectedValueOnce(
      new KFactoryHandoffCursorError()
    );
    handoffRuntimeMock.listKFactoryHandoffsForOwner.mockResolvedValueOnce({
      status: 'ok',
      handoffs: [],
      nextCursor: null,
    });
    runtimeMock.listKFactoryMessagesForOwner.mockRejectedValueOnce(
      new KFactoryMessageCursorError()
    );
    runtimeMock.listKFactoryMessagesForOwner.mockResolvedValueOnce({
      status: 'ok',
      messages: [],
      nextCursor: null,
    });
    handoffRuntimeMock.listKFactoryArtifactsForOwner.mockRejectedValueOnce(
      new KFactoryArtifactCursorError()
    );
    handoffRuntimeMock.listKFactoryArtifactsForOwner.mockResolvedValueOnce({
      status: 'ok',
      artifacts: [],
      nextCursor: null,
    });

    const result = await loadKFactoryViewer(
      ownerId,
      parseKFactoryViewerQuery({
        task: taskId,
        handoffsCursor: randomUUID(),
        messagesCursor: randomUUID(),
        publicationsCursor: randomUUID(),
        journalCursor: randomUUID(),
      })
    );
    const selected = readyTask(result);

    expect(selected.activity?.handoffs).toEqual({ items: [], nextCursor: null, cursorStale: true });
    expect(selected.activity?.messages).toEqual({ items: [], nextCursor: null, cursorStale: true });
    expect(selected.activity?.publications).toEqual({
      items: [],
      nextCursor: null,
      cursorStale: true,
    });
    expect(selected.activity?.journal).toEqual({ items: [], nextCursor: null, cursorStale: true });
    expect(runtimeMock.readKFactoryTaskJournalForOwner).toHaveBeenLastCalledWith(ownerId, taskId, {
      limit: 20,
    });
  });

  it('treats a missing task journal as an empty page', async () => {
    runtimeMock.getKFactoryTaskForOwner.mockResolvedValue(task() as never);
    runtimeMock.getKFactoryTaskTransitionsForOwner.mockResolvedValue(transitions());
    runtimeMock.readKFactoryTaskJournalForOwner.mockResolvedValue({ status: 'not_found' });

    const result = await loadKFactoryViewer(
      ownerId,
      parseKFactoryViewerQuery({ task: taskId, tab: 'execution' })
    );
    const selected = readyTask(result);

    expect(selected.activity?.journal).toEqual({ items: [], nextCursor: null, cursorStale: false });
    expect(runtimeMock.readKFactoryTaskJournalForOwner).toHaveBeenCalledWith(ownerId, taskId, {
      limit: 20,
    });
  });

  it('returns the generic error data state when a store read fails', async () => {
    runtimeMock.listKFactoryTaskTreeForOwner.mockRejectedValue(
      new Error('private connection string leaked here')
    );

    const result = await loadKFactoryViewer(ownerId, parseKFactoryViewerQuery({}));

    expect(result).toEqual({ status: 'error' });
    expect(console.warn).toHaveBeenCalledWith('KFactory viewer data error', 'Error');
    expect(JSON.stringify(result)).not.toContain('private connection string');
  });
});
