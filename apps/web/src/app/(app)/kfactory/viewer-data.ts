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
import {
  MAX_KFACTORY_DOCUMENTS_PER_TASK,
  MAX_KFACTORY_DOCUMENT_LIST_LIMIT,
} from '@/lib/kfactory/documents';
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
  listKFactoryTaskTreeForOwner,
  readKFactoryConfigurationJournalForOwner,
  readKFactoryConfigurationRevisionForOwner,
  readKFactoryDocumentRevisionForOwner,
  readKFactoryTaskJournalForOwner,
  readKFactoryTaskRevisionForOwner,
} from '@/lib/kfactory/runtime';
import {
  getKFactoryArtifactConsumersBatchForOwner,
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
import type {
  KFactoryTask,
  KFactoryTaskRevision,
  KFactoryTaskTreeItem,
} from '@/lib/kfactory/tasks';
import type { KFactoryTaskTransitionsRead } from '@/lib/kfactory/transitions';
import {
  KFACTORY_VIEWER_MESSAGES_VIEWS,
  KFACTORY_VIEWER_TABS,
  type KFactoryViewerMessagesView,
  type KFactoryViewerQuery,
  type KFactoryViewerUuidParamKey,
  type ParsedKFactoryViewerQuery,
} from './viewer-query';

const HANDOFF_PAGE_SIZE = 20;
const MESSAGE_PAGE_SIZE = 20;
const JOURNAL_PAGE_SIZE = 20;
const PUBLICATION_PAGE_SIZE = 20;

type RawJournalEntry = Extract<
  Awaited<ReturnType<typeof readKFactoryTaskJournalForOwner>>,
  { status: 'ok' }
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
      transitions: KFactoryTaskTransitionsRead | null;
      documents: KFactoryDocumentSummary[];
      document: KFactoryViewerDocumentSelection;
      activity: KFactoryActivity | null;
    };

export type KFactoryActivity = {
  publications: KFactoryViewerPagedList<KFactoryViewerPublicationEntry>;
  handoffs: KFactoryViewerPagedList<KFactoryHandoffSummary>;
  handoff: KFactoryViewerHandoffSelection;
  messages: KFactoryViewerPagedList<KFactoryMessageSummary>;
  messagesView: KFactoryViewerMessagesView;
  message: KFactoryViewerMessageSelection;
  journal: KFactoryViewerPagedList<KFactoryViewerJournalEntry>;
};

