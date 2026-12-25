import 'server-only';

import type {
  KFactoryArtifactConsumersResult,
  KFactoryArtifactPublicationSummary,
} from '@/lib/kfactory/artifacts';
import { KFactoryArtifactCursorError } from '@/lib/kfactory/artifacts';
import type {
  KFactoryConfigurationRevision,
  KFactoryConfigurationRevisionSummary,
  KFactoryConfigurationSummary,
} from '@/lib/kfactory/configurations';
import type {
  KFactoryDocument,
  KFactoryDocumentRevision,
  KFactoryDocumentSummary,
} from '@/lib/kfactory/documents';
import { KFactoryDocumentCursorError } from '@/lib/kfactory/documents';
import {
  getKFactoryConfigurationForOwner,
  getKFactoryDocumentForOwner,
  getKFactoryMessageForOwner,
  getKFactoryTaskForOwner,
  getKFactoryTaskTransitionsForOwner,
  listKFactoryConfigurationsForOwner,
  listKFactoryConfigurationRevisionsForOwner,
  listKFactoryDocumentsForOwner,
  listKFactoryMessagesForOwner,
  listKFactoryTasksForOwner,
  readKFactoryConfigurationJournalForOwner,
  readKFactoryConfigurationRevisionForOwner,
  readKFactoryDocumentRevisionForOwner,
  readKFactoryTaskJournalForOwner,
  readKFactoryTaskRevisionForOwner,
} from '@/lib/kfactory/runtime';
import {
  getKFactoryArtifactConsumersForOwner,
  getKFactoryHandoffForOwner,
  getKFactoryHandoffRevisionForOwner,
  listKFactoryArtifactsForOwner,
  listKFactoryHandoffsForOwner,
} from '@/lib/kfactory/handoff-runtime';
import {
  KFactoryHandoffCursorError,
  type KFactoryHandoff,
  type KFactoryHandoffRevision,
  type KFactoryHandoffSummary,
} from '@/lib/kfactory/handoffs';
import { KFactoryJournalCursorError } from '@/lib/kfactory/journal';
import {
  KFactoryMessageCursorError,
  type KFactoryMessage,
  type KFactoryMessageSummary,
} from '@/lib/kfactory/messages';
import type { KFactoryTask, KFactoryTaskRevision, KFactoryTaskSummary } from '@/lib/kfactory/tasks';
import type { KFactoryTaskTransitionsRead } from '@/lib/kfactory/transitions';
import type { KFactoryViewerUuidParamKey, ParsedKFactoryViewerQuery } from './viewer-query';

const DOCUMENT_PAGE_SIZE = 20;
const HANDOFF_PAGE_SIZE = 20;
const MESSAGE_PAGE_SIZE = 20;
const JOURNAL_PAGE_SIZE = 20;
const PUBLICATION_PAGE_SIZE = 20;

type RawJournalEntry = Awaited<
  ReturnType<typeof readKFactoryTaskJournalForOwner>
>['entries'][number];

export type KFactoryViewerJournalEntry = Omit<RawJournalEntry, 'timestamp'> & {
  timestamp: string;
};

export type KFactoryViewerStaleReason = 'invalid' | 'not_available';

export type KFactoryViewerPagedList<T> = {
  items: T[];
  nextCursor: string | null;
  cursorStale: boolean;
};

export type KFactoryViewerRevisionSelection<TRevision> =
  | { kind: 'current'; revision: TRevision }
  | { kind: 'revision'; revision: TRevision }
  | { kind: 'stale'; reason: KFactoryViewerStaleReason };

export type KFactoryViewerConfigurationSelection =
  | { kind: 'none' }
  | { kind: 'stale'; reason: KFactoryViewerStaleReason }
  | {
      kind: 'ready';
      configuration: KFactoryConfigurationSummary;
      revisions: KFactoryConfigurationRevisionSummary[];
      revision: KFactoryViewerRevisionSelection<KFactoryConfigurationRevision>;
      journal: KFactoryViewerPagedList<KFactoryViewerJournalEntry>;
    };

export type KFactoryViewerTaskPromptRevision =
  KFactoryViewerRevisionSelection<KFactoryTaskRevision>;

