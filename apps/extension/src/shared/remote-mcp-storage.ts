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
const REMOTE_MCP_BACKUP_STORAGE_KEY = ACCOUNT_STORE_KEYS.remoteMcpBackup;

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
  /** Underlying unfiltered area for stale-write recovery when reads hide records. */
  readonly recoveryArea?: RemoteMcpStorageArea;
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
const STORE_WRITE_TORN_PREFIX = `${STORE_WRITE_SENTINEL_PREFIX}torn:`;
const STORE_WRITE_TORN_SINGLE_PREFIX = `${STORE_WRITE_TORN_PREFIX}single:`;
/*
 * Recovery claims keep the recovery journal bound to a fresh ownership token without
 * rewriting the shared journal. The base is the journal sentinel this claim derives
 * from, so an interrupted recovery still matches its journal after the swap.
 */
const STORE_WRITE_CLAIM_PREFIX = `${STORE_WRITE_SENTINEL_PREFIX}claim:`;
/*
 * Journal token for a stable revision that is missing. It identifies the unversioned
 * store in an invalidation journal without colliding with a generated revision.
 */
const STORE_WRITE_EMPTY_STABLE = 'stable:missing';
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
  previousValue?: unknown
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
  /*
   * Storage serialization drops undefined-valued properties, so an in-memory record
   * with optional fields set to undefined must equal its persisted round-trip.
   */
  const leftKeys = Object.keys(left).filter(key => left[key] !== undefined);
  const rightKeys = Object.keys(right).filter(key => right[key] !== undefined);
  if (leftKeys.length !== rightKeys.length) {
    return false;
  }
  for (const key of leftKeys) {
    if (
      !Object.hasOwn(right, key) ||
      right[key] === undefined ||
      !cachedToolValueEqual(left[key], right[key])
    ) {
      return false;
    }
  }
  return true;
};
const storedValueEqual = (current: unknown, expected: unknown): boolean =>
  isMissingStorageValue(current) && isMissingStorageValue(expected)
    ? true
    : cachedToolValueEqual(current, expected);

const createStoreRevision = (): string => crypto.randomUUID();
const readStoreRevision = (value: unknown): string | undefined => {
  const parsed = storeRevisionSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
};
type StoreRevisionState =
  | { readonly kind: 'stable'; readonly revision: string | undefined }
  | {
      readonly kind: 'sentinel';
      readonly single: boolean;
      readonly stale: boolean;
      readonly torn: boolean;
      readonly value: string;
    };
const readStoreRevisionState = (value: unknown, now = Date.now()): StoreRevisionState => {
  const revision = readStoreRevision(value);
  if (revision === undefined) {
    return { kind: 'stable', revision: undefined };
  }
  if (revision === STORE_WRITE_IN_PROGRESS) {
    /* Sentinel written by an older build has no timestamp and can be recovered immediately. */
    return { kind: 'sentinel', single: false, stale: true, torn: false, value: revision };
  }
  if (!revision.startsWith(STORE_WRITE_SENTINEL_PREFIX)) {
    return { kind: 'stable', revision };
  }
  let remainder = revision.slice(STORE_WRITE_SENTINEL_PREFIX.length);
  const torn = remainder.startsWith('torn:');
  let single = false;
  if (torn) {
    remainder = remainder.slice('torn:'.length);
    if (remainder.startsWith('single:')) {
      single = true;
      remainder = remainder.slice('single:'.length);
    }
  }
  const separator = remainder.lastIndexOf(':');
  const token = separator === -1 ? '' : remainder.slice(0, separator);
  const startedAt = separator === -1 ? Number.NaN : Number(remainder.slice(separator + 1));
  const age = now - startedAt;
  return {
    kind: 'sentinel',
    single,
    stale:
      token.length === 0 ||
      !Number.isFinite(startedAt) ||
      age >= STORE_WRITE_STALE_MS ||
      age <= -STORE_WRITE_STALE_MS,
    torn,
    value: revision,
  };
};
const createStoreWriteSentinel = (): string =>
  `${STORE_WRITE_SENTINEL_PREFIX}${createStoreRevision()}:${Date.now()}`;
const createStoreTornSentinel = (): string =>
  `${STORE_WRITE_TORN_PREFIX}${createStoreRevision()}:${Date.now()}`;
const createStoreTornSingleSentinel = (): string =>
  `${STORE_WRITE_TORN_SINGLE_PREFIX}${createStoreRevision()}:${Date.now()}`;
const createStoreWriteClaim = (baseSentinel: string): string =>
  `${STORE_WRITE_CLAIM_PREFIX}${baseSentinel}:${Date.now()}`;
