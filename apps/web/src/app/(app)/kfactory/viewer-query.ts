import { z } from 'zod';
import { stableIdSchema } from '@/lib/kfactory/tasks';
import {
  KFACTORY_VIEWER_MESSAGES_VIEWS,
  KFACTORY_VIEWER_TABS,
  type KFactoryViewerMessagesView,
} from './viewer-query-constants';

export { KFACTORY_VIEWER_MESSAGES_VIEWS, KFACTORY_VIEWER_TABS } from './viewer-query-constants';
export type { KFactoryViewerMessagesView, KFactoryViewerTab } from './viewer-query-constants';

const uuidSchema = z.uuid();

const VIEWER_QUERY_PARAM_METADATA = {
  task: { schema: uuidSchema, uuid: true, execution: false },
  revision: { schema: uuidSchema, uuid: true, execution: true },
  configuration: { schema: uuidSchema, uuid: true, execution: false },
  configurationRevision: { schema: uuidSchema, uuid: true, execution: false },
  document: { schema: uuidSchema, uuid: true, execution: false },
  documentRevision: { schema: uuidSchema, uuid: true, execution: false },
  handoff: { schema: uuidSchema, uuid: true, execution: true },
  handoffRevision: { schema: uuidSchema, uuid: true, execution: true },
  handoffsCursor: { schema: uuidSchema, uuid: true, execution: true },
  publicationsCursor: { schema: uuidSchema, uuid: true, execution: true },
  message: { schema: uuidSchema, uuid: true, execution: true },
  messagesCursor: { schema: uuidSchema, uuid: true, execution: true },
  journalCursor: { schema: uuidSchema, uuid: true, execution: true },
  configurationJournalCursor: { schema: uuidSchema, uuid: true, execution: false },
  milestone: { schema: stableIdSchema, uuid: false, execution: false },
  unit: { schema: stableIdSchema, uuid: false, execution: true },
  folder: {
    schema: z
      .string()
      .max(200)
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*){0,8}$/),
    uuid: false,
    execution: false,
  },
  tab: { schema: z.literal(KFACTORY_VIEWER_TABS.execution), uuid: false, execution: false },
  view: { schema: z.literal('diagram'), uuid: false, execution: true },
  section: { schema: z.literal('profiles'), uuid: false, execution: false },
  messagesView: {
    schema: z.literal(KFACTORY_VIEWER_MESSAGES_VIEWS.openQuestions),
    uuid: false,
    execution: true,
  },
} as const;

type ViewerQueryParamMetadata = typeof VIEWER_QUERY_PARAM_METADATA;
type ViewerQueryParamKey = keyof ViewerQueryParamMetadata;

export type KFactoryViewerUuidParamKey = {
  [K in ViewerQueryParamKey]: ViewerQueryParamMetadata[K]['uuid'] extends true ? K : never;
}[ViewerQueryParamKey];

type ViewerSelectionParamKey = Exclude<ViewerQueryParamKey, KFactoryViewerUuidParamKey>;

export type KFactoryViewerQuery = Partial<Record<KFactoryViewerUuidParamKey, string>> & {
  [K in ViewerSelectionParamKey]?: z.infer<ViewerQueryParamMetadata[K]['schema']>;
};
export type KFactoryViewerInvalidParam = keyof KFactoryViewerQuery;

export type ParsedKFactoryViewerQuery = {
  query: KFactoryViewerQuery;
  invalid: ReadonlySet<KFactoryViewerInvalidParam>;
};

export type KFactoryViewerHrefPatch = {
  [K in keyof KFactoryViewerQuery]?: KFactoryViewerQuery[K] | null;
};

const QUERY_KEYS = Object.keys(VIEWER_QUERY_PARAM_METADATA) as ViewerQueryParamKey[];