export type KFactoryViewerDocumentSelection =
  | { kind: 'none' }
  | { kind: 'stale'; reason: KFactoryViewerStaleReason }
  | {
      kind: 'ready';
      document: KFactoryDocument;
      revision: KFactoryViewerRevisionSelection<KFactoryDocumentRevision>;
    };

export type KFactoryViewerHandoffSelection =
  | { kind: 'none' }
  | { kind: 'stale'; reason: KFactoryViewerStaleReason }
  | {
      kind: 'ready';
      handoff: KFactoryHandoff;
      revision: KFactoryViewerRevisionSelection<KFactoryHandoffRevision>;
    };

export type KFactoryViewerMessageSelection =
  | { kind: 'none' }
  | { kind: 'stale'; reason: KFactoryViewerStaleReason }
  | { kind: 'ready'; message: KFactoryMessage };

export type KFactoryViewerPublicationEntry = {
  publication: KFactoryArtifactPublicationSummary;
  consumers: KFactoryArtifactConsumersResult | null;
};

export type KFactoryViewerTaskSelection =
  | { kind: 'none' }
  | { kind: 'stale'; reason: KFactoryViewerStaleReason }
  | {
      kind: 'ready';
      task: KFactoryTask;
      promptRevision: KFactoryViewerTaskPromptRevision;
      transitions: KFactoryTaskTransitionsRead;
      documents: KFactoryViewerPagedList<KFactoryDocumentSummary>;
      document: KFactoryViewerDocumentSelection;
      publications: KFactoryViewerPagedList<KFactoryViewerPublicationEntry>;
      handoffs: KFactoryViewerPagedList<KFactoryHandoffSummary>;
      handoff: KFactoryViewerHandoffSelection;
      messages: KFactoryViewerPagedList<KFactoryMessageSummary>;
      messagesView: 'all' | 'open-questions';
      message: KFactoryViewerMessageSelection;
      journal: KFactoryViewerPagedList<KFactoryViewerJournalEntry>;
    };

export type KFactoryViewerData =
  | { status: 'unavailable' }
  | {
      status: 'ready';
      configurations: KFactoryConfigurationSummary[];
      tasks: KFactoryTaskSummary[];
      configuration: KFactoryViewerConfigurationSelection;
      task: KFactoryViewerTaskSelection;
    };

type SelectionValue = { kind: 'absent' } | { kind: 'invalid' } | { kind: 'value'; value: string };

function selectValue(
  parsed: ParsedKFactoryViewerQuery,
  key: KFactoryViewerUuidParamKey
): SelectionValue {
  if (parsed.invalid.has(key)) return { kind: 'invalid' };
  const value = parsed.query[key];
  return value === undefined ? { kind: 'absent' } : { kind: 'value', value };
}

function serializeJournalEntry(entry: RawJournalEntry): KFactoryViewerJournalEntry {
  return {
    ...entry,
    timestamp: entry.timestamp.toISOString(),
  };
}

async function loadPagedList<T>(
  cursor: SelectionValue,
  load: (cursor: string | undefined) => Promise<{ items: T[]; nextCursor: string | null }>,
  isCursorError: (error: unknown) => boolean
): Promise<KFactoryViewerPagedList<T>> {
  if (cursor.kind === 'invalid') {
    const first = await load(undefined);
    return { ...first, cursorStale: true };
  }
  const cursorValue = cursor.kind === 'value' ? cursor.value : undefined;
  try {
    const page = await load(cursorValue);
    return { ...page, cursorStale: false };
  } catch (error) {
    if (cursorValue !== undefined && isCursorError(error)) {
      const first = await load(undefined);
      return { ...first, cursorStale: true };
    }
    throw error;
  }
}

