/* eslint-disable max-lines */
import { z } from 'zod';
import { accountScopeGeneration, scopedStoreKey } from './account-scope';
import type {
  RemoteMcpAuth,
  RemoteMcpCachedTool,
  RemoteMcpOAuthState,
  RemoteMcpServer,
  RemoteMcpStore,
} from './remote-mcp';
import { normalizeRemoteMcpUrl } from './remote-mcp-url';
import { createSerialAsyncChain } from './serial-async-chain';

export const REMOTE_MCP_STORAGE_KEY = 'local:kiloRemoteMcpServers';
export const REMOTE_MCP_TOOLS_STORAGE_KEY = 'local:kiloRemoteMcpTools';

type MaybePromise<Value> = Promise<Value> | Value;

export interface RemoteMcpStorageArea {
  getItem(key: `local:${string}`): MaybePromise<unknown>;
  removeItem?(key: `local:${string}`): MaybePromise<void>;
  setItem(key: `local:${string}`, value: unknown): MaybePromise<void>;
}

export type RemoteMcpServerDraft = Pick<
  RemoteMcpServer,
  'allowInSafeMode' | 'auth' | 'displayName' | 'enabled' | 'url'
> &
  Partial<
    Pick<
      RemoteMcpServer,
      'cachedTools' | 'id' | 'lastConnectedAt' | 'lastError' | 'slug' | 'status'
    >
  >;

type RemoteMcpServerRecord = Omit<RemoteMcpServer, 'cachedTools'>;
interface StoredRemoteMcpServerStore {
  servers: RemoteMcpServerRecord[];
}
interface RemoteMcpToolsStore {
  tools: Record<string, readonly RemoteMcpCachedTool[]>;
}
type OAuthServerRecord = RemoteMcpServerRecord & { readonly cachedTools?: unknown };
interface NormalizedOAuthStore {
  readonly servers: readonly OAuthServerRecord[];
}

const nonEmptyStringSchema = z.string().min(1);
// SDK OAuthClientInformation: client_id is required; other fields are optional.
const oauthClientInformationSchema = z
  .object({
    client_id: nonEmptyStringSchema,
    client_id_issued_at: z.number().optional(),
    client_secret: nonEmptyStringSchema.optional(),
    client_secret_expires_at: z.number().optional(),
  })
  .loose();
// SDK OAuthTokens: access_token and token_type are required.
const oauthTokensSchema = z
  .object({
    access_token: nonEmptyStringSchema,
    expires_in: z.number().optional(),
    id_token: nonEmptyStringSchema.optional(),
    refresh_token: nonEmptyStringSchema.optional(),
    scope: nonEmptyStringSchema.optional(),
    token_type: nonEmptyStringSchema,
  })
  .loose();
const oauthStateSchema = z
  .object({
    clientInformation: oauthClientInformationSchema.optional(),
    codeVerifier: nonEmptyStringSchema.optional(),
    tokens: oauthTokensSchema.optional(),
  })
  .strip();
const authSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('none') }).strip(),
  z.object({ token: nonEmptyStringSchema.optional(), type: z.literal('bearer') }).strip(),
  z
    .object({
      headerName: nonEmptyStringSchema,
      headerValue: nonEmptyStringSchema.optional(),
      type: z.literal('header'),
    })
    .strip(),
  z.object({ oauth: z.unknown().optional(), type: z.literal('oauth') }).strip(),
]);
const cachedToolSchema = z
  .object({
    description: z.string().optional(),
    inputSchema: z.record(z.string(), z.unknown()),
    name: nonEmptyStringSchema,
  })
  .strip();
const statusSchema = z.enum(['connected', 'needs_auth', 'unavailable', 'untested']);
const serverBaseShape = {
  allowInSafeMode: z.boolean(),
  auth: authSchema,
  displayName: nonEmptyStringSchema,
  enabled: z.boolean(),
  id: nonEmptyStringSchema,
  lastConnectedAt: nonEmptyStringSchema.optional(),
  lastError: nonEmptyStringSchema.optional(),
  slug: nonEmptyStringSchema,
  status: statusSchema,
  url: nonEmptyStringSchema,
};
const serverRecordSchema = z.object(serverBaseShape).strip();
/*
 * Legacy blobs and OAuth-only updates preserve inline cached tools without validating
 * them, so a sign-in write can never drop tools before the next full-store migration.
 */