export function parseKFactoryViewerQuery(
  searchParams: NextAppSearchParams
): ParsedKFactoryViewerQuery {
  const query: KFactoryViewerQuery = {};
  const invalid = new Set<KFactoryViewerInvalidParam>();

  for (const key of QUERY_KEYS) {
    const meta = VIEWER_QUERY_PARAM_METADATA[key];
    const raw = searchParams[key];
    // messagesView=all is the default and is omitted from the parsed query, so
    // skip it before validation rather than treating it as a valid or invalid value.
    if (
      raw === undefined ||
      (key === 'messagesView' && raw === KFACTORY_VIEWER_MESSAGES_VIEWS.all)
    ) {
      continue;
    }
    const parsed = meta.schema.safeParse(raw);
    if (parsed.success) Object.assign(query, { [key]: parsed.data });
    else invalid.add(key);
  }

  // Any execution-scoped parameter, even one that failed validation, forces the
  // Execution tab so deep links with malformed execution params still land there.
  if (
    QUERY_KEYS.some(key => {
      const meta = VIEWER_QUERY_PARAM_METADATA[key];
      return meta.execution && (query[key] !== undefined || invalid.has(key));
    })
  ) {
    query.tab = KFACTORY_VIEWER_TABS.execution;
  }
  return { query, invalid };
}

export const KFACTORY_VIEWER_BASE_PATH = '/kfactory';

export function buildKFactoryViewerHref(
  base: KFactoryViewerQuery,
  patch: KFactoryViewerHrefPatch = {},
  basePath: string = KFACTORY_VIEWER_BASE_PATH
): string {
  const merged = { ...base, ...patch };
  const params = new URLSearchParams();
  for (const key of QUERY_KEYS) {
    const value = merged[key];
    if (value != null) params.set(key, value);
  }
  const serialized = params.toString();
  return serialized.length > 0 ? `${basePath}?${serialized}` : basePath;
}

export function taskHref(
  query: KFactoryViewerQuery,
  task: string,
  milestone?: string,
  basePath: string = KFACTORY_VIEWER_BASE_PATH
): string {
  return buildKFactoryViewerHref(
    { task, milestone, tab: query.tab, view: query.view },
    {},
    basePath
  );
}

export function unitHref(
  query: KFactoryViewerQuery,
  unit: string,
  milestone?: string,
  basePath: string = KFACTORY_VIEWER_BASE_PATH
) {
  return buildKFactoryViewerHref(
    {
      task: query.task,
      milestone,
      revision: query.revision,
      tab: KFACTORY_VIEWER_TABS.execution,
      view: query.view,
      unit,
    },
    {},
    basePath
  );
}

export function promptRevisionHref(
  query: KFactoryViewerQuery,
  revisionId: string,
  basePath: string = KFACTORY_VIEWER_BASE_PATH
): string {
  return buildKFactoryViewerHref(
    {
      task: query.task,
      revision: revisionId,
      tab: KFACTORY_VIEWER_TABS.execution,
      view: query.view,
    },
    {},
    basePath
  );
}

export function currentPromptHref(
  query: KFactoryViewerQuery,
  basePath: string = KFACTORY_VIEWER_BASE_PATH
): string {
  return buildKFactoryViewerHref(query, { revision: null }, basePath);
}

export function configurationHref(
  query: KFactoryViewerQuery,
  configurationId: string,
  configurationRevisionId?: string,
  basePath: string = KFACTORY_VIEWER_BASE_PATH
): string {
  return buildKFactoryViewerHref(
    query,
    {
      configuration: configurationId,
      configurationRevision: configurationRevisionId ?? null,
      configurationJournalCursor: null,
    },
    basePath
  );
}

export function clearConfigurationHref(
  query: KFactoryViewerQuery,
  basePath: string = KFACTORY_VIEWER_BASE_PATH
): string {
  return buildKFactoryViewerHref(
    query,
    {
      configuration: null,
      configurationRevision: null,
      configurationJournalCursor: null,
    },
    basePath
  );
}