async function loadConfigurationSection(
  ownerId: string,
  parsed: ParsedKFactoryViewerQuery
): Promise<KFactoryViewerConfigurationSelection> {
  const selection = selectValue(parsed, 'configuration');
  if (selection.kind === 'absent') return { kind: 'none' };
  if (selection.kind === 'invalid') return { kind: 'stale', reason: 'invalid' };

  const configuration = await getKFactoryConfigurationForOwner(ownerId, selection.value);
  if (!configuration) return { kind: 'stale', reason: 'not_available' };

  const revisions = await listKFactoryConfigurationRevisionsForOwner(ownerId, configuration.id);
  if (!revisions) return { kind: 'stale', reason: 'not_available' };

  const revisionSelection = selectValue(parsed, 'configurationRevision');
  let revision: KFactoryViewerRevisionSelection<KFactoryConfigurationRevision>;
  if (revisionSelection.kind === 'invalid') {
    revision = { kind: 'stale', reason: 'invalid' };
  } else if (
    revisionSelection.kind === 'absent' ||
    revisionSelection.value === configuration.currentRevisionId
  ) {
    const currentRevision = await readKFactoryConfigurationRevisionForOwner(
      ownerId,
      configuration.id,
      configuration.currentRevisionId
    );
    revision = currentRevision
      ? { kind: 'current', revision: currentRevision }
      : { kind: 'stale', reason: 'not_available' };
  } else if (!revisions.some(entry => entry.id === revisionSelection.value)) {
    revision = { kind: 'stale', reason: 'not_available' };
  } else {
    const selected = await readKFactoryConfigurationRevisionForOwner(
      ownerId,
      configuration.id,
      revisionSelection.value
    );
    revision = selected
      ? { kind: 'revision', revision: selected }
      : { kind: 'stale', reason: 'not_available' };
  }

  const journal = await loadPagedList(
    selectValue(parsed, 'configurationJournalCursor'),
    async cursor => {
      const page = await readKFactoryConfigurationJournalForOwner(ownerId, configuration.id, {
        limit: JOURNAL_PAGE_SIZE,
        ...(cursor !== undefined ? { cursor } : {}),
      });
      return {
        items: page.entries.map(serializeJournalEntry),
        nextCursor: page.nextCursor,
      };
    },
    error => error instanceof KFactoryJournalCursorError
  );

  return {
    kind: 'ready',
    configuration,
    revisions,
    revision,
    journal,
  };
}

async function loadDocumentSelection(
  ownerId: string,
  taskId: string,
  parsed: ParsedKFactoryViewerQuery
): Promise<KFactoryViewerDocumentSelection> {
  const selection = selectValue(parsed, 'document');
  if (selection.kind === 'absent') return { kind: 'none' };
  if (selection.kind === 'invalid') return { kind: 'stale', reason: 'invalid' };

  const document = await getKFactoryDocumentForOwner(ownerId, taskId, selection.value);
  if (!document) return { kind: 'stale', reason: 'not_available' };

  const currentRevision: KFactoryDocumentRevision = {
    id: document.currentRevision.id,
    documentId: document.id,
    taskId: document.taskId,
    version: document.currentRevision.version,
    role: document.currentRevision.role,
    mediaType: document.currentRevision.mediaType,
    content: document.content,
    createdBy: document.currentRevision.createdBy,
    createdAt: document.currentRevision.createdAt,
  };
  const revisionSelection = selectValue(parsed, 'documentRevision');
  let revision: KFactoryViewerRevisionSelection<KFactoryDocumentRevision>;
  if (revisionSelection.kind === 'invalid') {
    revision = { kind: 'stale', reason: 'invalid' };
  } else if (
    revisionSelection.kind === 'absent' ||
    revisionSelection.value === document.currentRevision.id
  ) {
    revision = { kind: 'current', revision: currentRevision };
  } else if (!document.revisions.some(entry => entry.id === revisionSelection.value)) {
    revision = { kind: 'stale', reason: 'not_available' };
  } else {
    const selected = await readKFactoryDocumentRevisionForOwner(
      ownerId,
      taskId,
      document.id,
      revisionSelection.value
    );
    revision = selected
      ? { kind: 'revision', revision: selected }
      : { kind: 'stale', reason: 'not_available' };
  }

  return { kind: 'ready', document, revision };
}