const legacyServerSchema = z
  .object({ ...serverBaseShape, cachedTools: z.unknown().optional() })
  .strip();
const storeSchema = z.object({ servers: z.array(z.unknown()) }).strip();
const toolsStoreSchema = z.object({ tools: z.record(z.string(), z.unknown()) }).strip();

const storeUpdateChain = createSerialAsyncChain();
let storeMutationVersion = 0;

/* Monotonic counter for persisted remote MCP store mutations; cache readers compare it before and after loading. */
export const remoteMcpStoreMutationVersion = (): number => storeMutationVersion;
const normalizedStores = new WeakMap<object, RemoteMcpStore>();
const normalizedServers = new WeakMap<object, RemoteMcpServer>();
const normalizedToolLists = new WeakMap<object, readonly RemoteMcpCachedTool[]>();

const isObject = (value: unknown): value is Record<string, unknown> =>
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- storage and caller inputs arrive untyped before normalization
  typeof value === 'object' && value !== null;

const markNormalizedStore = (store: RemoteMcpStore): RemoteMcpStore => {
  normalizedStores.set(store, store);
  return store;
};

const markNormalizedServer = (server: RemoteMcpServer): RemoteMcpServer => {
  normalizedServers.set(server, server);
  return server;
};

const markNormalizedToolList = (
  tools: readonly RemoteMcpCachedTool[]
): readonly RemoteMcpCachedTool[] => {
  normalizedToolLists.set(tools, tools);
  return tools;
};

const toRemoteMcpAuth = (auth: z.infer<typeof authSchema>): RemoteMcpAuth => {
  switch (auth.type) {
    case 'bearer': {
      return auth.token === undefined ? { type: 'bearer' } : { token: auth.token, type: 'bearer' };
    }
    case 'header': {
      return auth.headerValue === undefined
        ? { headerName: auth.headerName, type: 'header' }
        : { headerName: auth.headerName, headerValue: auth.headerValue, type: 'header' };
    }
    case 'oauth': {
      /*
       * Malformed persisted OAuth state degrades to "no oauth state" rather than
       * dropping the whole server, matching the normalize-drops-bad-entries behavior.
       */
      const parsedOauth = oauthStateSchema.safeParse(auth.oauth);
      return parsedOauth.success && auth.oauth !== undefined
        ? { oauth: parsedOauth.data, type: 'oauth' }
        : { type: 'oauth' };
    }
    case 'none': {
      return auth;
    }
  }
};

const toRemoteMcpCachedTool = (tool: z.infer<typeof cachedToolSchema>): RemoteMcpCachedTool => ({
  inputSchema: tool.inputSchema,
  name: tool.name,
  ...(tool.description === undefined ? {} : { description: tool.description }),
});

const normalizeCachedToolsInput = (tools: unknown): readonly RemoteMcpCachedTool[] | undefined => {
  if (isObject(tools)) {
    const normalized = normalizedToolLists.get(tools);
    if (normalized !== undefined) {
      return normalized;
    }
  }
  if (!Array.isArray(tools)) {
    return undefined;
  }
  const entries: readonly unknown[] = tools;
  const normalized: RemoteMcpCachedTool[] = [];
  for (const entry of entries) {
    const parsed = cachedToolSchema.safeParse(entry);
    if (parsed.success) {
      normalized.push(toRemoteMcpCachedTool(parsed.data));
    }
  }
  return markNormalizedToolList(normalized);
};

const emptyCachedTools = (): readonly RemoteMcpCachedTool[] => markNormalizedToolList([]);

const normalizeStoredUrl = (url: string): string | undefined => {
  try {
    return normalizeRemoteMcpUrl(url);
  } catch {
    return undefined;
  }
};