const storeWriteClaimBase = (value: string): string | undefined => {
  if (!value.startsWith(STORE_WRITE_CLAIM_PREFIX)) {
    return undefined;
  }
  const remainder = value.slice(STORE_WRITE_CLAIM_PREFIX.length);
  const separator = remainder.lastIndexOf(':');
  return separator === -1 ? undefined : remainder.slice(0, separator);
};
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
const delayUnlessAborted = (ms: number, signal?: AbortSignal): Promise<boolean> => {
  if (signal !== undefined && signal.aborted) {
    return Promise.resolve(false);
  }
  if (signal === undefined) {
    return delayMs(ms).then(() => true);
  }
  const { promise, resolve } = Promise.withResolvers<boolean>();
  const timer = setTimeout(() => {
    signal.removeEventListener('abort', onAbort);
    resolve(true);
  }, ms);
  function onAbort(): void {
    clearTimeout(timer);
    resolve(false);
  }
  signal.addEventListener('abort', onAbort, { once: true });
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
const withAbortableStoreWriteLock = async <Value>(
  revisionKey: `local:${string}`,
  work: () => Promise<Value>,
  signal?: AbortSignal
): Promise<Value | null> => {
  if (signal?.aborted === true) {
    return null;
  }
  const locks = globalThis.navigator?.locks;
  if (locks === undefined) {
    return work();
  }
  const name = `${STORE_WRITE_LOCK_PREFIX}${revisionKey}`;
  if (signal === undefined) {
    return locks.request(name, work);
  }
  try {
    return await locks.request(name, { signal }, work);
  } catch (error) {
    if (signal.aborted) {
      return null;
    }
    throw error;
  }
};
const ownsStoreWrite = (value: unknown, sentinel: string): boolean =>
  readStoreRevision(value) === sentinel;
const storeRevisionToken = (state: StoreRevisionState): string =>
  state.kind === 'stable' ? (state.revision ?? STORE_WRITE_EMPTY_STABLE) : state.value;
const storeRevisionMatches = (value: unknown, token: string): boolean => {
  if (token === STORE_WRITE_EMPTY_STABLE) {
    const state = readStoreRevisionState(value);
    return state.kind === 'stable' && state.revision === undefined;
  }
  return ownsStoreWrite(value, token);
};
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
 * Restore every touched payload key before publishing a fresh revision. Only the writer
 * that still owns the sentinel may restore or clear it; a stale writer never overwrites
 * another writer's payload or sentinel. A rollback whose restores fail marks the sentinel
 * torn and journals the previous values so stale recovery restores the known-good pair
 * instead of publishing the torn payload.
 */
interface StoreWriteRestore {
  readonly key: `local:${string}`;
  readonly previousValue: unknown;
}

interface StoreWriteRollback {
  readonly backupKey: `local:${string}`;
  /**
   * Full known-good payload pair for the operation. Single-key writers omit it so a
   * partial lost write can never be restored as a full snapshot or mixed with the
   * other key.
   */
  readonly journalRestores?: readonly StoreWriteRestore[];
  readonly publishRevision?: boolean;
  readonly storageArea: RemoteMcpStorageArea;
  readonly revisionKey: `local:${string}`;
  readonly sentinel: string;
  readonly restores: readonly StoreWriteRestore[];
}
interface StoreWriteBackupEntry {
  readonly hasValue: boolean;
  readonly key: `local:${string}`;
  readonly value: unknown;
}
interface StoreWriteBackup {
  /**
   * A recovery may replace the observed sentinel with a fresh claim before restoring.
   * `claim` covers the window where the claim is published but `sentinel` still names
   * the observed value, so the journal can never be orphaned by an interrupted swap.
   */
  readonly claim?: string;
  readonly entries: readonly StoreWriteBackupEntry[];
  readonly sentinel: string;
}
const storeWriteBackupSchema = z.object({
  claim: z.string().min(1).optional(),
  entries: z.array(
    z.object({
      hasValue: z.boolean(),
      key: z.string().min(1),
      value: z.unknown(),
    })
  ),
  sentinel: z.string().min(1),
});
const backupMatchesSentinel = (backup: StoreWriteBackup, sentinel: string): boolean => {
  if (backup.sentinel === sentinel || backup.claim === sentinel) {
    return true;
  }
  const claimBase = storeWriteClaimBase(sentinel);
  return claimBase !== undefined && (backup.sentinel === claimBase || backup.claim === claimBase);
};
const backupRestores = (backup: StoreWriteBackup): readonly StoreWriteRestore[] =>
  backup.entries.map(entry => ({
    key: entry.key,
    previousValue: entry.hasValue ? entry.value : undefined,
  }));
interface StoreWriteKeys {
  readonly backupKey: `local:${string}`;
  readonly revisionKey: `local:${string}`;
  readonly storageArea: RemoteMcpStorageArea;
}
interface OAuthToolsSnapshot {
  readonly loaded: boolean;
  readonly value?: unknown;
}
interface StorePayloadWrite {
  readonly key: `local:${string}`;
  readonly value: unknown;
}
interface StoreWriteBackupInput {
  readonly backupKey: `local:${string}`;
  readonly claim?: string;
  readonly restores: readonly StoreWriteRestore[];
  readonly sentinel: string;
  readonly storageArea: RemoteMcpStorageArea;
}
const writeStoreWriteBackup = async ({
  backupKey,
  claim,
  restores,
  sentinel,
  storageArea,
}: StoreWriteBackupInput): Promise<void> => {
  await storageArea.setItem(backupKey, {
    ...(claim === undefined ? {} : { claim }),
    entries: restores.map(restore => ({
      hasValue: !isMissingStorageValue(restore.previousValue),
      key: restore.key,
      value: restore.previousValue,
    })),
    sentinel,
  });
};
const markStoreWriteTorn = async (
  { backupKey, revisionKey, storageArea }: StoreWriteKeys,
  sentinel: string,
  restores: readonly StoreWriteRestore[]
): Promise<void> => {
  try {
    if (!ownsStoreWrite(await storageArea.getItem(revisionKey), sentinel)) {
      return;
    }
    let tornSentinel = createStoreTornSentinel();
    try {
      const existingBackup = readStoreWriteBackup(await storageArea.getItem(backupKey));
      if (existingBackup !== undefined && !backupMatchesSentinel(existingBackup, sentinel)) {
        tornSentinel = createStoreTornSingleSentinel();
      } else {
        /*
         * Bind the journal to both the observed sentinel and the claim. If publishing the
         * torn sentinel fails, stale recovery of the plain sentinel still finds the journal
         * and restores the known-good values instead of canonizing partially restored data.
         */
        await writeStoreWriteBackup({
          backupKey,
          claim: tornSentinel,
          restores,
          sentinel,
          storageArea,
        });
      }
    } catch {
      // Without a journal the bounded torn-single recovery drops the derived cache instead.
      tornSentinel = createStoreTornSingleSentinel();
    }
    if (!ownsStoreWrite(await storageArea.getItem(revisionKey), sentinel)) {
      return;
    }
    await storageArea.setItem(revisionKey, tornSentinel);
  } catch {
    // Leave the sentinel in place so readers keep rejecting torn data.
  }
};
/*
 * Single-key writers do not load the cached-tools payload, so they cannot journal a
 * coherent full pair. Their lost writes mark a dedicated torn-single sentinel whose
 * bounded recovery drops the cached-tools key (a derived cache) and keeps the complete
 * server metadata snapshot instead of mixing keys from different snapshots or blocking
 * the account forever.
 */
const markStoreWriteTornSingle = async (
  { backupKey, revisionKey, storageArea }: StoreWriteKeys,
  sentinel: string,
  restores: readonly StoreWriteRestore[]
): Promise<void> => {
  try {
    if (!ownsStoreWrite(await storageArea.getItem(revisionKey), sentinel)) {
      return;
    }
    const tornSentinel = createStoreTornSingleSentinel();
    if (restores.length > 0) {
      try {
        const existingBackup = readStoreWriteBackup(await storageArea.getItem(backupKey));
        if (existingBackup === undefined || backupMatchesSentinel(existingBackup, sentinel)) {
          await writeStoreWriteBackup({
            backupKey,
            claim: tornSentinel,
            restores,
            sentinel,
            storageArea,
          });
        }
      } catch {
        // The torn-single sentinel below remains bounded-recoverable without a journal.
      }
    }
    if (!ownsStoreWrite(await storageArea.getItem(revisionKey), sentinel)) {
      return;
    }
    await storageArea.setItem(revisionKey, tornSentinel);
  } catch {
    // Leave the sentinel in place so readers keep rejecting mixed data.
  }
};
/*
 * A payload write landed after another writer already published a stable revision.
 * Invalidate that revision so readers cannot accept our stale payload under it. The
 * journal is always written before the torn sentinel and is bound to the observed
 * revision, so losing the sentinel write still leaves a matching journal that readers
 * reject and repair. Full-pair journals restore the known-good pair; single-key markers
 * discard the cached-tools key during bounded recovery.
 */
const storeRevisionStateValue = (state: StoreRevisionState): string | undefined =>
  state.kind === 'stable' ? state.revision : state.value;
const invalidateLostPayloadWrite = async (
  { backupKey, revisionKey, storageArea }: StoreWriteKeys,
  restores: readonly StoreWriteRestore[],
  recoverable: boolean
): Promise<void> => {
  try {
    const state = readStoreRevisionState(await storageArea.getItem(revisionKey));
    /*
     * Never overwrite the journal of an existing torn sentinel. Its recovery either
     * restores the known-good pair over our stale payload or drops the cached tools;
     * replacing the journal here would orphan that sentinel permanently.
     */
    if (state.kind === 'sentinel' && state.torn) {
      return;
    }
    const observedKind = state.kind;
    const observedValue = storeRevisionStateValue(state);
    const observedToken = storeRevisionToken(state);
    const fullPair = recoverable && restores.length >= 2;
    let tornSentinel = fullPair ? createStoreTornSentinel() : createStoreTornSingleSentinel();
    let journalBound = false;
    if (restores.length > 0) {
      try {
        const existingBackup = readStoreWriteBackup(await storageArea.getItem(backupKey));
        if (existingBackup === undefined || backupMatchesSentinel(existingBackup, observedToken)) {
          await writeStoreWriteBackup({
            backupKey,
            claim: tornSentinel,
            restores,
            sentinel: observedToken,
            storageArea,
          });
          journalBound = true;
        }
      } catch {
        // Fall through to a bounded torn-single marker if the journal could not be written.
      }
    }
    if (fullPair && !journalBound) {
      tornSentinel = createStoreTornSingleSentinel();
    }
    const current = readStoreRevisionState(await storageArea.getItem(revisionKey));
    if (current.kind !== observedKind || storeRevisionStateValue(current) !== observedValue) {
      if (journalBound) {
        await deleteStoreWriteBackupIfMatches(storageArea, backupKey, tornSentinel);
      }
      return;
    }
    await storageArea.setItem(revisionKey, tornSentinel);
  } catch {
    // Leave the sentinel in place so readers keep rejecting torn data.
  }
};
interface StorePayloadOwnership {
  readonly recoverable: boolean;
  readonly restores: readonly StoreWriteRestore[];
  readonly sentinel: string;
  readonly writes: readonly StorePayloadWrite[];
}
const verifyPayloadWriteOwnership = async (
  keys: StoreWriteKeys,
  { recoverable, restores, sentinel, writes }: StorePayloadOwnership
): Promise<void> => {
  const { storageArea } = keys;
  const value = await storageArea.getItem(keys.revisionKey);
  if (ownsStoreWrite(value, sentinel)) {
    return;
  }
  const remainingWrites: StorePayloadWrite[] = [];
  for (const write of writes) {
    // eslint-disable-next-line no-await-in-loop -- check only the payloads this writer actually wrote
    const current = await storageArea.getItem(write.key);
    if (storedValueEqual(current, write.value)) {
      remainingWrites.push(write);
    }
  }
  if (remainingWrites.length > 0) {
    /*
     * Our stale payload is still present under another writer's sentinel, live or stale, or
     * under a published stable revision. Replace that marker with a torn sentinel so neither
     * the new owner's finalize nor a reader can accept the clobbered payload; full-pair
     * journals restore a known-good state, partial ones leave the torn data rejected.
     */
    await invalidateLostPayloadWrite(keys, restores, recoverable);
  }
  throw createStoreContentionError(
    'Remote MCP store was modified by another writer; retry the update.'
  );
};

const rollbackStoreWrite = async ({
  backupKey,
  journalRestores,
  publishRevision = true,
  storageArea,
  revisionKey,
  sentinel,
  restores,
}: StoreWriteRollback): Promise<void> => {
  const recoverable = journalRestores !== undefined;
  let restoreFailed = false;
  if (restores.length > 0) {
    let owned = false;
    try {
      owned = ownsStoreWrite(await storageArea.getItem(revisionKey), sentinel);
    } catch {
      restoreFailed = true;
    }
    if (restoreFailed) {
      await (recoverable
        ? markStoreWriteTorn(
            { backupKey, revisionKey, storageArea },
            sentinel,
            journalRestores ?? restores
          )
        : markStoreWriteTornSingle({ backupKey, revisionKey, storageArea }, sentinel, restores));
      return;
    }
    if (!owned) {
      return;
    }
    /*
     * Journal the previous values before the first restore so an interrupted rollback
     * leaves a plain sentinel paired with a matching journal instead of a mixed payload
     * that stale recovery would canonicalize as stable.
     */
    try {
      const previousBackupValue = await storageArea.getItem(backupKey);
      const previousBackup = readStoreWriteBackup(previousBackupValue);
      if (previousBackup !== undefined && !backupMatchesSentinel(previousBackup, sentinel)) {
        return;
      }
      await writeStoreWriteBackup({
        backupKey,
        restores: journalRestores ?? restores,
        sentinel,
        storageArea,
      });
      if (!ownsStoreWrite(await storageArea.getItem(revisionKey), sentinel)) {
        await restoreStoreWriteBackupValue({
          backupKey,
          previousBackupValue,
          sentinel,
          storageArea,
        });
        return;
      }
    } catch {
      await (recoverable
        ? markStoreWriteTorn(
            { backupKey, revisionKey, storageArea },
            sentinel,
            journalRestores ?? restores
          )
        : markStoreWriteTornSingle({ backupKey, revisionKey, storageArea }, sentinel, restores));
      return;
    }
  }
  for (const restore of restores) {
    let owned = false;
    try {
      // eslint-disable-next-line no-await-in-loop -- ownership is verified before each restore
      owned = ownsStoreWrite(await storageArea.getItem(revisionKey), sentinel);
    } catch {
      restoreFailed = true;
      break;
    }
    if (!owned) {
      // eslint-disable-next-line no-await-in-loop -- clean up our journal before aborting rollback
      await deleteStoreWriteBackupIfMatches(storageArea, backupKey, sentinel);
      return;
    }
    try {
      // eslint-disable-next-line no-await-in-loop -- restore each touched payload key in order
      await restoreStoredValue(storageArea, restore.key, restore.previousValue);
      try {
        // eslint-disable-next-line no-await-in-loop -- verify our restore landed under the sentinel
        await verifyPayloadWriteOwnership(
          { backupKey, revisionKey, storageArea },
          {
            recoverable,
            restores: journalRestores ?? restores,
            sentinel,
            writes: [{ key: restore.key, value: restore.previousValue }],
          }
        );
      } catch (error) {
        if (error instanceof Error && error.name === 'RemoteMcpStoreContentionError') {
          // Ownership was lost while restoring; invalidation already ran if our value landed.
          // eslint-disable-next-line no-await-in-loop -- clean up only a journal still bound to us
          await deleteStoreWriteBackupIfMatches(storageArea, backupKey, sentinel);
          return;
        }
        restoreFailed = true;
        break;
      }
    } catch {
      restoreFailed = true;
      break;
    }
  }
  if (restoreFailed) {
    await (recoverable
      ? markStoreWriteTorn(
          { backupKey, revisionKey, storageArea },
          sentinel,
          journalRestores ?? restores
        )
      : markStoreWriteTornSingle({ backupKey, revisionKey, storageArea }, sentinel, restores));
    return;
  }
  if (!publishRevision) {
    return;
  }
  try {
    if (!ownsStoreWrite(await storageArea.getItem(revisionKey), sentinel)) {
      await deleteStoreWriteBackupIfMatches(storageArea, backupKey, sentinel);
      return;
    }
    await storageArea.setItem(revisionKey, createStoreRevision());
    await deleteStoreWriteBackupIfMatches(storageArea, backupKey, sentinel);
  } catch {
    // Leave the sentinel in place so readers keep rejecting torn data.
  }
};
const isLocalStorageKey = (key: string): key is `local:${string}` => key.startsWith('local:');
const readStoreWriteBackup = (value: unknown): StoreWriteBackup | undefined => {
  const parsed = storeWriteBackupSchema.safeParse(value);
  if (!parsed.success) {
    return undefined;
  }
  const entries: StoreWriteBackupEntry[] = [];
  const seenKeys = new Set<string>();
  for (const entry of parsed.data.entries) {
    const { key } = entry;
    if (!isLocalStorageKey(key) || seenKeys.has(key)) {
      return undefined;
    }
    seenKeys.add(key);
    entries.push({ hasValue: entry.hasValue, key, value: entry.value });
  }
  return {
    ...(parsed.data.claim === undefined ? {} : { claim: parsed.data.claim }),
    entries,
    sentinel: parsed.data.sentinel,
  };
};
const deleteStoredValue = async (
  storageArea: RemoteMcpStorageArea,
  key: `local:${string}`
): Promise<void> => {
  if (storageArea.removeItem !== undefined) {
    await storageArea.removeItem(key);
    return;
  }
  await storageArea.setItem(key, null);
};
const backupHasOnlyPayloadKeys = (
  backup: StoreWriteBackup,
  serverKey: `local:${string}`,
  toolsKey: `local:${string}`
): boolean =>
  backup.entries.length > 0 &&
  backup.entries.every(entry => entry.key === serverKey || entry.key === toolsKey);
const backupEntriesAreFullPair = (
  backup: StoreWriteBackup,
  serverKey: `local:${string}`,
  toolsKey: `local:${string}`
): boolean => {
  const keys = new Set(backup.entries.map(entry => entry.key));
  return keys.size === 2 && keys.has(serverKey) && keys.has(toolsKey);
};
const readAnyRecoveryBackup = async (
  recoveryArea: RemoteMcpStorageArea,
  {
    backupKey,
    serverKey,
    toolsKey,
  }: {
    readonly backupKey: `local:${string}`;
    readonly serverKey: `local:${string}`;
    readonly toolsKey: `local:${string}`;
  }
): Promise<StoreWriteBackup | undefined> => {
  const backup = readStoreWriteBackup(await recoveryArea.getItem(backupKey));
  if (backup === undefined || !backupHasOnlyPayloadKeys(backup, serverKey, toolsKey)) {
    return undefined;
  }
  return backup;
};
const deleteStoreWriteBackupIfMatches = async (
  storageArea: RemoteMcpStorageArea,
  backupKey: `local:${string}`,
  sentinel: string
): Promise<void> => {
  try {
    const backup = readStoreWriteBackup(await storageArea.getItem(backupKey));
    if (backup !== undefined && backupMatchesSentinel(backup, sentinel)) {
      await deleteStoredValue(storageArea, backupKey);
    }
  } catch {
    // Best effort cleanup; an orphaned journal is bounded to the next write.
  }
};

const restoreStoreWriteBackupValue = async ({
  backupKey,
  previousBackupValue,
  sentinel,
  storageArea,
}: {
  readonly backupKey: `local:${string}`;
  readonly previousBackupValue: unknown;
  readonly sentinel: string;
  readonly storageArea: RemoteMcpStorageArea;
}): Promise<void> => {
  try {
    const written = readStoreWriteBackup(await storageArea.getItem(backupKey));
    if (written !== undefined && backupMatchesSentinel(written, sentinel)) {
      await restoreStoredValue(storageArea, backupKey, previousBackupValue);
    }
  } catch {
    // Another recovery replaced the journal; leave its value intact.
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
  readonly backupKey: `local:${string}`;
  readonly revisionKey: `local:${string}`;
  readonly generation: number;
}
interface JournaledStoreWriteRecovery {
  readonly signal?: AbortSignal | undefined;
  readonly staleValue: string;
}
interface StoreWriteRecovery {
  readonly signal?: AbortSignal | undefined;
  readonly single?: boolean;
  readonly staleValue: string;
  readonly torn?: boolean;
}

/*
 * Restores a journaled known-good payload while swapping the observed sentinel for a
 * derived claim. The journal is only read and matched, never rewritten, so a concurrent
 * recovery or writer can never have its journal replaced by this recovery. The claim
 * still matches the existing journal through its base sentinel, so an interruption at
 * any await keeps the same journal recoverable instead of orphaning it.
 */
const recoverJournaledStoreWriteLocked = async (
  target: StoreWriteContext,
  { signal, staleValue }: JournaledStoreWriteRecovery
): Promise<RemoteMcpStoreSnapshot | null> => {
  const { backupKey, generation, revisionKey, serverKey, storageArea, toolsKey } = target;
  const recoveryArea = storageArea.recoveryArea ?? storageArea;
  const stopped = (): boolean =>
    signal?.aborted === true || accountScopeGeneration() !== generation;
  if (stopped()) {
    return null;
  }
  const backup = readStoreWriteBackup(await recoveryArea.getItem(backupKey));
  if (
    backup === undefined ||
    !backupMatchesSentinel(backup, staleValue) ||
    !backupEntriesAreFullPair(backup, serverKey, toolsKey)
  ) {
    return null;
  }
  if (stopped() || !storeRevisionMatches(await recoveryArea.getItem(revisionKey), staleValue)) {
    return null;
  }
  if (stopped()) {
    return null;
  }
  const restores = backupRestores(backup);
  const claim = createStoreWriteClaim(backup.sentinel);
  await recoveryArea.setItem(revisionKey, claim);
  if (stopped() || !ownsStoreWrite(await recoveryArea.getItem(revisionKey), claim)) {
    return null;
  }
  const currentBackup = readStoreWriteBackup(await recoveryArea.getItem(backupKey));
  if (currentBackup === undefined || !backupMatchesSentinel(currentBackup, claim)) {
    const foreignSentinel =
      currentBackup === undefined ? undefined : (currentBackup.claim ?? currentBackup.sentinel);
    if (
      foreignSentinel !== undefined &&
      ownsStoreWrite(await recoveryArea.getItem(revisionKey), claim)
    ) {
      await recoveryArea.setItem(revisionKey, foreignSentinel);
    }
    return null;
  }
  const keys: StoreWriteKeys = { backupKey, revisionKey, storageArea: recoveryArea };
  const verifyRestore = async (restore: StoreWriteRestore): Promise<void> => {
    const payload: StorePayloadOwnership = {
      recoverable: true,
      restores,
      sentinel: claim,
      writes: [{ key: restore.key, value: restore.previousValue }],
    };
    try {
      await verifyPayloadWriteOwnership(keys, payload);
    } catch (error) {
      if (error instanceof Error && error.name === 'RemoteMcpStoreContentionError') {
        throw error;
      }
      // Retry once for a transient read failure; the claim and journal stay in place.
      await verifyPayloadWriteOwnership(keys, payload);
    }
  };
  for (const restore of restores) {
    if (stopped()) {
      return null;
    }
    // eslint-disable-next-line no-await-in-loop -- ownership is verified before each restore
    if (!ownsStoreWrite(await recoveryArea.getItem(revisionKey), claim)) {
      return null;
    }
    // eslint-disable-next-line no-await-in-loop -- restore each journaled payload key in order
    await restoreStoredValue(recoveryArea, restore.key, restore.previousValue);
    try {
      // eslint-disable-next-line no-await-in-loop -- verify each restore landed under our claim
      await verifyRestore(restore);
    } catch (error) {
      if (error instanceof Error && error.name === 'RemoteMcpStoreContentionError') {
        return null;
      }
      throw error;
    }
  }
  if (stopped() || !ownsStoreWrite(await recoveryArea.getItem(revisionKey), claim)) {
    return null;
  }
  const { store } = await loadStoredPair(recoveryArea, serverKey, toolsKey);
  if (stopped()) {
    return null;
  }
  const revision = await finalizeStoreWrite(recoveryArea, revisionKey, claim);
  storeMutationVersion += 1;
  await deleteStoreWriteBackupIfMatches(recoveryArea, backupKey, claim);
  return stopped() ? null : { revision, store };
};

/*
 * Bounded recovery for a lost single-key write or a partial marker journal. The
 * cached-tools key is a derived cache; dropping it keeps the complete server metadata
 * snapshot coherent instead of pairing it with tools from another snapshot or blocking
 * the account permanently.
 */
const recoverDiscardToolsLocked = async (
  target: StoreWriteContext,
  staleValue: string,
  signal?: AbortSignal
): Promise<RemoteMcpStoreSnapshot | null> => {
  const { backupKey, generation, revisionKey, serverKey, storageArea, toolsKey } = target;
  const recoveryArea = storageArea.recoveryArea ?? storageArea;
  const stopped = (): boolean =>
    signal?.aborted === true || accountScopeGeneration() !== generation;
  if (stopped()) {
    return null;
  }
  if (!storeRevisionMatches(await recoveryArea.getItem(revisionKey), staleValue)) {
    return null;
  }
  if (stopped()) {
    return null;
  }
  const claim = createStoreTornSingleSentinel();
  await recoveryArea.setItem(revisionKey, claim);
  if (stopped() || !ownsStoreWrite(await recoveryArea.getItem(revisionKey), claim)) {
    return null;
  }
  await restoreStoredValue(recoveryArea, toolsKey);
  if (stopped()) {
    return null;
  }
  const { store } = await loadStoredPair(recoveryArea, serverKey, toolsKey);
  if (stopped()) {
    return null;
  }
  const revision = await finalizeStoreWrite(recoveryArea, revisionKey, claim);
  storeMutationVersion += 1;
  await deleteStoreWriteBackupIfMatches(recoveryArea, backupKey, staleValue);
  return stopped() ? null : { revision, store };
};

/*
 * Torn sentinel recovery restores the journaled known-good values before clearing the
 * sentinel. A generic torn sentinel without a valid full-pair journal stays rejected;
 * a torn-single sentinel uses bounded cache-discarding recovery.
 */
const recoverTornStoreWriteLocked = async (
  target: StoreWriteContext,
  { signal, single = false, staleValue }: StoreWriteRecovery
): Promise<RemoteMcpStoreSnapshot | null> => {
  const { generation, revisionKey, storageArea } = target;
  const recoveryArea = storageArea.recoveryArea ?? storageArea;
  const stopped = (): boolean =>
    signal?.aborted === true || accountScopeGeneration() !== generation;
  if (stopped()) {
    return null;
  }
  if (!ownsStoreWrite(await recoveryArea.getItem(revisionKey), staleValue)) {
    return null;
  }
  if (stopped()) {
    return null;
  }
  if (single) {
    return recoverDiscardToolsLocked(target, staleValue, signal);
  }
  return recoverJournaledStoreWriteLocked(target, { signal, staleValue });
};

/*
 * A plain stale sentinel with a matching journal restores that known-good payload
 * instead of canonizing partially restored keys. A partial marker journal uses the
 * bounded cache-discarding recovery. Otherwise it rewrites the current split payload
 * into one coherent snapshot. Callers must hold the cross-document write lock.
 */
const recoverStaleStoreWriteLocked = async (
  target: StoreWriteContext,
  { signal, single = false, staleValue, torn = false }: StoreWriteRecovery
): Promise<RemoteMcpStoreSnapshot | null> => {
  if (torn) {
    return recoverTornStoreWriteLocked(target, { signal, single, staleValue });
  }
  const { backupKey, generation, revisionKey, serverKey, storageArea, toolsKey } = target;
  const recoveryArea = storageArea.recoveryArea ?? storageArea;
  const stopped = (): boolean =>
    signal?.aborted === true || accountScopeGeneration() !== generation;
  if (stopped()) {
    return null;
  }
  if (!storeRevisionMatches(await recoveryArea.getItem(revisionKey), staleValue)) {
    return null;
  }
  if (stopped()) {
    return null;
  }
  const anyBackup = await readAnyRecoveryBackup(recoveryArea, {
    backupKey,
    serverKey,
    toolsKey,
  });
  if (stopped()) {
    return null;
  }
  if (anyBackup !== undefined && backupMatchesSentinel(anyBackup, staleValue)) {
    if (backupEntriesAreFullPair(anyBackup, serverKey, toolsKey)) {
      return recoverJournaledStoreWriteLocked(target, { signal, staleValue });
    }
    return recoverDiscardToolsLocked(target, staleValue, signal);
  }
  const { serverValue, store, toolsValue } = await loadStoredPair(
    recoveryArea,
    serverKey,
    toolsKey
  );
  if (stopped()) {
    return null;
  }
  const sentinel = await beginStoreWrite(recoveryArea, revisionKey);
  if (stopped()) {
    await rollbackStoreWrite({
      backupKey,
      publishRevision: false,
      restores: [],
      revisionKey,
      sentinel,
      storageArea: recoveryArea,
    });
    return null;
  }
  const keys: StoreWriteKeys = { backupKey, revisionKey, storageArea: recoveryArea };
  const fullRestores: StoreWriteRestore[] = [
    { key: toolsKey, previousValue: toolsValue },
    { key: serverKey, previousValue: serverValue },
  ];
  try {
    await writeStoreWriteBackup({
      backupKey,
      restores: fullRestores,
      sentinel,
      storageArea: recoveryArea,
    });
  } catch {
    await rollbackStoreWrite({
      backupKey,
      publishRevision: false,
      restores: [],
      revisionKey,
      sentinel,
      storageArea: recoveryArea,
    });
    return null;
  }
  let wroteTools = false;
  let wroteServer = false;
  try {
    await assertStoreWriteOwnership(recoveryArea, revisionKey, sentinel);
    if (stopped()) {
      return null;
    }
    const nextToolsStore = toToolsStore(store);
    await recoveryArea.setItem(toolsKey, nextToolsStore);
    wroteTools = true;
    await verifyPayloadWriteOwnership(keys, {
      recoverable: true,
      restores: fullRestores,
      sentinel,
      writes: [{ key: toolsKey, value: nextToolsStore }],
    });
    if (stopped()) {
      if (accountScopeGeneration() !== generation) {
        await rollbackStoreWrite({
          backupKey,
          journalRestores: fullRestores,
          publishRevision: false,
          restores: [{ key: toolsKey, previousValue: toolsValue }],
          revisionKey,
          sentinel,
          storageArea: recoveryArea,
        });
      }
      return null;
    }
    await assertStoreWriteOwnership(recoveryArea, revisionKey, sentinel);
    if (stopped()) {
      if (accountScopeGeneration() !== generation) {
        await rollbackStoreWrite({
          backupKey,
          journalRestores: fullRestores,
          publishRevision: false,
          restores: [{ key: toolsKey, previousValue: toolsValue }],
          revisionKey,
          sentinel,
          storageArea: recoveryArea,
        });
      }
      return null;
    }
    const nextServerStore = toStoredServerStore(store);
    await recoveryArea.setItem(serverKey, nextServerStore);
    wroteServer = true;
    await verifyPayloadWriteOwnership(keys, {
      recoverable: true,
      restores: fullRestores,
      sentinel,
      writes: [
        ...(wroteTools ? [{ key: toolsKey, value: nextToolsStore }] : []),
        { key: serverKey, value: nextServerStore },
      ],
    });
    if (stopped()) {
      if (accountScopeGeneration() !== generation) {
        await rollbackStoreWrite({
          backupKey,
          journalRestores: fullRestores,
          publishRevision: false,
          restores: fullRestores,
          revisionKey,
          sentinel,
          storageArea: recoveryArea,
        });
      }
      return null;
    }
    const revision = await finalizeStoreWrite(recoveryArea, revisionKey, sentinel);
    storeMutationVersion += 1;
    await deleteStoreWriteBackupIfMatches(recoveryArea, backupKey, sentinel);
    return stopped() ? null : { revision, store };
  } catch (error) {
    const restores: StoreWriteRestore[] = [];
    if (wroteTools) {
      restores.push({ key: toolsKey, previousValue: toolsValue });
    }
    if (wroteServer) {
      restores.push({ key: serverKey, previousValue: serverValue });
    }
    // Leave any sentinel in place instead of publishing a revision over an unverified payload.
    await rollbackStoreWrite({
      backupKey,
      journalRestores: fullRestores,
      publishRevision: false,
      restores,
      revisionKey,
      sentinel,
      storageArea: recoveryArea,
    });
    throw error;
  }
};

const recoverStaleStoreWrite = (
  target: StoreWriteContext,
  signal?: AbortSignal
): Promise<RemoteMcpStoreSnapshot | null> =>
  withAbortableStoreWriteLock(
    target.revisionKey,
    async () => {
      const { generation, revisionKey, storageArea } = target;
      const stopped = (): boolean =>
        signal?.aborted === true || accountScopeGeneration() !== generation;
      if (stopped()) {
        return null;
      }
      const state = readStoreRevisionState(await storageArea.getItem(revisionKey));
      if (stopped()) {
        return null;
      }
      if (state.kind !== 'sentinel' || !state.stale) {
        return null;
      }
      return recoverStaleStoreWriteLocked(target, {
        signal,
        single: state.single,
        staleValue: state.value,
        torn: state.torn,
      });
    },
    signal
  );

const recoverStableJournal = (
  target: StoreWriteContext,
  token: string,
  signal?: AbortSignal
): Promise<RemoteMcpStoreSnapshot | null> =>
  withAbortableStoreWriteLock(
    target.revisionKey,
    async () => {
      const { backupKey, generation, revisionKey, serverKey, storageArea, toolsKey } = target;
      const recoveryArea = storageArea.recoveryArea ?? storageArea;
      const stopped = (): boolean =>
        signal?.aborted === true || accountScopeGeneration() !== generation;
      if (stopped()) {
        return null;
      }
      if (!storeRevisionMatches(await recoveryArea.getItem(revisionKey), token)) {
        return null;
      }
      const backup = await readAnyRecoveryBackup(recoveryArea, {
        backupKey,
        serverKey,
        toolsKey,
      });
      if (backup === undefined || !backupMatchesSentinel(backup, token) || stopped()) {
        return null;
      }
      if (backupEntriesAreFullPair(backup, serverKey, toolsKey)) {
        return recoverJournaledStoreWriteLocked(target, { signal, staleValue: token });
      }
      return recoverDiscardToolsLocked(target, token, signal);
    },
    signal
  );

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
      const recovered = await recoverStaleStoreWriteLocked(target, {
        single: state.single,
        staleValue: state.value,
        torn: state.torn,
      });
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
  target: StoreWriteContext,
  signal?: AbortSignal
): Promise<RemoteMcpStoreSnapshot | 'retry' | 'aborted'> => {
  const { backupKey, generation, revisionKey, serverKey, storageArea, toolsKey } = target;
  const recoveryArea = storageArea.recoveryArea ?? storageArea;
  const aborted = (): boolean =>
    signal?.aborted === true || accountScopeGeneration() !== generation;
  const hasPendingRecoveryJournal = async (token: string): Promise<boolean> => {
    const backup = await readAnyRecoveryBackup(recoveryArea, {
      backupKey,
      serverKey,
      toolsKey,
    });
    return backup !== undefined && backupMatchesSentinel(backup, token);
  };
  const recoverStableIfNeeded = async (
    token: string
  ): Promise<RemoteMcpStoreSnapshot | 'none' | 'retry' | 'aborted'> => {
    if (!(await hasPendingRecoveryJournal(token))) {
      return 'none';
    }
    const recovered = await recoverStableJournal(target, token, signal);
    if (recovered !== null) {
      return recovered;
    }
    // A matching journal existed, so the stable revision cannot be trusted until recovery succeeds.
    return aborted() ? 'aborted' : 'retry';
  };
  // Writers stamp an in-progress sentinel before touching payload keys and a final revision after it.
  // Equal non-sentinel revision reads around the payload then prove one complete snapshot.
  const before = readStoreRevisionState(await storageArea.getItem(revisionKey));
  if (aborted()) {
    return 'aborted';
  }
  if (before.kind === 'sentinel') {
    if (!before.stale) {
      return 'retry';
    }
    const recovered = await recoverStaleStoreWrite(target, signal);
    if (recovered !== null) {
      return aborted() ? 'aborted' : recovered;
    }
    return aborted() ? 'aborted' : 'retry';
  }
  const beforeToken = storeRevisionToken(before);
  const pendingBefore = await recoverStableIfNeeded(beforeToken);
  if (pendingBefore !== 'none') {
    return pendingBefore;
  }
  if (aborted()) {
    return 'aborted';
  }
  const { store } = await loadStoredPair(target.storageArea, target.serverKey, target.toolsKey);
  if (aborted()) {
    return 'aborted';
  }
  const after = readStoreRevisionState(await storageArea.getItem(revisionKey));
  if (aborted()) {
    return 'aborted';
  }
  if (after.kind === 'stable') {
    if (before.revision !== after.revision) {
      return 'retry';
    }
    const pendingAfter = await recoverStableIfNeeded(storeRevisionToken(after));
    if (pendingAfter !== 'none') {
      return pendingAfter;
    }
    return { revision: after.revision, store };
  }
  if (!after.stale) {
    return 'retry';
  }
  const recovered = await recoverStaleStoreWrite(target, signal);
  if (recovered !== null) {
    return aborted() ? 'aborted' : recovered;
  }
  return aborted() ? 'aborted' : 'retry';
};

export const loadRemoteMcpStoreSnapshot = (
  storageArea: RemoteMcpStorageArea,
  signal?: AbortSignal
): Promise<RemoteMcpStoreSnapshot> => {
  const target: StoreWriteContext = {
    backupKey: scopedStoreKey(REMOTE_MCP_BACKUP_STORAGE_KEY),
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
    if (signal !== undefined && signal.aborted) {
      throw createStoreContentionError();
    }
    for (let attempt = 0; attempt < STORE_WRITE_RETRY_ATTEMPTS; attempt += 1) {
      // eslint-disable-next-line no-await-in-loop -- a concurrent writer retries the snapshot
      const outcome = await readSnapshotAttempt(target, signal);
      if (signal !== undefined && signal.aborted) {
        throw createStoreContentionError();
      }
      if (outcome === 'aborted') {
        return emptySnapshot();
      }
      if (outcome !== 'retry') {
        return outcome;
      }
      if (attempt < STORE_WRITE_RETRY_ATTEMPTS - 1) {
        // eslint-disable-next-line no-await-in-loop -- back off before retrying a live write
        const shouldRetry = await delayUnlessAborted(retryDelayMs(attempt), signal);
        if (!shouldRetry) {
          throw createStoreContentionError();
        }
      }
    }
    // Never hand callers a torn payload/revision pair after contention: they install the result directly.
    throw createStoreContentionError();
  });
};