async function loadHandoffSelection(
  ownerId: string,
  taskId: string,
  parsed: ParsedKFactoryViewerQuery
): Promise<KFactoryViewerHandoffSelection> {
  const selection = selectValue(parsed, 'handoff');
  if (selection.kind === 'absent') return { kind: 'none' };
  if (selection.kind === 'invalid') return { kind: 'stale', reason: 'invalid' };

  const handoff = await getKFactoryHandoffForOwner(ownerId, taskId, selection.value);
  if (!handoff) return { kind: 'stale', reason: 'not_available' };

  const revisionSelection = selectValue(parsed, 'handoffRevision');
  let revision: KFactoryViewerRevisionSelection<KFactoryHandoffRevision>;
  if (revisionSelection.kind === 'invalid') {
    revision = { kind: 'stale', reason: 'invalid' };
  } else if (
    revisionSelection.kind === 'absent' ||
    revisionSelection.value === handoff.currentRevision.id
  ) {
    revision = { kind: 'current', revision: handoff.currentRevision };
  } else if (!handoff.revisions.some(entry => entry.id === revisionSelection.value)) {
    revision = { kind: 'stale', reason: 'not_available' };
  } else {
    const selected = await getKFactoryHandoffRevisionForOwner(
      ownerId,
      taskId,
      handoff.id,
      revisionSelection.value
    );
    revision = selected
      ? { kind: 'revision', revision: selected }
      : { kind: 'stale', reason: 'not_available' };
  }

  return { kind: 'ready', handoff, revision };
}

async function loadMessageSelection(
  ownerId: string,
  taskId: string,
  parsed: ParsedKFactoryViewerQuery
): Promise<KFactoryViewerMessageSelection> {
  const selection = selectValue(parsed, 'message');
  if (selection.kind === 'absent') return { kind: 'none' };
  if (selection.kind === 'invalid') return { kind: 'stale', reason: 'invalid' };

  const message = await getKFactoryMessageForOwner(ownerId, taskId, selection.value);
  return message ? { kind: 'ready', message } : { kind: 'stale', reason: 'not_available' };
}

