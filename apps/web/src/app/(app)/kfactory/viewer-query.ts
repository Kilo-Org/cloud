import { z } from 'zod';

const UUID_PARAM_KEYS = [
  'task',
  'revision',
  'configuration',
  'configurationRevision',
  'document',
  'documentRevision',
  'documentsCursor',
  'handoff',
  'handoffRevision',
  'handoffsCursor',
  'publicationsCursor',
  'message',
  'messagesCursor',
  'journalCursor',
  'configurationJournalCursor',
] as const;

export type KFactoryViewerUuidParamKey = (typeof UUID_PARAM_KEYS)[number];

export type KFactoryViewerQuery = Partial<Record<KFactoryViewerUuidParamKey, string>> & {
  messagesView?: 'open-questions';
};

export type KFactoryViewerInvalidParam = KFactoryViewerUuidParamKey | 'messagesView';

export type ParsedKFactoryViewerQuery = {
  query: KFactoryViewerQuery;
  invalid: ReadonlySet<KFactoryViewerInvalidParam>;
};

export type KFactoryViewerHrefPatch = Partial<
  Record<KFactoryViewerUuidParamKey, string | null | undefined>
> & {
  messagesView?: 'open-questions' | 'all' | null;
};

const uuidSchema = z.uuid();

const TASK_SCOPED_KEYS = [
  'revision',
  'document',
  'documentRevision',
  'documentsCursor',
  'handoff',
  'handoffRevision',
  'handoffsCursor',
  'publicationsCursor',
  'message',
  'messagesCursor',
  'messagesView',
  'journalCursor',
] as const;

function readSingleParam(
  searchParams: NextAppSearchParams,
  key: string
): { kind: 'absent' } | { kind: 'invalid' } | { kind: 'valid'; value: string } {
  const raw = searchParams[key];
  if (raw === undefined) return { kind: 'absent' };
  if (typeof raw !== 'string' || raw.length === 0) return { kind: 'invalid' };
  return { kind: 'valid', value: raw };
}

export function parseKFactoryViewerQuery(
  searchParams: NextAppSearchParams
): ParsedKFactoryViewerQuery {
  const query: KFactoryViewerQuery = {};
  const invalid = new Set<KFactoryViewerInvalidParam>();

  for (const key of UUID_PARAM_KEYS) {
    const param = readSingleParam(searchParams, key);
    if (param.kind === 'absent') continue;
    if (param.kind === 'invalid') {
      invalid.add(key);
      continue;
    }
    const parsed = uuidSchema.safeParse(param.value);
    if (parsed.success) query[key] = parsed.data;
    else invalid.add(key);
  }

  const messagesView = readSingleParam(searchParams, 'messagesView');
  if (messagesView.kind === 'valid') {
    if (messagesView.value === 'open-questions') query.messagesView = 'open-questions';
    else if (messagesView.value !== 'all') invalid.add('messagesView');
  } else if (messagesView.kind === 'invalid') {
    invalid.add('messagesView');
  }

  return { query, invalid };
}

export function buildKFactoryViewerHref(
  base: KFactoryViewerQuery,
  patch: KFactoryViewerHrefPatch = {}
): string {
  const merged: KFactoryViewerQuery = { ...base };
  for (const key of UUID_PARAM_KEYS) {
    if (!(key in patch)) continue;
    const value = patch[key];
    if (typeof value === 'string') merged[key] = value;
    else delete merged[key];
  }
  if ('messagesView' in patch) {
    if (patch.messagesView === 'open-questions') merged.messagesView = 'open-questions';
    else delete merged.messagesView;
  }

  const params = new URLSearchParams();
  for (const key of UUID_PARAM_KEYS) {
    const value = merged[key];
    if (value !== undefined) params.set(key, value);
  }
  if (merged.messagesView === 'open-questions') params.set('messagesView', 'open-questions');
  const serialized = params.toString();
  return serialized.length > 0 ? `/kfactory?${serialized}` : '/kfactory';
}

function withoutTaskSelection(query: KFactoryViewerQuery): KFactoryViewerQuery {
  const next: KFactoryViewerQuery = { ...query };
  delete next.task;
  for (const key of TASK_SCOPED_KEYS) delete next[key];
  return next;
}

