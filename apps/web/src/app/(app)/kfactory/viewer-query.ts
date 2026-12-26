import { z } from 'zod';
import { stableIdSchema } from '@/lib/kfactory/tasks';

const UUID_PARAM_KEYS = [
  'task',
  'revision',
  'configuration',
  'configurationRevision',
  'document',
  'documentRevision',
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

const selections = {
  milestone: stableIdSchema,
  unit: stableIdSchema,
  folder: z
    .string()
    .max(200)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*){0,8}$/),
  tab: z.literal('execution'),
  view: z.literal('diagram'),
  section: z.literal('profiles'),
  messagesView: z.literal('open-questions'),
};

const selectionSchema = z.object(selections).partial();
export type KFactoryViewerQuery = Partial<Record<KFactoryViewerUuidParamKey, string>> &
  z.infer<typeof selectionSchema>;
export type KFactoryViewerInvalidParam = keyof KFactoryViewerQuery;

export type ParsedKFactoryViewerQuery = {
  query: KFactoryViewerQuery;
  invalid: ReadonlySet<KFactoryViewerInvalidParam>;
};

export type KFactoryViewerHrefPatch = {
  [K in keyof KFactoryViewerQuery]?: KFactoryViewerQuery[K] | null;
};

const uuidSchema = z.uuid();

const QUERY_KEYS = [...UUID_PARAM_KEYS, ...selectionSchema.keyof().options];

const EXECUTION_QUERY_KEYS = [
  'unit',
  'view',
  'revision',
  'message',
  'handoff',
  'handoffRevision',
  'messagesView',
  'messagesCursor',
  'handoffsCursor',
  'journalCursor',
  'publicationsCursor',
] as const;

export function parseKFactoryViewerQuery(
  searchParams: NextAppSearchParams
): ParsedKFactoryViewerQuery {
  const query: KFactoryViewerQuery = {};
  const invalid = new Set<KFactoryViewerInvalidParam>();

  for (const key of QUERY_KEYS) {
    const raw = searchParams[key];
    if (raw === undefined || (key === 'messagesView' && raw === 'all')) continue;
    const schema = key in selections ? selections[key as keyof typeof selections] : uuidSchema;
    const parsed = schema.safeParse(raw);
    if (parsed.success) Object.assign(query, { [key]: parsed.data });
    else invalid.add(key);
  }

  if (EXECUTION_QUERY_KEYS.some(key => query[key] !== undefined || invalid.has(key))) {
    query.tab = 'execution';
  }
  return { query, invalid };
}

export function buildKFactoryViewerHref(
  base: KFactoryViewerQuery,
  patch: KFactoryViewerHrefPatch = {}
): string {
  const merged = { ...base, ...patch };
  const params = new URLSearchParams();
  for (const key of QUERY_KEYS) {
    const value = merged[key];
    if (value != null) params.set(key, value);
  }
  const serialized = params.toString();
  return serialized.length > 0 ? `/kfactory?${serialized}` : '/kfactory';
}

export function taskHref(query: KFactoryViewerQuery, task: string, milestone?: string): string {
  return buildKFactoryViewerHref({ task, milestone, tab: query.tab, view: query.view });
}

export function unitHref(query: KFactoryViewerQuery, unit: string, milestone?: string) {
  return buildKFactoryViewerHref({
    task: query.task,
    milestone,
    revision: query.revision,
    tab: 'execution',
    view: query.view,
    unit,
  });
}

export function promptRevisionHref(query: KFactoryViewerQuery, revisionId: string): string {
  return buildKFactoryViewerHref({
    task: query.task,
    revision: revisionId,
    tab: 'execution',
    view: query.view,
  });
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
    folder: null,
    document: documentId,
    documentRevision: documentRevisionId ?? null,
  });
}

export function folderHref(query: KFactoryViewerQuery, folder: string) {
  return buildKFactoryViewerHref(query, {
    folder: folder || null,
    document: null,
    documentRevision: null,
  });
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