const toRemoteMcpServerRecord = (
  server: z.infer<typeof serverRecordSchema>
): RemoteMcpServerRecord | undefined => {
  const url = normalizeStoredUrl(server.url);

  if (url === undefined) {
    return undefined;
  }

  return {
    allowInSafeMode: server.allowInSafeMode,
    auth: toRemoteMcpAuth(server.auth),
    displayName: server.displayName,
    enabled: server.enabled,
    id: server.id,
    slug: server.slug,
    status: server.status,
    url,
    ...(server.lastConnectedAt === undefined ? {} : { lastConnectedAt: server.lastConnectedAt }),
    ...(server.lastError === undefined ? {} : { lastError: server.lastError }),
  };
};

const normalizeLegacyStore = (value: unknown): RemoteMcpStore => {
  const parsedStore = storeSchema.safeParse(value);

  if (!parsedStore.success) {
    return markNormalizedStore({ servers: [] });
  }

  const urls = new Set<string>();
  const ids = new Set<string>();
  const servers = parsedStore.data.servers.flatMap(rawServer => {
    if (isObject(rawServer)) {
      const normalizedServer = normalizedServers.get(rawServer);
      if (normalizedServer !== undefined) {
        if (urls.has(normalizedServer.url) || ids.has(normalizedServer.id)) {
          return [];
        }
        urls.add(normalizedServer.url);
        ids.add(normalizedServer.id);
        return [normalizedServer];
      }
    }

    const parsedServer = legacyServerSchema.safeParse(rawServer);
    if (!parsedServer.success) {
      return [];
    }

    const record = toRemoteMcpServerRecord(parsedServer.data);
    if (record === undefined || urls.has(record.url) || ids.has(record.id)) {
      return [];
    }

    const cachedTools =
      parsedServer.data.cachedTools === undefined
        ? emptyCachedTools()
        : normalizeCachedToolsInput(parsedServer.data.cachedTools);
    if (cachedTools === undefined) {
      return [];
    }
    urls.add(record.url);
    ids.add(record.id);
    return [markNormalizedServer({ ...record, cachedTools })];
  });

  return markNormalizedStore({ servers });
};

const parseSplitTools = (value: unknown): Readonly<Record<string, unknown>> => {
  const parsed = toolsStoreSchema.safeParse(value);
  return parsed.success ? parsed.data.tools : {};
};

const isMissingStorageValue = (value: unknown): boolean => value === undefined || value === null;

const normalizeSplitStore = (serverValue: unknown, toolsValue: unknown): RemoteMcpStore => {
  if (isMissingStorageValue(toolsValue)) {
    return normalizeLegacyStore(serverValue);
  }

  const parsedStore = storeSchema.safeParse(serverValue);
  if (!parsedStore.success) {
    return markNormalizedStore({ servers: [] });
  }

  const rawTools = parseSplitTools(toolsValue);
  const urls = new Set<string>();
  const ids = new Set<string>();
  const servers = parsedStore.data.servers.flatMap(rawServer => {
    const parsedServer = serverRecordSchema.safeParse(rawServer);
    if (!parsedServer.success) {
      return [];
    }

    const record = toRemoteMcpServerRecord(parsedServer.data);
    if (record === undefined || urls.has(record.url) || ids.has(record.id)) {
      return [];
    }

    const cachedTools = Object.hasOwn(rawTools, record.id)
      ? normalizeCachedToolsInput(rawTools[record.id])
      : emptyCachedTools();
    if (cachedTools === undefined) {
      return [];
    }

    urls.add(record.url);
    ids.add(record.id);
    return [markNormalizedServer({ ...record, cachedTools })];
  });

  return markNormalizedStore({ servers });
};

export const normalizeRemoteMcpStore = (value: unknown): RemoteMcpStore => {
  if (isObject(value)) {
    const normalized = normalizedStores.get(value);
    if (normalized !== undefined) {
      return normalized;
    }
  }
  return normalizeLegacyStore(value);
};