export function taskHref(query: KFactoryViewerQuery, taskId: string): string {
  return buildKFactoryViewerHref(withoutTaskSelection(query), { task: taskId });
}

export function clearTaskHref(query: KFactoryViewerQuery): string {
  return buildKFactoryViewerHref(withoutTaskSelection(query));
}

export function promptRevisionHref(query: KFactoryViewerQuery, revisionId: string): string {
  return buildKFactoryViewerHref(query, { revision: revisionId });
}

export function currentPromptHref(query: KFactoryViewerQuery): string {
  return buildKFactoryViewerHref(query, { revision: null });
}

export function configurationHref(
  query: KFactoryViewerQuery,
  configurationId: string,
  configurationRevisionId?: string
): string {
  return buildKFactoryViewerHref(query, {
    configuration: configurationId,
    configurationRevision: configurationRevisionId ?? null,
    configurationJournalCursor: null,
  });
}

export function clearConfigurationHref(query: KFactoryViewerQuery): string {
  return buildKFactoryViewerHref(query, {
    configuration: null,
    configurationRevision: null,
    configurationJournalCursor: null,
  });
}

export function configurationJournalCursorHref(
  query: KFactoryViewerQuery,
  cursor: string | null
): string {
  return buildKFactoryViewerHref(query, { configurationJournalCursor: cursor });
}

export function documentHref(
  query: KFactoryViewerQuery,
  documentId: string,
  documentRevisionId?: string
): string {
  return buildKFactoryViewerHref(query, {
    document: documentId,
    documentRevision: documentRevisionId ?? null,
  });
}

export function clearDocumentHref(query: KFactoryViewerQuery): string {
  return buildKFactoryViewerHref(query, {
    document: null,
    documentRevision: null,
  });
}

export function clearDocumentRevisionHref(query: KFactoryViewerQuery): string {
  return buildKFactoryViewerHref(query, { documentRevision: null });
}

export function documentsCursorHref(query: KFactoryViewerQuery, cursor: string | null): string {
  return buildKFactoryViewerHref(query, { documentsCursor: cursor });
}

export function handoffHref(
  query: KFactoryViewerQuery,
  handoffId: string,
  handoffRevisionId?: string
): string {
  return buildKFactoryViewerHref(query, {
    handoff: handoffId,
    handoffRevision: handoffRevisionId ?? null,
  });
}

export function clearHandoffHref(query: KFactoryViewerQuery): string {
  return buildKFactoryViewerHref(query, {
    handoff: null,
    handoffRevision: null,
  });
}

export function clearHandoffRevisionHref(query: KFactoryViewerQuery): string {
  return buildKFactoryViewerHref(query, { handoffRevision: null });
}

export function handoffsCursorHref(query: KFactoryViewerQuery, cursor: string | null): string {
  return buildKFactoryViewerHref(query, { handoffsCursor: cursor });
}

export function publicationsCursorHref(query: KFactoryViewerQuery, cursor: string | null): string {
  return buildKFactoryViewerHref(query, { publicationsCursor: cursor });
}

export function messageHref(query: KFactoryViewerQuery, messageId: string): string {
  return buildKFactoryViewerHref(query, { message: messageId });
}

export function clearMessageHref(query: KFactoryViewerQuery): string {
  return buildKFactoryViewerHref(query, { message: null });
}

export function messagesViewHref(
  query: KFactoryViewerQuery,
  view: 'all' | 'open-questions'
): string {
  return buildKFactoryViewerHref(query, {
    messagesView: view === 'all' ? null : view,
    messagesCursor: null,
  });
}

export function messagesCursorHref(query: KFactoryViewerQuery, cursor: string | null): string {
  return buildKFactoryViewerHref(query, { messagesCursor: cursor });
}

export function journalCursorHref(query: KFactoryViewerQuery, cursor: string | null): string {
  return buildKFactoryViewerHref(query, { journalCursor: cursor });
}

export function refreshHref(query: KFactoryViewerQuery): string {
  return buildKFactoryViewerHref(query);
}