export function configurationJournalCursorHref(
  query: KFactoryViewerQuery,
  cursor: string | null,
  basePath: string = KFACTORY_VIEWER_BASE_PATH
): string {
  return buildKFactoryViewerHref(query, { configurationJournalCursor: cursor }, basePath);
}

export function documentHref(
  query: KFactoryViewerQuery,
  documentId: string,
  documentRevisionId?: string,
  basePath: string = KFACTORY_VIEWER_BASE_PATH
): string {
  return buildKFactoryViewerHref(
    query,
    {
      folder: null,
      document: documentId,
      documentRevision: documentRevisionId ?? null,
    },
    basePath
  );
}

export function folderHref(
  query: KFactoryViewerQuery,
  folder: string,
  basePath: string = KFACTORY_VIEWER_BASE_PATH
) {
  return buildKFactoryViewerHref(
    query,
    {
      folder: folder || null,
      document: null,
      documentRevision: null,
    },
    basePath
  );
}

export function handoffHref(
  query: KFactoryViewerQuery,
  handoffId: string,
  handoffRevisionId?: string,
  basePath: string = KFACTORY_VIEWER_BASE_PATH
): string {
  return buildKFactoryViewerHref(
    query,
    {
      handoff: handoffId,
      handoffRevision: handoffRevisionId ?? null,
    },
    basePath
  );
}

export function clearHandoffHref(
  query: KFactoryViewerQuery,
  basePath: string = KFACTORY_VIEWER_BASE_PATH
): string {
  return buildKFactoryViewerHref(
    query,
    {
      handoff: null,
      handoffRevision: null,
    },
    basePath
  );
}

export function clearHandoffRevisionHref(
  query: KFactoryViewerQuery,
  basePath: string = KFACTORY_VIEWER_BASE_PATH
): string {
  return buildKFactoryViewerHref(query, { handoffRevision: null }, basePath);
}

export function handoffsCursorHref(
  query: KFactoryViewerQuery,
  cursor: string | null,
  basePath: string = KFACTORY_VIEWER_BASE_PATH
): string {
  return buildKFactoryViewerHref(query, { handoffsCursor: cursor }, basePath);
}

export function publicationsCursorHref(
  query: KFactoryViewerQuery,
  cursor: string | null,
  basePath: string = KFACTORY_VIEWER_BASE_PATH
): string {
  return buildKFactoryViewerHref(query, { publicationsCursor: cursor }, basePath);
}

export function messageHref(
  query: KFactoryViewerQuery,
  messageId: string,
  basePath: string = KFACTORY_VIEWER_BASE_PATH
): string {
  return buildKFactoryViewerHref(query, { message: messageId }, basePath);
}

export function clearMessageHref(
  query: KFactoryViewerQuery,
  basePath: string = KFACTORY_VIEWER_BASE_PATH
): string {
  return buildKFactoryViewerHref(query, { message: null }, basePath);
}

export function messagesViewHref(
  query: KFactoryViewerQuery,
  view: KFactoryViewerMessagesView,
  basePath: string = KFACTORY_VIEWER_BASE_PATH
): string {
  return buildKFactoryViewerHref(
    query,
    {
      messagesView: view === KFACTORY_VIEWER_MESSAGES_VIEWS.all ? null : view,
      messagesCursor: null,
    },
    basePath
  );
}

export function messagesCursorHref(
  query: KFactoryViewerQuery,
  cursor: string | null,
  basePath: string = KFACTORY_VIEWER_BASE_PATH
): string {
  return buildKFactoryViewerHref(query, { messagesCursor: cursor }, basePath);
}

export function journalCursorHref(
  query: KFactoryViewerQuery,
  cursor: string | null,
  basePath: string = KFACTORY_VIEWER_BASE_PATH
): string {
  return buildKFactoryViewerHref(query, { journalCursor: cursor }, basePath);
}

export function refreshHref(
  query: KFactoryViewerQuery,
  basePath: string = KFACTORY_VIEWER_BASE_PATH
): string {
  return buildKFactoryViewerHref(query, {}, basePath);
}
