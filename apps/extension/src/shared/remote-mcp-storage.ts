/* eslint-disable max-lines */
import { z } from 'zod';
import { ACCOUNT_STORE_KEYS, accountScopeGeneration, scopedStoreKey } from './account-scope';
import type {
  RemoteMcpAuth,
  RemoteMcpCachedTool,
  RemoteMcpOAuthState,
  RemoteMcpServer,
  RemoteMcpStatus,
  RemoteMcpStore,
} from './remote-mcp';
import { normalizeRemoteMcpUrl } from './remote-mcp-url';
import { createSerialAsyncChain } from './serial-async-chain';

export const REMOTE_MCP_STORAGE_KEY = ACCOUNT_STORE_KEYS.remoteMcpServers;
export const REMOTE_MCP_TOOLS_STORAGE_KEY = ACCOUNT_STORE_KEYS.remoteMcpTools;
export const REMOTE_MCP_REVISION_STORAGE_KEY = ACCOUNT_STORE_KEYS.remoteMcpRevision;

/*
 * Cached tool schemas are untrusted server output persisted to chrome.storage.local.
 * Keep the count above the 128-tool turn warning in buildRemoteMcpToolDefinitions so a
 * runaway server still surfaces its warning, while bounding schema size and storage use.
 */
export const MAX_CACHED_TOOLS_PER_SERVER = 256;
export const MAX_CACHED_TOOL_DESCRIPTION_CHARS = 2048;
export const MAX_CACHED_TOOL_SCHEMA_BYTES = 16 * 1024;
export const MAX_CACHED_TOOLS_BYTES_PER_SERVER = 256 * 1024;
export const MAX_CACHED_TOOLS_TOTAL_BYTES = 1024 * 1024;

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
const storeRevisionSchema = z.string().min(1);
/* Sentinel written before any payload key so other documents can detect a write in progress. */
const STORE_WRITE_IN_PROGRESS = 'in-progress';
const STORE_WRITE_SENTINEL_PREFIX = `${STORE_WRITE_IN_PROGRESS}:`;
const STORE_WRITE_STALE_MS = 2000;
const STORE_WRITE_RETRY_ATTEMPTS = 5;
const STORE_WRITE_RETRY_BASE_MS = 25;
const STORE_WRITE_LOCK_PREFIX = 'kilo-remote-mcp-store:';

const storeUpdateChain = createSerialAsyncChain();
let storeMutationVersion = 0;

/* Monotonic counter for persisted remote MCP store mutations; cache readers compare it before and after loading. */
export const remoteMcpStoreMutationVersion = (): number => storeMutationVersion;
const normalizedStores = new WeakMap<object, RemoteMcpStore>();
const normalizedServers = new WeakMap<object, RemoteMcpServer>();
const normalizedToolLists = new WeakMap<object, readonly RemoteMcpCachedTool[]>();
const normalizedToolListBytes = new WeakMap<object, number>();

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

const utf8ByteLength = (value: string): number => {
  let bytes = 0;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.codePointAt(index) ?? 0;
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x8_00) {
      bytes += 2;
    } else if (code < 0x1_00_00) {
      bytes += 3;
    } else {
      bytes += 4;
      index += 1;
    }
  }
  return bytes;
};

const jsonByteLength = (value: unknown): number => {
  const json = JSON.stringify(value);
  return json === undefined ? 0 : utf8ByteLength(json);
};

const cachedToolSchemaBytes = (tool: RemoteMcpCachedTool): number =>
  jsonByteLength(tool.inputSchema);

const cachedToolByteSize = (tool: RemoteMcpCachedTool): number =>
  cachedToolSchemaBytes(tool) + utf8ByteLength(tool.description ?? '') + utf8ByteLength(tool.name);

const cachedToolsByteSize = (tools: readonly RemoteMcpCachedTool[]): number => {
  let total = 0;
  for (const tool of tools) {
    total += cachedToolByteSize(tool);
  }
  return total;
};

const boundCachedTool = (
  tool: RemoteMcpCachedTool
): { readonly bytes: number; readonly tool: RemoteMcpCachedTool } | undefined => {
  const description =
    tool.description !== undefined && tool.description.length > MAX_CACHED_TOOL_DESCRIPTION_CHARS
      ? tool.description.slice(0, MAX_CACHED_TOOL_DESCRIPTION_CHARS)
      : tool.description;
  const bounded = description === tool.description ? tool : { ...tool, description };
  if (cachedToolSchemaBytes(bounded) > MAX_CACHED_TOOL_SCHEMA_BYTES) {
    return undefined;
  }
  const bytes = cachedToolByteSize(bounded);
  if (bytes > MAX_CACHED_TOOLS_BYTES_PER_SERVER) {
    return undefined;
  }
  return { bytes, tool: bounded };
};