const normalizeOAuthStore = (value: unknown): NormalizedOAuthStore => {
  const parsedStore = storeSchema.safeParse(value);
  if (!parsedStore.success) {
    return { servers: [] };
  }

  const urls = new Set<string>();
  const ids = new Set<string>();
  const servers = parsedStore.data.servers.flatMap(rawServer => {
    const parsedServer = legacyServerSchema.safeParse(rawServer);
    if (!parsedServer.success) {
      return [];
    }

    const record = toRemoteMcpServerRecord(parsedServer.data);
    if (record === undefined || urls.has(record.url) || ids.has(record.id)) {
      return [];
    }

    const { cachedTools } = parsedServer.data;
    const preserveLegacyTools =
      cachedTools !== undefined && !(Array.isArray(cachedTools) && cachedTools.length === 0);
    urls.add(record.url);
    ids.add(record.id);
    return [preserveLegacyTools ? { ...record, cachedTools } : record];
  });

  return { servers };
};

const toStoredServerStore = (store: RemoteMcpStore): StoredRemoteMcpServerStore => ({
  servers: store.servers.map(server => {
    const { cachedTools: _cachedTools, ...record } = server;
    return record;
  }),
});

const toToolsStore = (store: RemoteMcpStore): RemoteMcpToolsStore => ({
  tools: Object.fromEntries(store.servers.map(server => [server.id, server.cachedTools])),
});

const restoreToolsEntry = async (
  storageArea: RemoteMcpStorageArea,
  toolsKey: `local:${string}`,
  previousToolsValue: unknown
): Promise<void> => {
  if (!isMissingStorageValue(previousToolsValue)) {
    await storageArea.setItem(toolsKey, previousToolsValue);
    return;
  }
  if (storageArea.removeItem !== undefined) {
    await storageArea.removeItem(toolsKey);
    return;
  }
  await storageArea.setItem(toolsKey, null);
};

const loadStoredPair = async (
  storageArea: RemoteMcpStorageArea,
  serverKey: `local:${string}`,
  toolsKey: `local:${string}`
): Promise<{
  readonly serverValue: unknown;
  readonly toolsValue: unknown;
  readonly store: RemoteMcpStore;
}> => {
  const [serverValue, toolsValue] = await Promise.all([
    storageArea.getItem(serverKey),
    storageArea.getItem(toolsKey),
  ]);
  return {
    serverValue,
    store: normalizeSplitStore(serverValue, toolsValue),
    toolsValue,
  };
};

export const loadRemoteMcpStore = (storageArea: RemoteMcpStorageArea): Promise<RemoteMcpStore> => {
  // Capture the account's keys before the await.
  // An account switch during the read must not hand the new account the previous account's servers.
  const serverKey = scopedStoreKey(REMOTE_MCP_STORAGE_KEY);
  const toolsKey = scopedStoreKey(REMOTE_MCP_TOOLS_STORAGE_KEY);
  const generation = accountScopeGeneration();
  return storeUpdateChain.enqueue(async () => {
    if (accountScopeGeneration() !== generation) {
      return { servers: [] };
    }
    const { store } = await loadStoredPair(storageArea, serverKey, toolsKey);
    return accountScopeGeneration() === generation ? store : { servers: [] };
  });
};

export const loadRemoteMcpOAuthState = (
  storageArea: RemoteMcpStorageArea,
  serverId: string
): Promise<RemoteMcpOAuthState | undefined> => {
  const key = scopedStoreKey(REMOTE_MCP_STORAGE_KEY);
  const generation = accountScopeGeneration();
  return storeUpdateChain.enqueue(async () => {
    if (accountScopeGeneration() !== generation) {
      return;
    }
    const raw = await storageArea.getItem(key);
    if (accountScopeGeneration() !== generation) {
      return;
    }
    const store = normalizeOAuthStore(raw);
    const current = store.servers.find(server => server.id === serverId);
    return current?.auth.type === 'oauth' ? current.auth.oauth : undefined;
  });
};