export type KFactoryViewerData =
  | { status: 'unavailable' }
  | {
      status: 'ready';
      configurations: KFactoryConfigurationSummary[];
      tasks: KFactoryTaskTreeItem[];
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
  parsed: ParsedKFactoryViewerQuery,
  documents: KFactoryDocumentSummary[]
): Promise<KFactoryViewerDocumentSelection> {
  const selection = selectValue(parsed, 'document');
  if (selection.kind === 'absent') return { kind: 'none' };
  if (selection.kind === 'invalid') return { kind: 'stale', reason: 'invalid' };

  if (!documents.some(item => item.id === selection.value)) {
    return { kind: 'stale', reason: 'not_available' };
  }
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

async function loadFiles(ownerId: string, taskId: string, query: KFactoryViewerQuery) {
  const files: KFactoryDocumentSummary[] = [];
  let cursor: string | null = null;
  // Folders can span API pages. Assemble the bounded metadata index before grouping paths.
  for (
    let offset = 0;
    offset < MAX_KFACTORY_DOCUMENTS_PER_TASK;
    offset += MAX_KFACTORY_DOCUMENT_LIST_LIMIT
  ) {
    const result = await listKFactoryDocumentsForOwner(ownerId, taskId, {
      status: 'all',
      unitId: query.unit,
      milestoneId: query.unit ? undefined : query.milestone,
      limit: MAX_KFACTORY_DOCUMENT_LIST_LIMIT,
      cursor,
    });
    if (result.status !== 'ok') throw new Error('KFactory documents are unavailable');
    for (const file of result.documents) {
      if (query.unit) {
        if (file.scope === 'unit' && file.unitId === query.unit) files.push(file);
      } else if (query.milestone) {
        if (file.scope === 'milestone' && file.milestoneId === query.milestone) files.push(file);
      } else if (file.scope === 'task') files.push(file);
    }
    cursor = result.nextCursor;
    if (!cursor) break;
  }
  return files;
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
  parsed: ParsedKFactoryViewerQuery,
  defaultTaskId?: string
): Promise<KFactoryViewerTaskSelection> {
  const selection = selectValue(parsed, 'task');
  if (selection.kind === 'invalid') return { kind: 'stale', reason: 'invalid' };
  const taskId = selection.kind === 'value' ? selection.value : defaultTaskId;
  if (!taskId) return { kind: 'none' };
  if (parsed.invalid.has('milestone') || parsed.invalid.has('unit'))
    return { kind: 'stale', reason: 'invalid' };
  const task = await getKFactoryTaskForOwner(ownerId, taskId);
  if (!task) return { kind: 'stale', reason: 'not_available' };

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

  const { query } = parsed;
  const snapshot = promptRevision.kind === 'revision' ? promptRevision.revision : task;
  if (query.milestone && !snapshot.milestones.some(m => m.id === query.milestone)) {
    return { kind: 'stale', reason: 'not_available' };
  }
  if (
    query.unit &&
    !snapshot.units.some(
      unit => unit.id === query.unit && (!query.milestone || unit.milestoneId === query.milestone)
    )
  ) {
    return { kind: 'stale', reason: 'not_available' };
  }
  const showFiles =
    query.tab !== KFACTORY_VIEWER_TABS.execution ||
    (query.unit && promptRevision.kind === 'current');
  const showTransitions =
    query.tab === KFACTORY_VIEWER_TABS.execution &&
    promptRevision.kind === 'current' &&
    (!query.milestone || query.unit);
  const [documents, transitions] = await Promise.all([
    showFiles ? loadFiles(ownerId, taskId, query) : [],
    showTransitions ? getKFactoryTaskTransitionsForOwner(ownerId, taskId) : null,
  ]);
  if (showTransitions && !transitions) return { kind: 'stale', reason: 'not_available' };
  const document: KFactoryViewerDocumentSelection = showFiles
    ? await loadDocumentSelection(ownerId, taskId, parsed, documents)
    : { kind: 'none' };
  const base = { kind: 'ready' as const, task, transitions, promptRevision, documents, document };
  if (
    query.tab !== KFACTORY_VIEWER_TABS.execution ||
    query.milestone ||
    query.unit ||
    promptRevision.kind === 'revision'
  ) {
    return { ...base, activity: null };
  }

  const messagesView =
    parsed.query.messagesView === KFACTORY_VIEWER_MESSAGES_VIEWS.openQuestions
      ? KFACTORY_VIEWER_MESSAGES_VIEWS.openQuestions
      : KFACTORY_VIEWER_MESSAGES_VIEWS.all;

  const [publications, handoffs, handoff, messages, message, journal] = await Promise.all([
    loadPagedList(
      selectValue(parsed, 'publicationsCursor'),
      async cursor => {
        const result = await listKFactoryArtifactsForOwner(ownerId, taskId, {
          limit: PUBLICATION_PAGE_SIZE,
          ...(cursor !== undefined ? { cursor } : {}),
        });
        if (result.status !== 'ok') throw new Error('KFactory publications are unavailable');
        if (result.artifacts.length === 0) {
          return { items: [], nextCursor: result.nextCursor };
        }
        const consumersByPublicationId = await getKFactoryArtifactConsumersBatchForOwner(
          ownerId,
          taskId,
          result.artifacts.map(publication => publication.id)
        );
        const entries = result.artifacts.map(publication => ({
          publication,
          consumers: consumersByPublicationId.get(publication.id) ?? null,
        }));
        return { items: entries, nextCursor: result.nextCursor };
      },
      error => error instanceof KFactoryArtifactCursorError
    ),
    loadPagedList(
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
    ),
    loadHandoffSelection(ownerId, taskId, parsed),
    loadPagedList(
      selectValue(parsed, 'messagesCursor'),
      async cursor => {
        const result = await listKFactoryMessagesForOwner(ownerId, taskId, {
          openQuestions: messagesView === KFACTORY_VIEWER_MESSAGES_VIEWS.openQuestions,
          limit: MESSAGE_PAGE_SIZE,
          ...(cursor !== undefined ? { cursor } : {}),
        });
        if (result.status !== 'ok') throw new Error('KFactory messages are unavailable');
        return { items: result.messages, nextCursor: result.nextCursor };
      },
      error => error instanceof KFactoryMessageCursorError
    ),
    loadMessageSelection(ownerId, taskId, parsed),
    loadPagedList(
      selectValue(parsed, 'journalCursor'),
      async cursor => {
        const page = await readKFactoryTaskJournalForOwner(ownerId, taskId, {
          limit: JOURNAL_PAGE_SIZE,
          ...(cursor !== undefined ? { cursor } : {}),
        });
        if (page.status === 'not_found') return { items: [], nextCursor: null };
        return {
          items: page.entries.map(serializeJournalEntry),
          nextCursor: page.nextCursor,
        };
      },
      error => error instanceof KFactoryJournalCursorError
    ),
  ]);

  return {
    ...base,
    activity: { publications, handoffs, handoff, messages, messagesView, message, journal },
  };
}

export async function loadKFactoryViewer(
  ownerId: string,
  parsed: ParsedKFactoryViewerQuery
): Promise<KFactoryViewerData> {
  try {
    const [configurations, tasks, configuration] = await Promise.all([
      listKFactoryConfigurationsForOwner(ownerId),
      listKFactoryTaskTreeForOwner(ownerId),
      loadConfigurationSection(ownerId, parsed),
    ]);
    const defaultTaskId =
      !Object.keys(parsed.query).length && !parsed.invalid.size ? tasks[0]?.id : undefined;
    const task = await loadTaskSection(ownerId, parsed, defaultTaskId);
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