const SNAPSHOT_RETRY_ATTEMPTS = 4;
const SNAPSHOT_RETRY_BASE_MS = 100;

const waitForSnapshotRetry = (attempt: number, signal: AbortSignal): Promise<boolean> =>
  delayUnlessAborted(SNAPSHOT_RETRY_BASE_MS * 2 ** attempt, signal);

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
      const snapshot = await loadRemoteMcpStoreSnapshot(storageArea, signal);
      return signal.aborted ? null : snapshot;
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
  const backupKey = scopedStoreKey(REMOTE_MCP_BACKUP_STORAGE_KEY);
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
        backupKey,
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
        const nextToolsStore = toToolsStore(normalizedNext);
        const nextServerStore = toStoredServerStore(normalizedNext);
        const toolRestores: StoreWriteRestore[] = [{ key: toolsKey, previousValue: toolsValue }];
        const fullRestores: StoreWriteRestore[] = [
          { key: toolsKey, previousValue: toolsValue },
          { key: serverKey, previousValue: serverValue },
        ];
        const sentinel = await beginStoreWrite(storageArea, revisionKey);
        if (accountScopeGeneration() !== generation) {
          await rollbackStoreWrite({
            backupKey,
            restores: [],
            revisionKey,
            sentinel,
            storageArea,
          });
          return { status: 'superseded' };
        }
        let wroteTools = false;
        let wroteServer = false;
        try {
          if (shouldWriteTools) {
            await assertStoreWriteOwnership(storageArea, revisionKey, sentinel);
            await storageArea.setItem(toolsKey, nextToolsStore);
            wroteTools = true;
            await verifyPayloadWriteOwnership(
              { backupKey, revisionKey, storageArea },
              {
                recoverable: true,
                restores: fullRestores,
                sentinel,
                writes: [{ key: toolsKey, value: nextToolsStore }],
              }
            );
            if (accountScopeGeneration() !== generation) {
              await rollbackStoreWrite({
                backupKey,
                journalRestores: fullRestores,
                restores: toolRestores,
                revisionKey,
                sentinel,
                storageArea,
              });
              return { status: 'superseded' };
            }
          }
          await assertStoreWriteOwnership(storageArea, revisionKey, sentinel);
          await storageArea.setItem(serverKey, nextServerStore);
          wroteServer = true;
          await verifyPayloadWriteOwnership(
            { backupKey, revisionKey, storageArea },
            {
              recoverable: true,
              restores: fullRestores,
              sentinel,
              writes: [
                ...(wroteTools ? [{ key: toolsKey, value: nextToolsStore }] : []),
                { key: serverKey, value: nextServerStore },
              ],
            }
          );
          await finalizeStoreWrite(storageArea, revisionKey, sentinel);
        } catch (error) {
          const restores: StoreWriteRestore[] = [];
          if (wroteTools) {
            restores.push({ key: toolsKey, previousValue: toolsValue });
          }
          if (wroteServer) {
            restores.push({ key: serverKey, previousValue: serverValue });
          }
          await rollbackStoreWrite({
            backupKey,
            journalRestores: fullRestores,
            restores,
            revisionKey,
            sentinel,
            storageArea,
          });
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
  const backupKey = scopedStoreKey(REMOTE_MCP_BACKUP_STORAGE_KEY);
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
          backupKey,
          generation,
          revisionKey,
          serverKey: key,
          storageArea,
          toolsKey,
        });
        if (accountScopeGeneration() !== generation) {
          return { status: 'superseded' };
        }
        const recoveryArea = storageArea.recoveryArea ?? storageArea;
        const visibleRaw = await storageArea.getItem(key);
        if (accountScopeGeneration() !== generation) {
          return { status: 'superseded' };
        }
        /*
         * A connect-time filtered view hides a server reconfigured since the connect
         * started. Skip the update instead of rewriting a store that omits that server,
         * and load/restore the unfiltered payload so rollback preserves hidden records.
         */
        let raw = visibleRaw;
        if (storageArea.recoveryArea !== undefined) {
          if (!normalizeOAuthStore(visibleRaw).servers.some(server => server.id === serverId)) {
            return { result: undefined, status: 'applied' };
          }
          raw = await recoveryArea.getItem(key);
          if (accountScopeGeneration() !== generation) {
            return { status: 'superseded' };
          }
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
        let restoreTools: StoreWriteRestore | null = null;
        let nextToolsToWrite: Record<string, unknown> | null = null;
        let toolsSnapshot: OAuthToolsSnapshot = { loaded: false };
        if (changedFromOtherAuth) {
          const rawTools = await recoveryArea.getItem(toolsKey);
          if (accountScopeGeneration() !== generation) {
            return { status: 'superseded' };
          }
          toolsSnapshot = { loaded: true, value: rawTools };
          if (!isMissingStorageValue(rawTools)) {
            const existingTools = parseSplitTools(rawTools);
            if (Object.hasOwn(existingTools, serverId)) {
              const nextTools = { ...existingTools };
              delete nextTools[serverId];
              restoreTools = { key: toolsKey, previousValue: rawTools };
              nextToolsToWrite = nextTools;
            }
          }
        }
        if (accountScopeGeneration() !== generation) {
          return { status: 'superseded' };
        }
        const nextToolsStore = nextToolsToWrite === null ? null : { tools: nextToolsToWrite };
        const toolsLoaded = toolsSnapshot.loaded;
        const toolsValue = toolsSnapshot.value;
        const fullOAuthRestores: StoreWriteRestore[] = toolsLoaded
          ? [
              { key: toolsKey, previousValue: toolsValue },
              { key, previousValue: raw },
            ]
          : [{ key, previousValue: raw }];
        const sentinel = await beginStoreWrite(recoveryArea, revisionKey);
        if (accountScopeGeneration() !== generation) {
          await rollbackStoreWrite({
            backupKey,
            restores: [],
            revisionKey,
            sentinel,
            storageArea: recoveryArea,
          });
          return { status: 'superseded' };
        }
        let wroteTools = false;
        let wroteServer = false;
        try {
          if (nextToolsStore !== null) {
            const toolRestores = restoreTools === null ? [] : [restoreTools];
            await assertStoreWriteOwnership(recoveryArea, revisionKey, sentinel);
            await recoveryArea.setItem(toolsKey, nextToolsStore);
            wroteTools = true;
            await verifyPayloadWriteOwnership(
              { backupKey, revisionKey, storageArea: recoveryArea },
              {
                recoverable: toolsLoaded,
                restores: fullOAuthRestores,
                sentinel,
                writes: [{ key: toolsKey, value: nextToolsStore }],
              }
            );
            if (accountScopeGeneration() !== generation) {
              await rollbackStoreWrite({
                backupKey,
                journalRestores: fullOAuthRestores,
                restores: toolRestores,
                revisionKey,
                sentinel,
                storageArea: recoveryArea,
              });
              return { status: 'superseded' };
            }
          }
          const nextServersStore = { servers };
          await assertStoreWriteOwnership(recoveryArea, revisionKey, sentinel);
          await recoveryArea.setItem(key, nextServersStore);
          wroteServer = true;
          await verifyPayloadWriteOwnership(
            { backupKey, revisionKey, storageArea: recoveryArea },
            {
              recoverable: toolsLoaded,
              restores: fullOAuthRestores,
              sentinel,
              writes: [
                ...(wroteTools && nextToolsStore !== null
                  ? [{ key: toolsKey, value: nextToolsStore }]
                  : []),
                { key, value: nextServersStore },
              ],
            }
          );
          await finalizeStoreWrite(recoveryArea, revisionKey, sentinel);
        } catch (error) {
          const restores: StoreWriteRestore[] = [];
          if (wroteTools && restoreTools !== null) {
            restores.push(restoreTools);
          }
          if (wroteServer) {
            restores.push({ key, previousValue: raw });
          }
          await rollbackStoreWrite({
            backupKey,
            ...(toolsLoaded ? { journalRestores: fullOAuthRestores } : {}),
            restores,
            revisionKey,
            sentinel,
            storageArea: recoveryArea,
          });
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
  const backupKey = scopedStoreKey(REMOTE_MCP_BACKUP_STORAGE_KEY);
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
        backupKey,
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
        await rollbackStoreWrite({
          backupKey,
          restores: [],
          revisionKey,
          sentinel,
          storageArea,
        });
        return { status: 'superseded' };
      }
      let wroteServer = false;
      try {
        const serverRestores: StoreWriteRestore[] = [{ key, previousValue: raw }];
        const nextServersStore = { servers };
        await assertStoreWriteOwnership(storageArea, revisionKey, sentinel);
        await storageArea.setItem(key, nextServersStore);
        wroteServer = true;
        await verifyPayloadWriteOwnership(
          { backupKey, revisionKey, storageArea },
          {
            recoverable: false,
            restores: serverRestores,
            sentinel,
            writes: [{ key, value: nextServersStore }],
          }
        );
        await finalizeStoreWrite(storageArea, revisionKey, sentinel);
      } catch (error) {
        await rollbackStoreWrite({
          backupKey,
          restores: wroteServer ? [{ key, previousValue: raw }] : [],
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