export const saveRemoteMcpStore = (
  storageArea: RemoteMcpStorageArea,
  store: RemoteMcpStore
): Promise<void> => {
  const serverKey = scopedStoreKey(REMOTE_MCP_STORAGE_KEY);
  const toolsKey = scopedStoreKey(REMOTE_MCP_TOOLS_STORAGE_KEY);
  const normalized = normalizeRemoteMcpStore(store);
  return storeUpdateChain.enqueue(async () => {
    const previousToolsValue = await storageArea.getItem(toolsKey);
    await storageArea.setItem(toolsKey, toToolsStore(normalized));
    try {
      await storageArea.setItem(serverKey, toStoredServerStore(normalized));
    } catch (error) {
      await restoreToolsEntry(storageArea, toolsKey, previousToolsValue).catch(() => {});
      throw error;
    }
    storeMutationVersion += 1;
  });
};

export interface RemoteMcpStoreUpdate<Result> {
  readonly result: Result;
  readonly store: RemoteMcpStore;
}

/**
 * The outcome of a serialized update. `superseded` means the account changed
 * while the update was queued or in flight: its credential-bearing result
 * belongs to the previous account, so callers must not publish it into the
 * shared atom or act on it (connect, OAuth) in the new account's panel.
 */
export type RemoteMcpStoreUpdateOutcome<Result> =
  | { readonly status: 'applied'; readonly result: Result }
  | { readonly status: 'superseded' };

const cachedToolValueEqual = (left: unknown, right: unknown): boolean => {
  if (Object.is(left, right)) {
    return true;
  }
  if (!isObject(left) || !isObject(right)) {
    return false;
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) {
      return false;
    }
    for (let index = 0; index < left.length; index += 1) {
      if (!cachedToolValueEqual(left[index], right[index])) {
        return false;
      }
    }
    return true;
  }
  const leftKeys = Object.keys(left);
  if (leftKeys.length !== Object.keys(right).length) {
    return false;
  }
  for (const key of leftKeys) {
    if (!Object.hasOwn(right, key) || !cachedToolValueEqual(left[key], right[key])) {
      return false;
    }
  }
  return true;
};

const cachedToolsEqual = (left: RemoteMcpStore, right: RemoteMcpStore): boolean => {
  const leftByServerId = new Map(left.servers.map(server => [server.id, server.cachedTools]));
  for (const server of right.servers) {
    const previous = leftByServerId.get(server.id);
    if (previous === undefined || !cachedToolValueEqual(previous, server.cachedTools)) {
      return false;
    }
    leftByServerId.delete(server.id);
  }
  return leftByServerId.size === 0;
};

/*
 * Serialized load-modify-save: a stale save would drop another caller's write; a
 * no-op update is not rewritten. The callback returns the store to persist next to
 * the value its caller needs, so a caller never reads a snapshot taken outside the
 * chain and never keeps its result in a mutable outer variable.
 *
 * The account key and switch generation are captured synchronously, before
 * the update joins the chain. A switch at any point (before the load, before
 * the write, or while the write is in flight) resolves `superseded` instead
 * of the stale result, so the old account's servers never land under the new
 * account's key or in its UI.
 */
