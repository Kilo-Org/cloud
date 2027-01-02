/* eslint-disable max-lines */
import { z } from 'zod';
import {
  ACCOUNT_STORE_KEYS,
  accountScope,
  accountScopeGeneration,
  REMOTE_MCP_TOOLS_ITEM_STORE_KEY,
  remoteMcpToolsItemStoreKey,
  scopedStoreKey,
} from './account-scope';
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
export { REMOTE_MCP_TOOLS_ITEM_STORE_KEY, remoteMcpToolsItemStoreKey };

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
type OAuthServerRecord = RemoteMcpServerRecord & { readonly cachedTools?: unknown };
interface NormalizedOAuthStore {
  readonly servers: readonly OAuthServerRecord[];
}
type ToolSource = 'inline' | 'item' | 'legacy';
interface ParsedServerCandidate {
  readonly inlineCachedTools: unknown;
  readonly record: RemoteMcpServerRecord;
}
interface ResolvedCandidateTools {
  readonly cachedTools: NormalizedCachedTools | undefined;
  readonly source: ToolSource;
  readonly storedValue: unknown;
}
interface LegacyToolsState {
  readonly loaded: boolean;
  readonly present: boolean;
  readonly value: unknown;
}
interface StoreSnapshot {
  readonly legacyTools: Readonly<Record<string, unknown>> | undefined;
  readonly legacyToolsLoaded: boolean;
  readonly legacyToolsPresent: boolean;
  readonly legacyToolsValue: unknown;
  readonly perServerValues: ReadonlyMap<string, unknown>;
  readonly store: RemoteMcpStore;
  readonly storedToolValues: ReadonlyMap<string, unknown>;
  readonly toolSources: ReadonlyMap<string, ToolSource>;
}
interface ToolMutation {
  readonly key: `local:${string}`;
  readonly previous: unknown;
  readonly remove?: boolean;
  readonly value?: unknown;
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

const parseServerCandidates = (serverValue: unknown): ParsedServerCandidate[] => {
  const parsedStore = storeSchema.safeParse(serverValue);
  if (!parsedStore.success) {
    return [];
  }

  const urls = new Set<string>();
  const ids = new Set<string>();
  return parsedStore.data.servers.flatMap(rawServer => {
    const parsedServer = legacyServerSchema.safeParse(rawServer);
    if (!parsedServer.success) {
      return [];
    }
    const record = toRemoteMcpServerRecord(parsedServer.data);
    if (record === undefined || urls.has(record.url) || ids.has(record.id)) {
      return [];
    }
    urls.add(record.url);
    ids.add(record.id);
    return [{ inlineCachedTools: parsedServer.data.cachedTools, record }];
  });
};

const resolveCandidateTools = ({
  budget,
  candidate,
  legacyTools,
  perServerValue,
}: {
  readonly budget: number;
  readonly candidate: ParsedServerCandidate;
  readonly legacyTools: Readonly<Record<string, unknown>> | undefined;
  readonly perServerValue: unknown;
}): ResolvedCandidateTools => {
  if (isMissingStorageValue(perServerValue)) {
    if (legacyTools === undefined) {
      return {
        cachedTools:
          candidate.inlineCachedTools === undefined
            ? { bytes: 0, tools: emptyCachedTools() }
            : normalizeCachedToolsInput(candidate.inlineCachedTools, budget),
        source: 'inline',
        storedValue: candidate.inlineCachedTools,
      };
    }
    if (Object.hasOwn(legacyTools, candidate.record.id)) {
      const storedValue = legacyTools[candidate.record.id];
      return {
        cachedTools: normalizeCachedToolsInput(storedValue, budget),
        source: 'legacy',
        storedValue,
      };
    }
    return {
      cachedTools: { bytes: 0, tools: emptyCachedTools() },
      source: 'legacy',
      storedValue: undefined,
    };
  }
  return {
    cachedTools: normalizeCachedToolsInput(perServerValue, budget),
    source: 'item',
    storedValue: perServerValue,
  };
};

const buildStoreSnapshot = (
  candidates: readonly ParsedServerCandidate[],
  perServerValues: ReadonlyMap<string, unknown>,
  legacy: LegacyToolsState
): StoreSnapshot => {
  const legacyTools = legacy.present ? parseSplitTools(legacy.value) : undefined;
  const toolSources = new Map<string, ToolSource>();
  const storedToolValues = new Map<string, unknown>();
  let remainingBytes = MAX_CACHED_TOOLS_TOTAL_BYTES;
  const servers = candidates.flatMap(candidate => {
    const budget = Math.max(0, Math.min(MAX_CACHED_TOOLS_BYTES_PER_SERVER, remainingBytes));
    const perServerValue = perServerValues.get(candidate.record.id);
    const resolved = resolveCandidateTools({
      budget,
      candidate,
      legacyTools,
      perServerValue,
    });
    if (resolved.cachedTools === undefined) {
      return [];
    }
    remainingBytes = Math.max(0, remainingBytes - resolved.cachedTools.bytes);
    toolSources.set(candidate.record.id, resolved.source);
    storedToolValues.set(candidate.record.id, resolved.storedValue);
    return [markNormalizedServer({ ...candidate.record, cachedTools: resolved.cachedTools.tools })];
  });
  return {
    legacyTools,
    legacyToolsLoaded: legacy.loaded,
    legacyToolsPresent: legacy.present,
    legacyToolsValue: legacy.value,
    perServerValues,
    store: markNormalizedStore({ servers }),
    storedToolValues,
    toolSources,
  };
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

const restoreStorageEntry = async (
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

const removeStorageEntry = async (
  storageArea: RemoteMcpStorageArea,
  key: `local:${string}`
): Promise<void> => {
  if (storageArea.removeItem !== undefined) {
    await storageArea.removeItem(key);
    return;
  }
  await storageArea.setItem(key, null);
};

const applyToolMutations = async (
  storageArea: RemoteMcpStorageArea,
  mutations: readonly ToolMutation[]
): Promise<void> => {
  const applied: ToolMutation[] = [];
  try {
    for (const mutation of mutations) {
      // Writes must stay sequential so a rollback restores them in reverse order.
      // eslint-disable-next-line no-await-in-loop
      await (mutation.remove === true
        ? removeStorageEntry(storageArea, mutation.key)
        : storageArea.setItem(mutation.key, mutation.value));
      applied.push(mutation);
    }
  } catch (error) {
    for (const mutation of applied.toReversed()) {
      // Rollback restores entries in reverse write order.
      // eslint-disable-next-line no-await-in-loop
      await restoreStorageEntry(storageArea, mutation.key, mutation.previous).catch(() => {});
    }
    throw error;
  }
};

const restoreToolMutations = async (
  storageArea: RemoteMcpStorageArea,
  mutations: readonly ToolMutation[]
): Promise<void> => {
  for (const mutation of mutations.toReversed()) {
    // Restore entries in reverse write order so overlapping keys end up at their original value.
    // eslint-disable-next-line no-await-in-loop
    await restoreStorageEntry(storageArea, mutation.key, mutation.previous).catch(() => {});
  }
};

const hasStoredTools = (value: unknown): boolean => Array.isArray(value) && value.length > 0;

const loadStoreSnapshot = async (
  storageArea: RemoteMcpStorageArea,
  {
    legacyToolsKey,
    serverKey,
  }: {
    readonly legacyToolsKey: `local:${string}`;
    readonly serverKey: `local:${string}`;
  },
  account: string | null
): Promise<StoreSnapshot> => {
  const serverValue = await storageArea.getItem(serverKey);
  const candidates = parseServerCandidates(serverValue);
  const perServerValues = new Map<string, unknown>();
  await Promise.all(
    candidates.map(async candidate => {
      const itemKey = remoteMcpToolsItemStoreKey(account, candidate.record.id);
      perServerValues.set(candidate.record.id, await storageArea.getItem(itemKey));
    })
  );
  const needsLegacyTools = candidates.some(candidate =>
    isMissingStorageValue(perServerValues.get(candidate.record.id))
  );
  const legacyToolsValue = needsLegacyTools ? await storageArea.getItem(legacyToolsKey) : undefined;
  const legacyToolsPresent = needsLegacyTools && !isMissingStorageValue(legacyToolsValue);
  return buildStoreSnapshot(candidates, perServerValues, {
    loaded: needsLegacyTools,
    present: legacyToolsPresent,
    value: legacyToolsValue,
  });
};

export const loadRemoteMcpStore = (storageArea: RemoteMcpStorageArea): Promise<RemoteMcpStore> => {
  // Capture the account's keys before the await.
  // An account switch during the read must not hand the new account the previous account's servers.
  const account = accountScope();
  const serverKey = scopedStoreKey(REMOTE_MCP_STORAGE_KEY);
  const legacyToolsKey = scopedStoreKey(REMOTE_MCP_TOOLS_STORAGE_KEY);
  const generation = accountScopeGeneration();
  return storeUpdateChain.enqueue(async () => {
    if (accountScopeGeneration() !== generation) {
      return { servers: [] };
    }
    const snapshot = await loadStoreSnapshot(storageArea, { legacyToolsKey, serverKey }, account);
    return accountScopeGeneration() === generation ? snapshot.store : { servers: [] };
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
  const account = accountScope();
  const serverKey = scopedStoreKey(REMOTE_MCP_STORAGE_KEY);
  const legacyToolsKey = scopedStoreKey(REMOTE_MCP_TOOLS_STORAGE_KEY);
  const generation = accountScopeGeneration();
  return storeUpdateChain.enqueue(async () => {
    if (accountScopeGeneration() !== generation) {
      return { status: 'superseded' };
    }
    const snapshot = await loadStoreSnapshot(storageArea, { legacyToolsKey, serverKey }, account);
    if (accountScopeGeneration() !== generation) {
      return { status: 'superseded' };
    }
    const { store } = snapshot;
    const { result, store: next } = update(store);
    if (next !== store) {
      const normalizedNext = normalizeRemoteMcpStore(next);
      if (accountScopeGeneration() !== generation) {
        return { status: 'superseded' };
      }
      const previousById = new Map(store.servers.map(server => [server.id, server]));
      const nextIds = new Set<string>();
      const resetIds = new Set<string>();
      const migratedLegacyIds = new Set<string>();
      const mutations: ToolMutation[] = [];
      let remainingBytes = MAX_CACHED_TOOLS_TOTAL_BYTES;
      for (const server of normalizedNext.servers) {
        nextIds.add(server.id);
        const budget = Math.max(0, Math.min(MAX_CACHED_TOOLS_BYTES_PER_SERVER, remainingBytes));
        const boundedTools = boundCachedTools(server.cachedTools, budget);
        remainingBytes = Math.max(0, remainingBytes - cachedToolsByteSize(boundedTools));
        const previous = previousById.get(server.id);
        const previousValue = snapshot.perServerValues.get(server.id);
        const source = snapshot.toolSources.get(server.id);
        const storedValue = snapshot.storedToolValues.get(server.id);
        const hadStoredTools =
          (previous !== undefined && previous.cachedTools.length > 0) ||
          hasStoredTools(storedValue);
        if (
          previous !== undefined &&
          (previous.url !== server.url ||
            !cachedToolValueEqual(previous.auth, server.auth) ||
            (hadStoredTools && server.cachedTools.length === 0))
        ) {
          resetIds.add(server.id);
        }
        const toolsChanged = isMissingStorageValue(previousValue)
          ? previous === undefined ||
            !cachedToolValueEqual(previous.cachedTools, boundedTools) ||
            (source === 'inline' && boundedTools.length > 0) ||
            (source === 'legacy' && hadStoredTools && server.cachedTools.length === 0) ||
            (source === 'legacy' && resetIds.has(server.id) && boundedTools.length > 0)
          : !cachedToolValueEqual(previousValue, boundedTools);
        if (toolsChanged) {
          if (source === 'legacy') {
            migratedLegacyIds.add(server.id);
          }
          mutations.push({
            key: remoteMcpToolsItemStoreKey(account, server.id),
            previous: previousValue,
            value: boundedTools,
          });
        }
      }
      const removedServers = store.servers.filter(server => !nextIds.has(server.id));
      const removedIds = removedServers.map(server => server.id);
      for (const previous of removedServers) {
        const previousValue = snapshot.perServerValues.get(previous.id);
        if (!isMissingStorageValue(previousValue)) {
          mutations.push({
            key: remoteMcpToolsItemStoreKey(account, previous.id),
            previous: previousValue,
            remove: true,
          });
        }
      }
      let { legacyTools, legacyToolsPresent, legacyToolsValue } = snapshot;
      const legacyPruneCandidates = new Set<string>([
        ...removedIds,
        ...resetIds,
        ...migratedLegacyIds,
      ]);
      if (!snapshot.legacyToolsLoaded && legacyPruneCandidates.size > 0) {
        legacyToolsValue = await storageArea.getItem(legacyToolsKey);
        if (accountScopeGeneration() !== generation) {
          return { status: 'superseded' };
        }
        legacyToolsPresent = !isMissingStorageValue(legacyToolsValue);
        legacyTools = legacyToolsPresent ? parseSplitTools(legacyToolsValue) : undefined;
      }
      if (legacyToolsPresent && legacyTools !== undefined) {
        const legacyPrunedIds = [...legacyPruneCandidates].filter(id =>
          Object.hasOwn(legacyTools, id)
        );
        if (legacyPrunedIds.length > 0) {
          const remainingTools = { ...legacyTools };
          for (const id of legacyPrunedIds) {
            delete remainingTools[id];
          }
          if (Object.keys(remainingTools).length === 0) {
            mutations.push({
              key: legacyToolsKey,
              previous: legacyToolsValue,
              remove: true,
            });
          } else {
            mutations.push({
              key: legacyToolsKey,
              previous: legacyToolsValue,
              value: { tools: remainingTools },
            });
          }
        }
      }
      if (mutations.length > 0) {
        await applyToolMutations(storageArea, mutations);
        if (accountScopeGeneration() !== generation) {
          await restoreToolMutations(storageArea, mutations);
          return { status: 'superseded' };
        }
        try {
          await storageArea.setItem(serverKey, toStoredServerStore(normalizedNext));
        } catch (error) {
          await restoreToolMutations(storageArea, mutations);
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
  const account = accountScope();
  const key = scopedStoreKey(REMOTE_MCP_STORAGE_KEY);
  const legacyToolsKey = scopedStoreKey(REMOTE_MCP_TOOLS_STORAGE_KEY);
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
    const toolMutations: ToolMutation[] = [];
    if (changedFromOtherAuth) {
      const itemKey = remoteMcpToolsItemStoreKey(account, serverId);
      const perServerValue = await storageArea.getItem(itemKey);
      if (accountScopeGeneration() !== generation) {
        return { status: 'superseded' };
      }
      if (!isMissingStorageValue(perServerValue)) {
        toolMutations.push({ key: itemKey, previous: perServerValue, remove: true });
      }
      const legacyToolsValue = await storageArea.getItem(legacyToolsKey);
      if (accountScopeGeneration() !== generation) {
        return { status: 'superseded' };
      }
      if (!isMissingStorageValue(legacyToolsValue)) {
        const existingTools = parseSplitTools(legacyToolsValue);
        if (Object.hasOwn(existingTools, serverId)) {
          const remainingTools = { ...existingTools };
          delete remainingTools[serverId];
          if (Object.keys(remainingTools).length === 0) {
            toolMutations.push({
              key: legacyToolsKey,
              previous: legacyToolsValue,
              remove: true,
            });
          } else {
            toolMutations.push({
              key: legacyToolsKey,
              previous: legacyToolsValue,
              value: { tools: remainingTools },
            });
          }
        }
      }
      if (toolMutations.length > 0) {
        await applyToolMutations(storageArea, toolMutations);
        if (accountScopeGeneration() !== generation) {
          await restoreToolMutations(storageArea, toolMutations);
          return { status: 'superseded' };
        }
      }
    }
    if (accountScopeGeneration() !== generation) {
      await restoreToolMutations(storageArea, toolMutations);
      return { status: 'superseded' };
    }
    try {
      await storageArea.setItem(key, { servers });
    } catch (error) {
      await restoreToolMutations(storageArea, toolMutations);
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
    await storageArea.setItem(key, { servers });
    storeMutationVersion += 1;
    if (accountScopeGeneration() !== generation) {
      return { status: 'superseded' };
    }
    return { result: undefined, status: 'applied' };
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