export const boundCachedTools = (
  tools: readonly RemoteMcpCachedTool[],
  maxBytes: number = MAX_CACHED_TOOLS_BYTES_PER_SERVER
): readonly RemoteMcpCachedTool[] => {
  if (tools.length === 0) {
    return tools;
  }
  const knownBytes = normalizedToolListBytes.get(tools);
  if (knownBytes !== undefined && knownBytes <= maxBytes) {
    return tools;
  }
  const limit = Math.min(tools.length, MAX_CACHED_TOOLS_PER_SERVER);
  const bounded: RemoteMcpCachedTool[] = [];
  let bytes = 0;
  let changed = tools.length > limit;
  for (let index = 0; index < limit; index += 1) {
    const entry = tools[index];
    if (entry === undefined) {
      changed = true;
    } else {
      const result = boundCachedTool(entry);
      if (result === undefined) {
        changed = true;
      } else if (bytes + result.bytes > maxBytes) {
        changed = true;
        break;
      } else {
        bytes += result.bytes;
        if (result.tool !== entry) {
          changed = true;
        }
        bounded.push(result.tool);
      }
    }
  }
  return changed ? bounded : tools;
};

const markNormalizedToolList = (
  tools: readonly RemoteMcpCachedTool[],
  bytes: number = cachedToolsByteSize(tools)
): readonly RemoteMcpCachedTool[] => {
  normalizedToolLists.set(tools, tools);
  normalizedToolListBytes.set(tools, bytes);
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

interface NormalizedCachedTools {
  readonly bytes: number;
  readonly tools: readonly RemoteMcpCachedTool[];
}

const normalizeCachedToolsInput = (
  tools: unknown,
  maxBytes: number = MAX_CACHED_TOOLS_BYTES_PER_SERVER
): NormalizedCachedTools | undefined => {
  if (isObject(tools)) {
    const cached = normalizedToolLists.get(tools);
    if (cached !== undefined) {
      const cachedBytes = normalizedToolListBytes.get(cached) ?? cachedToolsByteSize(cached);
      if (cachedBytes <= maxBytes) {
        return { bytes: cachedBytes, tools: cached };
      }
      const trimmed = boundCachedTools(cached, maxBytes);
      const trimmedBytes = cachedToolsByteSize(trimmed);
      return { bytes: trimmedBytes, tools: markNormalizedToolList(trimmed, trimmedBytes) };
    }
  }
  if (!Array.isArray(tools)) {
    return undefined;
  }
  if (maxBytes <= 0) {
    return { bytes: 0, tools: markNormalizedToolList([], 0) };
  }
  const entries: readonly unknown[] = tools;
  const normalized: RemoteMcpCachedTool[] = [];
  let bytes = 0;
  const limit = Math.min(entries.length, MAX_CACHED_TOOLS_PER_SERVER);
  for (let index = 0; index < limit; index += 1) {
    const parsed = cachedToolSchema.safeParse(entries[index]);
    if (parsed.success) {
      const bounded = boundCachedTool(toRemoteMcpCachedTool(parsed.data));
      if (bounded !== undefined) {
        if (bytes + bounded.bytes > maxBytes) {
          break;
        }
        bytes += bounded.bytes;
        normalized.push(bounded.tool);
      }
    }
  }
  return { bytes, tools: markNormalizedToolList(normalized, bytes) };
};

const emptyCachedTools = (): readonly RemoteMcpCachedTool[] => markNormalizedToolList([], 0);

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
  let remainingBytes = MAX_CACHED_TOOLS_TOTAL_BYTES;
  const servers = parsedStore.data.servers.flatMap(rawServer => {
    const budget = Math.max(0, Math.min(MAX_CACHED_TOOLS_BYTES_PER_SERVER, remainingBytes));
    if (isObject(rawServer)) {
      const normalizedServer = normalizedServers.get(rawServer);
      if (normalizedServer !== undefined) {
        if (urls.has(normalizedServer.url) || ids.has(normalizedServer.id)) {
          return [];
        }
        const cachedTools = boundCachedTools(normalizedServer.cachedTools, budget);
        remainingBytes = Math.max(0, remainingBytes - cachedToolsByteSize(cachedTools));
        const server =
          cachedTools === normalizedServer.cachedTools
            ? normalizedServer
            : markNormalizedServer({ ...normalizedServer, cachedTools });
        urls.add(server.url);
        ids.add(server.id);
        return [server];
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
        ? { bytes: 0, tools: emptyCachedTools() }
        : normalizeCachedToolsInput(parsedServer.data.cachedTools, budget);
    if (cachedTools === undefined) {
      return [];
    }
    remainingBytes = Math.max(0, remainingBytes - cachedTools.bytes);
    urls.add(record.url);
    ids.add(record.id);
    return [markNormalizedServer({ ...record, cachedTools: cachedTools.tools })];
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
  let remainingBytes = MAX_CACHED_TOOLS_TOTAL_BYTES;
  const servers = parsedStore.data.servers.flatMap(rawServer => {
    const parsedServer = serverRecordSchema.safeParse(rawServer);
    if (!parsedServer.success) {
      return [];
    }

    const record = toRemoteMcpServerRecord(parsedServer.data);
    if (record === undefined || urls.has(record.url) || ids.has(record.id)) {
      return [];
    }

    const budget = Math.max(0, Math.min(MAX_CACHED_TOOLS_BYTES_PER_SERVER, remainingBytes));
    const cachedTools = Object.hasOwn(rawTools, record.id)
      ? normalizeCachedToolsInput(rawTools[record.id], budget)
      : { bytes: 0, tools: emptyCachedTools() };
    if (cachedTools === undefined) {
      return [];
    }
    remainingBytes = Math.max(0, remainingBytes - cachedTools.bytes);

    urls.add(record.url);
    ids.add(record.id);
    return [markNormalizedServer({ ...record, cachedTools: cachedTools.tools })];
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

export interface RemoteMcpServerIdentity {
  readonly auth: RemoteMcpAuth;
  readonly id: string;
  readonly url: string;
}

/*
 * Metadata-only filter for the raw server store. It inspects URL and auth without parsing
 * cached tool schemas and returns unmodified raw records, so legacy inline cachedTools are
 * preserved verbatim whenever a record is kept.
 */
export const withoutRemoteMcpServerIf = (
  value: unknown,
  serverId: string,
  shouldRemove: (identity: Omit<RemoteMcpServerIdentity, 'id'>) => boolean
) => {
  if (!isObject(value)) {
    return value;
  }
  const parsedStore = storeSchema.safeParse(value);
  if (!parsedStore.success) {
    return value;
  }
  const matchesRemovedServer = (rawServer: unknown): boolean => {
    if (!isObject(rawServer) || rawServer['id'] !== serverId) {
      return false;
    }
    const parsedServer = legacyServerSchema.safeParse(rawServer);
    if (!parsedServer.success) {
      return false;
    }
    const record = toRemoteMcpServerRecord(parsedServer.data);
    return record !== undefined && shouldRemove({ auth: record.auth, url: record.url });
  };
  const servers = parsedStore.data.servers.filter(rawServer => !matchesRemovedServer(rawServer));
  return servers.length === parsedStore.data.servers.length ? value : { ...value, servers };
};

const toStoredServerStore = (store: RemoteMcpStore): StoredRemoteMcpServerStore => ({
  servers: store.servers.map(server => {
    const { cachedTools: _cachedTools, ...record } = server;
    return record;
  }),
});

const toToolsStore = (store: RemoteMcpStore): RemoteMcpToolsStore => {
  let remainingBytes = MAX_CACHED_TOOLS_TOTAL_BYTES;
  const tools: Record<string, readonly RemoteMcpCachedTool[]> = {};
  for (const server of store.servers) {
    const budget = Math.max(0, Math.min(MAX_CACHED_TOOLS_BYTES_PER_SERVER, remainingBytes));
    const bounded = boundCachedTools(server.cachedTools, budget);
    remainingBytes = Math.max(0, remainingBytes - cachedToolsByteSize(bounded));
    tools[server.id] = bounded;
  }
  return { tools };
};

const restoreStoredValue = async (
  storageArea: RemoteMcpStorageArea,
  key: `local:${string}`,
  previousValue: unknown
): Promise<void> => {
  if (!isMissingStorageValue(previousValue)) {
    await storageArea.setItem(key, previousValue);
    return;
  }
  if (storageArea.removeItem !== undefined) {
    await storageArea.removeItem(key);
    return;
  }
  await storageArea.setItem(key, null);
};

const restoreToolsEntry = (
  storageArea: RemoteMcpStorageArea,
  toolsKey: `local:${string}`,
  previousToolsValue: unknown
): Promise<void> => restoreStoredValue(storageArea, toolsKey, previousToolsValue);

const createStoreRevision = (): string => crypto.randomUUID();
const readStoreRevision = (value: unknown): string | undefined => {
  const parsed = storeRevisionSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
};
type StoreRevisionState =
  | { readonly kind: 'stable'; readonly revision: string | undefined }
  | {
      readonly kind: 'sentinel';
      readonly stale: boolean;
      readonly value: string;
    };
const readStoreRevisionState = (value: unknown, now = Date.now()): StoreRevisionState => {
  const revision = readStoreRevision(value);
  if (revision === undefined) {
    return { kind: 'stable', revision: undefined };
  }
  if (revision === STORE_WRITE_IN_PROGRESS) {
    /* Sentinel written by an older build has no timestamp and can be recovered immediately. */
    return { kind: 'sentinel', stale: true, value: revision };
  }
  if (!revision.startsWith(STORE_WRITE_SENTINEL_PREFIX)) {
    return { kind: 'stable', revision };
  }
  const remainder = revision.slice(STORE_WRITE_SENTINEL_PREFIX.length);
  const separator = remainder.lastIndexOf(':');
  const token = separator === -1 ? '' : remainder.slice(0, separator);
  const startedAt = separator === -1 ? Number.NaN : Number(remainder.slice(separator + 1));
  const age = now - startedAt;
  return {
    kind: 'sentinel',
    stale:
      token.length === 0 ||
      !Number.isFinite(startedAt) ||
      age >= STORE_WRITE_STALE_MS ||
      age <= -STORE_WRITE_STALE_MS,
    value: revision,
  };
};
const createStoreWriteSentinel = (): string =>
  `${STORE_WRITE_SENTINEL_PREFIX}${createStoreRevision()}:${Date.now()}`;
const createStoreContentionError = (message = 'Remote MCP store changed while loading.'): Error => {
  const error = new Error(message);
  error.name = 'RemoteMcpStoreContentionError';
  return error;
};
const retryDelayMs = (attempt: number): number => STORE_WRITE_RETRY_BASE_MS * 2 ** attempt;
const delayMs = (ms: number): Promise<void> => {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
};
const withStoreWriteLock = <Value>(
  revisionKey: `local:${string}`,
  work: () => Promise<Value>
): Promise<Value> => {
  const locks = globalThis.navigator?.locks;
  if (locks === undefined) {
    return work();
  }
  return locks.request(`${STORE_WRITE_LOCK_PREFIX}${revisionKey}`, work);
};
const ownsStoreWrite = (value: unknown, sentinel: string): boolean =>
  readStoreRevision(value) === sentinel;
const assertStoreWriteOwnership = async (
  storageArea: RemoteMcpStorageArea,
  revisionKey: `local:${string}`,
  sentinel: string
): Promise<void> => {
  if (!ownsStoreWrite(await storageArea.getItem(revisionKey), sentinel)) {
    throw createStoreContentionError(
      'Remote MCP store was modified by another writer; retry the update.'
    );
  }
};
/* Write and verify our ownership so another writer cannot silently replace our sentinel. */
const beginStoreWrite = async (
  storageArea: RemoteMcpStorageArea,
  revisionKey: `local:${string}`
): Promise<string> => {
  const sentinel = createStoreWriteSentinel();
  await storageArea.setItem(revisionKey, sentinel);
  await assertStoreWriteOwnership(storageArea, revisionKey, sentinel);
  return sentinel;
};
const finalizeStoreWrite = async (
  storageArea: RemoteMcpStorageArea,
  revisionKey: `local:${string}`,
  sentinel: string
): Promise<string> => {
  await assertStoreWriteOwnership(storageArea, revisionKey, sentinel);
  const revision = createStoreRevision();
  await storageArea.setItem(revisionKey, revision);
  return revision;
};
/*
 * Restore every touched payload key before publishing a fresh revision. If any restore
 * fails, leave the sentinel in place so readers keep rejecting torn data and writers
 * recover it after the stale timeout instead of trusting it. Only the writer that still
 * owns the sentinel may clear it; a stale writer never overwrites another writer's sentinel.
 */
interface StoreWriteRollback {
  readonly storageArea: RemoteMcpStorageArea;
  readonly revisionKey: `local:${string}`;
  readonly sentinel: string;
  readonly restores: readonly (() => Promise<void>)[];
}
const rollbackStoreWrite = async ({
  storageArea,
  revisionKey,
  sentinel,
  restores,
}: StoreWriteRollback): Promise<void> => {
  const results = await Promise.allSettled(restores.map(restore => restore()));
  if (results.some(result => result.status === 'rejected')) {
    return;
  }
  try {
    if (!ownsStoreWrite(await storageArea.getItem(revisionKey), sentinel)) {
      return;
    }
    await storageArea.setItem(revisionKey, createStoreRevision());
  } catch {
    // Leave the sentinel in place so readers keep rejecting torn data.
  }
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

export interface RemoteMcpStoreSnapshot {
  readonly revision: string | undefined;
  readonly store: RemoteMcpStore;
}

interface StoreWriteContext {
  readonly storageArea: RemoteMcpStorageArea;
  readonly serverKey: `local:${string}`;
  readonly toolsKey: `local:${string}`;
  readonly revisionKey: `local:${string}`;
  readonly generation: number;
}

/*
 * Rewrites a coherent split payload after recovering a stale sentinel. Callers must hold
 * the cross-document write lock for `revisionKey`.
 */
const recoverStaleStoreWriteLocked = async (
  target: StoreWriteContext,
  staleValue: string
): Promise<RemoteMcpStoreSnapshot | null> => {
  const { generation, revisionKey, serverKey, storageArea, toolsKey } = target;
  if (accountScopeGeneration() !== generation) {
    return null;
  }
  if (!ownsStoreWrite(await storageArea.getItem(revisionKey), staleValue)) {
    return null;
  }
  if (accountScopeGeneration() !== generation) {
    return null;
  }
  const { serverValue, store, toolsValue } = await loadStoredPair(storageArea, serverKey, toolsKey);
  if (accountScopeGeneration() !== generation) {
    return null;
  }
  const sentinel = await beginStoreWrite(storageArea, revisionKey);
  if (accountScopeGeneration() !== generation) {
    await rollbackStoreWrite({ restores: [], revisionKey, sentinel, storageArea });
    return null;
  }
  let wroteTools = false;
  let wroteServer = false;
  try {
    await assertStoreWriteOwnership(storageArea, revisionKey, sentinel);
    await storageArea.setItem(toolsKey, toToolsStore(store));
    wroteTools = true;
    if (accountScopeGeneration() !== generation) {
      await rollbackStoreWrite({
        restores: [() => restoreToolsEntry(storageArea, toolsKey, toolsValue)],
        revisionKey,
        sentinel,
        storageArea,
      });
      return null;
    }
    await assertStoreWriteOwnership(storageArea, revisionKey, sentinel);
    await storageArea.setItem(serverKey, toStoredServerStore(store));
    wroteServer = true;
    const revision = await finalizeStoreWrite(storageArea, revisionKey, sentinel);
    storeMutationVersion += 1;
    return { revision, store };
  } catch (error) {
    const restores: (() => Promise<void>)[] = [];
    if (wroteTools) {
      restores.push(() => restoreToolsEntry(storageArea, toolsKey, toolsValue));
    }
    if (wroteServer) {
      restores.push(() => restoreStoredValue(storageArea, serverKey, serverValue));
    }
    await rollbackStoreWrite({ restores, revisionKey, sentinel, storageArea });
    throw error;
  }
};

const recoverStaleStoreWrite = (
  target: StoreWriteContext
): Promise<RemoteMcpStoreSnapshot | null> =>
  withStoreWriteLock(target.revisionKey, async () => {
    const { generation, revisionKey, storageArea } = target;
    if (accountScopeGeneration() !== generation) {
      return null;
    }
    const state = readStoreRevisionState(await storageArea.getItem(revisionKey));
    if (accountScopeGeneration() !== generation) {
      return null;
    }
    if (state.kind !== 'sentinel' || !state.stale) {
      return null;
    }
    return recoverStaleStoreWriteLocked(target, state.value);
  });

/*
 * Writers wait for another live writer's sentinel and recover a stale one before loading.
 * Callers must hold the cross-document write lock for `revisionKey`.
 */
const ensureStoreWritableLocked = async (target: StoreWriteContext): Promise<void> => {
  const { generation, revisionKey, storageArea } = target;
  for (let attempt = 0; attempt < STORE_WRITE_RETRY_ATTEMPTS; attempt += 1) {
    // eslint-disable-next-line no-await-in-loop -- retries wait for a live writer's sentinel or recover a stale one
    const state = readStoreRevisionState(await storageArea.getItem(revisionKey));
    if (accountScopeGeneration() !== generation) {
      return;
    }
    if (state.kind === 'stable') {
      return;
    }
    if (state.stale) {
      // eslint-disable-next-line no-await-in-loop -- recovery completes before the update loads
      const recovered = await recoverStaleStoreWriteLocked(target, state.value);
      if (recovered !== null) {
        return;
      }
      if (accountScopeGeneration() !== generation) {
        return;
      }
    }
    if (attempt < STORE_WRITE_RETRY_ATTEMPTS - 1) {
      // eslint-disable-next-line no-await-in-loop -- back off before re-reading a live sentinel
      await delayMs(retryDelayMs(attempt));
    }
  }
  throw createStoreContentionError('Remote MCP store is busy; retry the update.');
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

/*
 * Reads the revision stamp written alongside every persisted store change, so a
 * panel can skip re-reading and re-normalizing unchanged server schemas while
 * still detecting writes from another side panel or a background tool call.
 */
export const loadRemoteMcpStoreRevision = (
  storageArea: RemoteMcpStorageArea
): Promise<string | undefined> => {
  const revisionKey = scopedStoreKey(REMOTE_MCP_REVISION_STORAGE_KEY);
  const generation = accountScopeGeneration();
  return storeUpdateChain.enqueue(async (): Promise<string | undefined> => {
    if (accountScopeGeneration() !== generation) {
      return;
    }
    const state = readStoreRevisionState(await storageArea.getItem(revisionKey));
    return accountScopeGeneration() === generation && state.kind === 'stable'
      ? state.revision
      : undefined;
  });
};

const readSnapshotAttempt = async (
  target: StoreWriteContext
): Promise<RemoteMcpStoreSnapshot | 'retry' | 'aborted'> => {
  const { generation, revisionKey, storageArea } = target;
  // Writers stamp an in-progress sentinel before touching payload keys and a final revision after it.
  // Equal non-sentinel revision reads around the payload then prove one complete snapshot.
  const before = readStoreRevisionState(await storageArea.getItem(revisionKey));
  if (accountScopeGeneration() !== generation) {
    return 'aborted';
  }
  if (before.kind === 'sentinel') {
    if (!before.stale) {
      return 'retry';
    }
    const recovered = await recoverStaleStoreWrite(target);
    if (recovered !== null) {
      return recovered;
    }
    return accountScopeGeneration() === generation ? 'retry' : 'aborted';
  }
  const { store } = await loadStoredPair(target.storageArea, target.serverKey, target.toolsKey);
  if (accountScopeGeneration() !== generation) {
    return 'aborted';
  }
  const after = readStoreRevisionState(await storageArea.getItem(revisionKey));
  if (accountScopeGeneration() !== generation) {
    return 'aborted';
  }
  if (after.kind === 'stable') {
    return before.revision === after.revision ? { revision: after.revision, store } : 'retry';
  }
  if (!after.stale) {
    return 'retry';
  }
  const recovered = await recoverStaleStoreWrite(target);
  if (recovered !== null) {
    return recovered;
  }
  return accountScopeGeneration() === generation ? 'retry' : 'aborted';
};

export const loadRemoteMcpStoreSnapshot = (
  storageArea: RemoteMcpStorageArea
): Promise<RemoteMcpStoreSnapshot> => {
  const target: StoreWriteContext = {
    generation: accountScopeGeneration(),
    revisionKey: scopedStoreKey(REMOTE_MCP_REVISION_STORAGE_KEY),
    serverKey: scopedStoreKey(REMOTE_MCP_STORAGE_KEY),
    storageArea,
    toolsKey: scopedStoreKey(REMOTE_MCP_TOOLS_STORAGE_KEY),
  };
  const { generation } = target;
  const emptySnapshot = (): RemoteMcpStoreSnapshot => ({
    revision: undefined,
    store: { servers: [] },
  });
  return storeUpdateChain.enqueue(async () => {
    if (accountScopeGeneration() !== generation) {
      return emptySnapshot();
    }
    for (let attempt = 0; attempt < STORE_WRITE_RETRY_ATTEMPTS; attempt += 1) {
      // eslint-disable-next-line no-await-in-loop -- a concurrent writer retries the snapshot
      const outcome = await readSnapshotAttempt(target);
      if (outcome === 'aborted') {
        return emptySnapshot();
      }
      if (outcome !== 'retry') {
        return outcome;
      }
      if (attempt < STORE_WRITE_RETRY_ATTEMPTS - 1) {
        // eslint-disable-next-line no-await-in-loop -- back off before retrying a live write
        await delayMs(retryDelayMs(attempt));
      }
    }
    // Never hand callers a torn payload/revision pair after contention: they install the result directly.
    throw createStoreContentionError();
  });
};

const SNAPSHOT_RETRY_ATTEMPTS = 4;
const SNAPSHOT_RETRY_BASE_MS = 100;

const waitForSnapshotRetry = (attempt: number, signal: AbortSignal): Promise<boolean> => {
  if (signal.aborted) {
    return Promise.resolve(false);
  }
  const { promise, resolve } = Promise.withResolvers<boolean>();
  const delay = SNAPSHOT_RETRY_BASE_MS * 2 ** attempt;
  const timer = setTimeout(() => {
    signal.removeEventListener('abort', onAbort);
    resolve(true);
  }, delay);
  function onAbort(): void {
    clearTimeout(timer);
    resolve(false);
  }
  signal.addEventListener('abort', onAbort, { once: true });
  return promise;
};

/*
 * Retry a contended remote MCP snapshot with backoff while the caller is still
 * mounted. Non-contention storage errors propagate to the caller; cancellation
 * resolves null and releases the pending retry timer.
 */
export const loadRemoteMcpSnapshotWithRetry = async (
  storageArea: RemoteMcpStorageArea,
  signal: AbortSignal
): Promise<RemoteMcpStoreSnapshot | null> => {
  for (let attempt = 0; attempt < SNAPSHOT_RETRY_ATTEMPTS; attempt += 1) {
    if (signal.aborted) {
      return null;
    }
    try {
      // eslint-disable-next-line no-await-in-loop -- contention retries wait before re-reading the persisted snapshot
      return await loadRemoteMcpStoreSnapshot(storageArea);
    } catch (error) {
      if (signal.aborted) {
        return null;
      }
      if (
        !(error instanceof Error && error.name === 'RemoteMcpStoreContentionError') ||
        attempt === SNAPSHOT_RETRY_ATTEMPTS - 1
      ) {
        throw error;
      }
      // eslint-disable-next-line no-await-in-loop -- back off before retrying a contended snapshot
      const retry = await waitForSnapshotRetry(attempt, signal);
      if (!retry) {
        return null;
      }
    }
  }
  return null;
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
  const revisionKey = scopedStoreKey(REMOTE_MCP_REVISION_STORAGE_KEY);
  const generation = accountScopeGeneration();
  return storeUpdateChain.enqueue((): Promise<RemoteMcpStoreUpdateOutcome<Result>> => {
    if (accountScopeGeneration() !== generation) {
      return Promise.resolve({ status: 'superseded' });
    }
    return withStoreWriteLock(revisionKey, async () => {
      if (accountScopeGeneration() !== generation) {
        return { status: 'superseded' };
      }
      await ensureStoreWritableLocked({
        generation,
        revisionKey,
        serverKey,
        storageArea,
        toolsKey,
      });
      if (accountScopeGeneration() !== generation) {
        return { status: 'superseded' };
      }
      const { serverValue, store, toolsValue } = await loadStoredPair(
        storageArea,
        serverKey,
        toolsKey
      );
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
        const sentinel = await beginStoreWrite(storageArea, revisionKey);
        if (accountScopeGeneration() !== generation) {
          await rollbackStoreWrite({ restores: [], revisionKey, sentinel, storageArea });
          return { status: 'superseded' };
        }
        let wroteTools = false;
        let wroteServer = false;
        try {
          if (shouldWriteTools) {
            await assertStoreWriteOwnership(storageArea, revisionKey, sentinel);
            await storageArea.setItem(toolsKey, toToolsStore(normalizedNext));
            wroteTools = true;
            if (accountScopeGeneration() !== generation) {
              await rollbackStoreWrite({
                restores: [() => restoreToolsEntry(storageArea, toolsKey, toolsValue)],
                revisionKey,
                sentinel,
                storageArea,
              });
              return { status: 'superseded' };
            }
          }
          await assertStoreWriteOwnership(storageArea, revisionKey, sentinel);
          await storageArea.setItem(serverKey, toStoredServerStore(normalizedNext));
          wroteServer = true;
          await finalizeStoreWrite(storageArea, revisionKey, sentinel);
        } catch (error) {
          const restores: (() => Promise<void>)[] = [];
          if (wroteTools) {
            restores.push(() => restoreToolsEntry(storageArea, toolsKey, toolsValue));
          }
          if (wroteServer) {
            restores.push(() => restoreStoredValue(storageArea, serverKey, serverValue));
          }
          await rollbackStoreWrite({ restores, revisionKey, sentinel, storageArea });
          throw error;
        }
        storeMutationVersion += 1;
      }
      if (accountScopeGeneration() !== generation) {
        return { status: 'superseded' };
      }
      return { result, status: 'applied' };
    });
  });
};

export const updateRemoteMcpOAuthState = (
  storageArea: RemoteMcpStorageArea,
  serverId: string,
  patch?: Partial<RemoteMcpOAuthState>
): Promise<RemoteMcpStoreUpdateOutcome<RemoteMcpOAuthState | undefined>> => {
  const key = scopedStoreKey(REMOTE_MCP_STORAGE_KEY);
  const toolsKey = scopedStoreKey(REMOTE_MCP_TOOLS_STORAGE_KEY);
  const revisionKey = scopedStoreKey(REMOTE_MCP_REVISION_STORAGE_KEY);
  const generation = accountScopeGeneration();
  return storeUpdateChain.enqueue(
    (): Promise<RemoteMcpStoreUpdateOutcome<RemoteMcpOAuthState | undefined>> => {
      if (accountScopeGeneration() !== generation) {
        return Promise.resolve({ status: 'superseded' });
      }
      return withStoreWriteLock(revisionKey, async () => {
        if (accountScopeGeneration() !== generation) {
          return { status: 'superseded' };
        }
        await ensureStoreWritableLocked({
          generation,
          revisionKey,
          serverKey: key,
          storageArea,
          toolsKey,
        });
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
        let nextToolsToWrite: Record<string, unknown> | null = null;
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
              nextToolsToWrite = nextTools;
            }
          }
        }
        if (accountScopeGeneration() !== generation) {
          return { status: 'superseded' };
        }
        const sentinel = await beginStoreWrite(storageArea, revisionKey);
        if (accountScopeGeneration() !== generation) {
          await rollbackStoreWrite({ restores: [], revisionKey, sentinel, storageArea });
          return { status: 'superseded' };
        }
        let wroteTools = false;
        let wroteServer = false;
        try {
          if (nextToolsToWrite !== null) {
            await assertStoreWriteOwnership(storageArea, revisionKey, sentinel);
            await storageArea.setItem(toolsKey, { tools: nextToolsToWrite });
            wroteTools = true;
            if (accountScopeGeneration() !== generation) {
              await rollbackStoreWrite({
                restores: restoreTools === null ? [] : [restoreTools],
                revisionKey,
                sentinel,
                storageArea,
              });
              return { status: 'superseded' };
            }
          }
          await assertStoreWriteOwnership(storageArea, revisionKey, sentinel);
          await storageArea.setItem(key, { servers });
          wroteServer = true;
          await finalizeStoreWrite(storageArea, revisionKey, sentinel);
        } catch (error) {
          const restores: (() => Promise<void>)[] = [];
          if (wroteTools && restoreTools !== null) {
            restores.push(restoreTools);
          }
          if (wroteServer) {
            restores.push(() => restoreStoredValue(storageArea, key, raw));
          }
          await rollbackStoreWrite({ restores, revisionKey, sentinel, storageArea });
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
    }
  );
};

export interface RemoteMcpServerStatusPatch {
  readonly lastError?: string | undefined;
  readonly status?: RemoteMcpStatus;
}

/*
 * Status-only update: reads and writes only the server key, never the cached tools key,
 * and preserves legacy inline cachedTools verbatim. A patch that changes nothing skips
 * the write entirely.
 */
export const updateRemoteMcpServerStatus = (
  storageArea: RemoteMcpStorageArea,
  serverId: string,
  patch: RemoteMcpServerStatusPatch
): Promise<RemoteMcpStoreUpdateOutcome<undefined>> => {
  const key = scopedStoreKey(REMOTE_MCP_STORAGE_KEY);
  const revisionKey = scopedStoreKey(REMOTE_MCP_REVISION_STORAGE_KEY);
  const generation = accountScopeGeneration();
  return storeUpdateChain.enqueue((): Promise<RemoteMcpStoreUpdateOutcome<undefined>> => {
    if (accountScopeGeneration() !== generation) {
      return Promise.resolve({ status: 'superseded' });
    }
    return withStoreWriteLock(revisionKey, async () => {
      if (accountScopeGeneration() !== generation) {
        return { status: 'superseded' };
      }
      const toolsKey = scopedStoreKey(REMOTE_MCP_TOOLS_STORAGE_KEY);
      await ensureStoreWritableLocked({
        generation,
        revisionKey,
        serverKey: key,
        storageArea,
        toolsKey,
      });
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
      const nextStatus = patch.status ?? current.status;
      const nextLastError = 'lastError' in patch ? patch.lastError : current.lastError;
      if (nextStatus === current.status && nextLastError === current.lastError) {
        return { result: undefined, status: 'applied' };
      }
      const { cachedTools, lastError: _previousError, ...record } = current;
      const updatedServer: OAuthServerRecord = {
        ...record,
        status: nextStatus,
        ...(nextLastError === undefined ? {} : { lastError: nextLastError }),
        ...(cachedTools === undefined ? {} : { cachedTools }),
      };
      const servers = store.servers.map(server => (server === current ? updatedServer : server));
      const sentinel = await beginStoreWrite(storageArea, revisionKey);
      if (accountScopeGeneration() !== generation) {
        await rollbackStoreWrite({ restores: [], revisionKey, sentinel, storageArea });
        return { status: 'superseded' };
      }
      let wroteServer = false;
      try {
        await assertStoreWriteOwnership(storageArea, revisionKey, sentinel);
        await storageArea.setItem(key, { servers });
        wroteServer = true;
        await finalizeStoreWrite(storageArea, revisionKey, sentinel);
      } catch (error) {
        await rollbackStoreWrite({
          restores: wroteServer ? [() => restoreStoredValue(storageArea, key, raw)] : [],
          revisionKey,
          sentinel,
          storageArea,
        });
        throw error;
      }
      storeMutationVersion += 1;
      if (accountScopeGeneration() !== generation) {
        return { status: 'superseded' };
      }
      return { result: undefined, status: 'applied' };
    });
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
    : (normalizeCachedToolsInput(draftCachedTools)?.tools ?? emptyCachedTools());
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