export const updateRemoteMcpStore = <Result>(
  storageArea: RemoteMcpStorageArea,
  update: (store: RemoteMcpStore) => RemoteMcpStoreUpdate<Result>
): Promise<RemoteMcpStoreUpdateOutcome<Result>> => {
  const serverKey = scopedStoreKey(REMOTE_MCP_STORAGE_KEY);
  const toolsKey = scopedStoreKey(REMOTE_MCP_TOOLS_STORAGE_KEY);
  const generation = accountScopeGeneration();
  return storeUpdateChain.enqueue(async () => {
    if (accountScopeGeneration() !== generation) {
      return { status: 'superseded' };
    }
    const { store, toolsValue } = await loadStoredPair(storageArea, serverKey, toolsKey);
    if (accountScopeGeneration() !== generation) {
      return { status: 'superseded' };
    }
    const { result, store: next } = update(store);
    if (next !== store) {
      const normalizedNext = normalizeRemoteMcpStore(next);
      if (accountScopeGeneration() !== generation) {
        return { status: 'superseded' };
      }
      const shouldWriteTools =
        isMissingStorageValue(toolsValue) || !cachedToolsEqual(store, normalizedNext);
      if (shouldWriteTools) {
        await storageArea.setItem(toolsKey, toToolsStore(normalizedNext));
        if (accountScopeGeneration() !== generation) {
          await restoreToolsEntry(storageArea, toolsKey, toolsValue).catch(() => {});
          return { status: 'superseded' };
        }
        try {
          await storageArea.setItem(serverKey, toStoredServerStore(normalizedNext));
        } catch (error) {
          await restoreToolsEntry(storageArea, toolsKey, toolsValue).catch(() => {});
          throw error;
        }
      } else {
        await storageArea.setItem(serverKey, toStoredServerStore(normalizedNext));
      }
      storeMutationVersion += 1;
    }
    if (accountScopeGeneration() !== generation) {
      return { status: 'superseded' };
    }
    return { result, status: 'applied' };
  });
};

export const updateRemoteMcpOAuthState = (
  storageArea: RemoteMcpStorageArea,
  serverId: string,
  patch?: Partial<RemoteMcpOAuthState>
): Promise<RemoteMcpStoreUpdateOutcome<RemoteMcpOAuthState | undefined>> => {
  const key = scopedStoreKey(REMOTE_MCP_STORAGE_KEY);
  const toolsKey = scopedStoreKey(REMOTE_MCP_TOOLS_STORAGE_KEY);
  const generation = accountScopeGeneration();
  return storeUpdateChain.enqueue(async () => {
    if (accountScopeGeneration() !== generation) {
      return { status: 'superseded' };
    }
    const raw = await storageArea.getItem(key);
    if (accountScopeGeneration() !== generation) {
      return { status: 'superseded' };
    }
    const store = normalizeOAuthStore(raw);
    const current = store.servers.find(server => server.id === serverId);
    if (current === undefined) {
      return { result: undefined, status: 'applied' };
    }

    const existing = current.auth.type === 'oauth' ? current.auth.oauth : undefined;
    const oauth = patch === undefined ? undefined : { ...existing, ...patch };
    const auth = toRemoteMcpAuth(authSchema.parse({ oauth, type: 'oauth' }));
    const changedFromOtherAuth = current.auth.type !== 'oauth';
    const updatedServer = changedFromOtherAuth
      ? (() => {
          /*
           * Switching a non-OAuth server to OAuth starts a new connection: drop the
           * old connection outcome and any legacy inline tools, matching an upsert.
           */
          const {
            cachedTools: _cachedTools,
            lastConnectedAt: _lastConnectedAt,
            lastError: _lastError,
            ...record
          } = current;
          return { ...record, auth, status: 'untested' as const };
        })()
      : { ...current, auth };
    const servers = store.servers.map(server => (server === current ? updatedServer : server));
    let restoreTools: (() => Promise<void>) | null = null;
    if (changedFromOtherAuth) {
      const rawTools = await storageArea.getItem(toolsKey);
      if (accountScopeGeneration() !== generation) {
        return { status: 'superseded' };
      }
      if (!isMissingStorageValue(rawTools)) {
        const existingTools = parseSplitTools(rawTools);
        if (Object.hasOwn(existingTools, serverId)) {
          const nextTools = { ...existingTools };
          delete nextTools[serverId];
          const previousToolsValue = rawTools;
          restoreTools = () => restoreToolsEntry(storageArea, toolsKey, previousToolsValue);
          await storageArea.setItem(toolsKey, { tools: nextTools });
          if (accountScopeGeneration() !== generation) {
            await restoreTools().catch(() => {});
            return { status: 'superseded' };
          }
        }
      }
    }
    if (accountScopeGeneration() !== generation) {
      if (restoreTools !== null) {
        await restoreTools().catch(() => {});
      }
      return { status: 'superseded' };
    }
    try {
      await storageArea.setItem(key, { servers });
    } catch (error) {
      if (restoreTools !== null) {
        await restoreTools().catch(() => {});
      }
      throw error;
    }
    storeMutationVersion += 1;
    if (accountScopeGeneration() !== generation) {
      return { status: 'superseded' };
    }
    const persistedOAuth =
      updatedServer.auth.type === 'oauth' ? updatedServer.auth.oauth : undefined;
    return { result: persistedOAuth, status: 'applied' };
  });
};