async function loadTaskSection(
  ownerId: string,
  parsed: ParsedKFactoryViewerQuery
): Promise<KFactoryViewerTaskSelection> {
  const selection = selectValue(parsed, 'task');
  if (selection.kind === 'absent') return { kind: 'none' };
  if (selection.kind === 'invalid') return { kind: 'stale', reason: 'invalid' };

  const taskId = selection.value;
  const task = await getKFactoryTaskForOwner(ownerId, taskId);
  if (!task) return { kind: 'stale', reason: 'not_available' };

  const transitions = await getKFactoryTaskTransitionsForOwner(ownerId, taskId);
  if (!transitions) return { kind: 'stale', reason: 'not_available' };

  const revisionSelection = selectValue(parsed, 'revision');
  let promptRevision: KFactoryViewerTaskPromptRevision;
  if (revisionSelection.kind === 'invalid') {
    promptRevision = { kind: 'stale', reason: 'invalid' };
  } else if (
    revisionSelection.kind === 'absent' ||
    revisionSelection.value === task.currentRevisionId
  ) {
    const currentIndex = task.revisions.find(entry => entry.id === task.currentRevisionId);
    const currentRevision: KFactoryTaskRevision = {
      id: task.currentRevisionId,
      taskId: task.id,
      version: task.version,
      configurationId: task.configurationId,
      configurationRevisionId: task.configurationRevisionId,
      machineVersion: task.machineVersion,
      taskMachineVersion: task.taskMachineVersion,
      state: task.state,
      createdAt: currentIndex?.createdAt ?? task.updatedAt,
      prompt: task.prompt,
      milestones: task.milestones,
      units: task.units,
      graph: task.graph,
    };
    promptRevision = { kind: 'current', revision: currentRevision };
  } else if (!task.revisions.some(entry => entry.id === revisionSelection.value)) {
    promptRevision = { kind: 'stale', reason: 'not_available' };
  } else {
    const selected = await readKFactoryTaskRevisionForOwner(
      ownerId,
      taskId,
      revisionSelection.value
    );
    promptRevision = selected
      ? { kind: 'revision', revision: selected }
      : { kind: 'stale', reason: 'not_available' };
  }

  const documents = await loadPagedList(
    selectValue(parsed, 'documentsCursor'),
    async cursor => {
      const result = await listKFactoryDocumentsForOwner(ownerId, taskId, {
        status: 'all',
        limit: DOCUMENT_PAGE_SIZE,
        ...(cursor !== undefined ? { cursor } : {}),
      });
      if (result.status !== 'ok') throw new Error('KFactory documents are unavailable');
      return { items: result.documents, nextCursor: result.nextCursor };
    },
    error => error instanceof KFactoryDocumentCursorError
  );

  const document = await loadDocumentSelection(ownerId, taskId, parsed);

  const publications = await loadPagedList(
    selectValue(parsed, 'publicationsCursor'),
    async cursor => {
      const result = await listKFactoryArtifactsForOwner(ownerId, taskId, {
        limit: PUBLICATION_PAGE_SIZE,
        ...(cursor !== undefined ? { cursor } : {}),
      });
      if (result.status !== 'ok') throw new Error('KFactory publications are unavailable');
      const entries = await Promise.all(
        result.artifacts.map(async publication => ({
          publication,
          consumers: await getKFactoryArtifactConsumersForOwner(ownerId, taskId, publication.id),
        }))
      );
      return { items: entries, nextCursor: result.nextCursor };
    },
    error => error instanceof KFactoryArtifactCursorError
  );

  const handoffs = await loadPagedList(
    selectValue(parsed, 'handoffsCursor'),
    async cursor => {
      const result = await listKFactoryHandoffsForOwner(ownerId, taskId, {
        limit: HANDOFF_PAGE_SIZE,
        ...(cursor !== undefined ? { cursor } : {}),
      });
      if (result.status !== 'ok') throw new Error('KFactory handoffs are unavailable');
      return { items: result.handoffs, nextCursor: result.nextCursor };
    },
    error => error instanceof KFactoryHandoffCursorError
  );

  const handoff = await loadHandoffSelection(ownerId, taskId, parsed);

  const messagesView = parsed.query.messagesView === 'open-questions' ? 'open-questions' : 'all';
  const messages = await loadPagedList(
    selectValue(parsed, 'messagesCursor'),
    async cursor => {
      const result = await listKFactoryMessagesForOwner(ownerId, taskId, {
        openQuestions: messagesView === 'open-questions',
        limit: MESSAGE_PAGE_SIZE,
        ...(cursor !== undefined ? { cursor } : {}),
      });
      if (result.status !== 'ok') throw new Error('KFactory messages are unavailable');
      return { items: result.messages, nextCursor: result.nextCursor };
    },
    error => error instanceof KFactoryMessageCursorError
  );

  const message = await loadMessageSelection(ownerId, taskId, parsed);

  const journal = await loadPagedList(
    selectValue(parsed, 'journalCursor'),
    async cursor => {
      const page = await readKFactoryTaskJournalForOwner(ownerId, taskId, {
        limit: JOURNAL_PAGE_SIZE,
        ...(cursor !== undefined ? { cursor } : {}),
      });
      return {
        items: page.entries.map(serializeJournalEntry),
        nextCursor: page.nextCursor,
      };
    },
    error => error instanceof KFactoryJournalCursorError
  );

  return {
    kind: 'ready',
    task,
    promptRevision,
    transitions,
    documents,
    document,
    publications,
    handoffs,
    handoff,
    messages,
    messagesView,
    message,
    journal,
  };
}

export async function loadKFactoryViewer(
  ownerId: string,
  parsed: ParsedKFactoryViewerQuery
): Promise<KFactoryViewerData> {
  try {
    const [configurations, tasks, configuration, task] = await Promise.all([
      listKFactoryConfigurationsForOwner(ownerId),
      listKFactoryTasksForOwner(ownerId),
      loadConfigurationSection(ownerId, parsed),
      loadTaskSection(ownerId, parsed),
    ]);
    return {
      status: 'ready',
      configurations,
      tasks,
      configuration,
      task,
    };
  } catch {
    console.warn('KFactory viewer data unavailable');
    return { status: 'unavailable' };
  }
}