const createId = (): string => crypto.randomUUID();

const createSlug = (displayName: string): string => {
  const slug = displayName
    .trim()
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, '-')
    .replaceAll(/^-+|-+$/g, '');

  return slug.length > 0 ? slug : 'remote-mcp';
};

// Uniquify the slug: servers sharing one map their tools to the same name and silently drop each other.
const createUniqueSlug = (displayName: string, servers: readonly RemoteMcpServer[]): string => {
  const base = createSlug(displayName);
  const taken = new Set(servers.map(server => server.slug));
  if (!taken.has(base)) {
    return base;
  }

  let suffix = 2;
  while (taken.has(`${base}-${suffix}`)) {
    suffix += 1;
  }
  return `${base}-${suffix}`;
};

const authChanged = (existing: RemoteMcpAuth, draft: RemoteMcpAuth): boolean => {
  switch (draft.type) {
    case 'bearer': {
      if (existing.type !== 'bearer') {
        return true;
      }

      return existing.token !== draft.token;
    }
    case 'header': {
      if (existing.type !== 'header') {
        return true;
      }

      return existing.headerName !== draft.headerName || existing.headerValue !== draft.headerValue;
    }
    case 'oauth': {
      return existing.type !== 'oauth';
    }
    case 'none': {
      return existing.type !== 'none';
    }
  }
};

export const upsertRemoteMcpServer = (
  store: RemoteMcpStore,
  draft: RemoteMcpServerDraft
): RemoteMcpStore => {
  const normalizedStore = normalizedStores.has(store) ? store : normalizeRemoteMcpStore(store);
  const { servers } = normalizedStore;
  const url = normalizeRemoteMcpUrl(draft.url);
  const existingIndex =
    draft.id === undefined ? -1 : servers.findIndex(server => server.id === draft.id);
  const existing = existingIndex === -1 ? undefined : servers[existingIndex];

  if (servers.some(server => server.url === url && server.id !== existing?.id)) {
    throw new Error('Remote MCP URL is already saved.');
  }

  const auth = toRemoteMcpAuth(authSchema.parse(draft.auth));
  const connectionChanged =
    existing !== undefined && (existing.url !== url || authChanged(existing.auth, auth));
  const draftCachedTools = draft.cachedTools ?? existing?.cachedTools ?? [];
  const cachedTools = connectionChanged
    ? emptyCachedTools()
    : (normalizeCachedToolsInput(draftCachedTools) ?? emptyCachedTools());
  const parsedServer = serverRecordSchema.parse({
    allowInSafeMode: draft.allowInSafeMode,
    auth,
    displayName: draft.displayName,
    enabled: draft.enabled,
    id: existing?.id ?? draft.id ?? createId(),
    lastConnectedAt: connectionChanged
      ? undefined
      : (draft.lastConnectedAt ?? existing?.lastConnectedAt),
    lastError: connectionChanged ? undefined : (draft.lastError ?? existing?.lastError),
    slug: existing?.slug ?? draft.slug ?? createUniqueSlug(draft.displayName, servers),
    status: connectionChanged ? 'untested' : (draft.status ?? existing?.status ?? 'untested'),
    url,
  });
  const record = toRemoteMcpServerRecord(parsedServer);
  if (record === undefined) {
    throw new Error('Remote MCP URL is invalid.');
  }
  const server = markNormalizedServer({ ...record, cachedTools });

  return markNormalizedStore({
    servers:
      existingIndex === -1
        ? [...servers, server]
        : servers.map((current, index) => (index === existingIndex ? server : current)),
  });
};
