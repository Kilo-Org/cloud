/* eslint-disable max-lines -- the cold-start restore, allowlist, takeover and cleanup lifecycle keep their shared scope and identity-tracking state together */
import { hashKey, type Query, type QueryClient } from '@tanstack/react-query';
import { createAsyncStoragePersister } from '@tanstack/query-async-storage-persister';
import {
  type AsyncStorage,
  type PersistedClient,
  type Persister,
  persistQueryClientRestore,
} from '@tanstack/react-query-persist-client';
import { z } from 'zod';

import { buildAgentSessionListInput } from '@/lib/agent-session-input';
import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { readStoredValueWithRetry } from '@/lib/auth/secure-store-read';
import { isSignOutActive, setSignOutActive } from '@/lib/auth/sign-out-state';
import { isForceStateHoldingReadCache } from '@/lib/force-state-fixture';
import {
  READ_CACHE_SCOPE_PREFIX,
  readCacheScope,
  readCacheUserScopePrefix,
} from '@/lib/persist/cache-scope';
import * as encryptedKv from '@/lib/persist/encrypted-kv';
import { ACTIVE_USER_ID_KEY } from '@/lib/storage-keys';
import { exceedsUtf8ByteLimit, utf8ByteLength } from '@/lib/utf8-utils';

/**
 * Encrypted read cache over the SQLCipher KV store (DEC-01).
 *
 * Per user per schema version (scope `cache:<userId>:<SCHEMA_VERSION>`), a
 * manifest under `read-cache` describes each persisted query entry stored
 * under `read-cache:q:<queryHash>`. Only allowlisted, successful tRPC queries
 * are dehydrated into the cache; every other query shape (including flat
 * application keys) is denied without throwing. Each throttled save writes
 * only changed queries and the manifest together, bounded to 2 MB of UTF-8
 * across manifest and entries (oversized individual queries are dropped and
 * combined overflow evicts the oldest entries), fenced on the auth epoch and
 * the cached authoritative user id captured at persister creation, and expires
 * after 24 h. A legacy single-blob value under `read-cache` still restores.
 */

// Scope derivation and the schema-version constant live in a module with no
// native dependency, so the briefing surfaces (and anything else that keys its
// own persisted records into this scope) never pull the SQLCipher store into
// their import graph. Re-exported here: the existing callers import them from
// this module.
export {
  readCacheScope,
  readCacheUserScopePrefix,
  SCHEMA_VERSION,
} from '@/lib/persist/cache-scope';

export const READ_CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const READ_CACHE_MAX_BYTES = 2 * 1024 * 1024;

const READ_CACHE_KEY = 'read-cache';

/**
 * The longest the cold-start identity-hint lookup waits for SecureStore before
 * ownership is treated as unresolved. A keychain read that never settles must
 * not hold the cleanup chain or translation hydration and persistence forever.
 */
export const COLD_START_HINT_TIMEOUT_MS = 2000;

// Memoized briefing payload decisions, one WeakMap per validator so a payload
// reference accepted by one schema cannot alias another validator's result.
// WeakMap keys never retain a GC-eligible payload.
let personalBriefingListCache = new WeakMap<object, boolean>();
let personalBriefingReportCache = new WeakMap<object, boolean>();
let personalBriefingPreferencesCache = new WeakMap<object, boolean>();

// Test-only: resets the cold-start restore state and the shared sign-out flag
// so a test can drive each lifecycle from a clean module (the same pattern as
// `resetEncryptedKvOpenForTests` in encrypted-kv.ts).
export function resetReadCacheForTests(): void {
  coldStartGeneration = 0;
  coldStartRestoredScope = null;
  coldStartHint = { kind: 'none' };
  activeReadCacheUserId = null;
  personalBriefingListCache = new WeakMap<object, boolean>();
  personalBriefingReportCache = new WeakMap<object, boolean>();
  personalBriefingPreferencesCache = new WeakMap<object, boolean>();
  setSignOutActive(false);
}

// ── Allowlist ──────────────────────────────────────────────────────────────

// The exact tRPC query key for `user.getMe` (path segment array plus the
// `{ type: 'query' }` meta), as built by the `@trpc/tanstack-react-query`
// proxy that `useCurrentUserId` consumes. The publication fence and sign-out
// read the authoritative user id from this key without a React context.
const GET_ME_QUERY_KEY: readonly unknown[] = [['user', 'getMe'], { type: 'query' }];

type QueryCacheReader = { getQueryData?: QueryClient['getQueryData'] };

const cachedUserSchema = z.object({ id: z.string().min(1) });

/** Authoritative user id from the cached `user.getMe` result, or null. */
export function readCachedUserId(queryClient: QueryCacheReader): string | null {
  const data = queryClient.getQueryData?.(GET_ME_QUERY_KEY);
  const parsed = cachedUserSchema.safeParse(data);
  return parsed.success ? parsed.data.id : null;
}

const queryKeyMetaSchema = z.object({ input: z.unknown().optional() });
const plainObjectSchema = z.record(z.string(), z.unknown());

/** The `input` field of a tRPC query key's meta segment, when it is a plain object. */
function metaInput(meta: unknown): Record<string, unknown> | undefined {
  const parsedMeta = queryKeyMetaSchema.safeParse(meta);
  if (!parsedMeta.success) {
    return undefined;
  }
  const parsedInput = plainObjectSchema.safeParse(parsedMeta.data.input);
  return parsedInput.success ? parsedInput.data : undefined;
}

type AllowedProcedure = {
  path: string;
  isAllowedInput: (meta: unknown) => boolean;
  /**
   * Present only for a procedure whose payload can name an organization. Such
   * an entry persists the payloads this accepts and nothing else. The key rule
   * decides which scope an entry may hold at all; this rule decides which
   * content that scope may keep, because the key does not name the organization
   * of every row a result carries.
   */
  isAllowedPayload?: (data: unknown) => boolean;
};

/**
 * The exact default first-page input the app builds for the personal session
 * list (`buildAgentSessionListInput({ organizationId: null })`). The app's
 * list callers always pass the organization context, and personal context is
 * `null`, so the persisted snapshot must match this shape field for field.
 */
const DEFAULT_SESSION_LIST_INPUT = buildAgentSessionListInput({ organizationId: null });

// A list that names an organization is not cached at all: those rows are read
// from the server, which owns the access decision. The payload rule below reads
// the content a snapshot holds, and an empty page holds no report whose context
// could name the organization, so the key is the only place that can deny the
// organization scope itself. `organizationId` stays declared as absent-only
// because the callers pass it as `undefined` for the other scopes, and a strict
// object rejects an own key it does not declare.
const briefingListCacheInputSchema = z
  .object({
    scope: z.enum(['all', 'personal']).optional(),
    organizationId: z.undefined().optional(),
    currentOnly: z.boolean(),
    limit: z.union([z.literal(1), z.literal(30), z.literal(100)]),
    cursor: z.undefined().optional(),
  })
  .strict();
const briefingDetailCacheInputSchema = z.object({ reportId: z.string().min(1) }).strict();

// A briefing payload carries the context it belongs to, so its own shape says
// whether it holds organization data. Only a payload every part of which names
// no organization is restored: an organization snapshot is read from the
// server, which owns the access decision, and never painted from this cache.
const briefingContextPayloadSchema = z.object({ organizationId: z.string().nullable() });
const briefingContextRefPayloadSchema = z.object({ context: briefingContextPayloadSchema });
const briefingListPageSchema = z.object({ reports: z.array(briefingContextRefPayloadSchema) });
const briefingListPagesSchema = z.object({ pages: z.array(briefingListPageSchema) });
const briefingPreferencesPayloadSchema = z.object({
  contexts: z.array(briefingContextRefPayloadSchema),
});

function isPersonalBriefingPage(page: z.infer<typeof briefingListPageSchema>): boolean {
  return page.reports.every(report => report.context.organizationId === null);
}

function isPersonalBriefingListUncached(data: unknown): boolean {
  const pages = briefingListPagesSchema.safeParse(data);
  if (pages.success) {
    return pages.data.pages.every(isPersonalBriefingPage);
  }
  const page = briefingListPageSchema.safeParse(data);
  return page.success && isPersonalBriefingPage(page.data);
}

function isPersonalBriefingReportUncached(data: unknown): boolean {
  const parsed = briefingContextRefPayloadSchema.safeParse(data);
  return parsed.success && parsed.data.context.organizationId === null;
}

function isPersonalBriefingPreferencesUncached(data: unknown): boolean {
  const parsed = briefingPreferencesPayloadSchema.safeParse(data);
  return parsed.success && parsed.data.contexts.every(item => item.context.organizationId === null);
}

function isObjectValue(value: unknown): value is object {
  return value instanceof Object;
}

function memoizeObjectValidation(
  getCache: () => WeakMap<object, boolean>,
  validate: (data: unknown) => boolean
): (data: unknown) => boolean {
  return data => {
    if (!isObjectValue(data)) {
      return false;
    }
    const cache = getCache();
    const cached = cache.get(data);
    if (cached !== undefined) {
      return cached;
    }
    const result = validate(data);
    cache.set(data, result);
    return result;
  };
}

const isPersonalBriefingList = memoizeObjectValidation(
  () => personalBriefingListCache,
  isPersonalBriefingListUncached
);
const isPersonalBriefingReport = memoizeObjectValidation(
  () => personalBriefingReportCache,
  isPersonalBriefingReportUncached
);
const isPersonalBriefingPreferences = memoizeObjectValidation(
  () => personalBriefingPreferencesCache,
  isPersonalBriefingPreferencesUncached
);

// Initial allowlist. Verified against the mobile tRPC router
// (`packages/trpc/src/mobile.ts`) before coding.
const ALLOWED_PROCEDURES: readonly AllowedProcedure[] = [
  {
    path: 'agentBriefing.list',
    isAllowedInput: meta => briefingListCacheInputSchema.safeParse(metaInput(meta)).success,
    isAllowedPayload: isPersonalBriefingList,
  },
  {
    path: 'agentBriefing.get',
    isAllowedInput: meta => briefingDetailCacheInputSchema.safeParse(metaInput(meta)).success,
    isAllowedPayload: isPersonalBriefingReport,
  },
  {
    path: 'agentBriefing.preferences',
    isAllowedInput: () => true,
    isAllowedPayload: isPersonalBriefingPreferences,
  },
  {
    path: 'user.getMe',
    isAllowedInput: meta => metaInput(meta) === undefined,
  },
  {
    path: 'organizations.list',
    isAllowedInput: meta => metaInput(meta) === undefined,
  },
  {
    path: 'cliSessionsV2.recentRepositories',
    // Only personal-context inputs persist: an `organizationId` of `null` or
    // one that is omitted is admitted, and no other field is constrained.
    isAllowedInput: meta => {
      const input = metaInput(meta);
      if (input === undefined) {
        return true;
      }
      return input.organizationId == null;
    },
  },
  {
    path: 'cliSessionsV2.list',
    // Only the exact default first-page input persists: `null` and an omitted
    // organization are both personal context, and every other field must match
    // the default builder output. An organization, repository (`gitUrl`),
    // platform (`createdOnPlatform`), sort (`orderBy`), extra-field, or cursor
    // variant is denied, so the read cache holds at most one session-list
    // snapshot. The tRPC adapter strips `cursor`/`direction` from infinite
    // keys, so a later page shares this key — the loaded page count is
    // enforced separately in {@link shouldPersistReadCacheQuery}.
    //
    // Serialization drops `undefined` fields, so a restored key carries only
    // the fields the default builder set to a value. A missing field and an
    // `undefined` field are therefore the same input, and the comparison runs
    // field by field over the default instead of over the key count.
    isAllowedInput: meta => {
      const input = metaInput(meta);
      if (input === undefined) {
        return false;
      }
      const allowedFields = Object.keys(DEFAULT_SESSION_LIST_INPUT);
      return (
        Object.keys(input).every(field => allowedFields.includes(field)) &&
        Object.entries(DEFAULT_SESSION_LIST_INPUT).every(
          ([field, value]) => (input[field] ?? null) === (value ?? null)
        )
      );
    },
  },
];

/** The allowlist entry for this query path, or undefined. */
function allowedProcedureFor(queryKey: unknown): AllowedProcedure | undefined {
  if (!Array.isArray(queryKey) || queryKey.length < 2) {
    return undefined;
  }
  const segments = queryKey[0];
  if (!Array.isArray(segments) || segments.length === 0) {
    // Flat application keys (e.g. ['org-default-model', <id>]) and empty
    // paths are denied, never thrown on.
    return undefined;
  }
  const path = segments.join('.');
  return ALLOWED_PROCEDURES.find(procedure => procedure.path === path);
}

/** The allowlist entry that admits this query key and its input, or undefined. */
function admittedProcedure(queryKey: unknown): AllowedProcedure | undefined {
  const allowed = allowedProcedureFor(queryKey);
  if (!allowed || !Array.isArray(queryKey)) {
    return undefined;
  }
  return allowed.isAllowedInput(queryKey[1]) ? allowed : undefined;
}

/**
 * True when a query key is an allowlisted tRPC shape. The exact-path allowlist
 * is the only filter: every other path — transcript pages, patches, diffs,
 * tokens and secrets — is denied because it is not on the list.
 */
export function isReadCacheAllowedKey(queryKey: unknown): boolean {
  return admittedProcedure(queryKey) !== undefined;
}

/**
 * True when the payload holds no more than the first page. The tRPC adapter
 * strips `cursor`/`direction` from infinite-query keys, so every loaded page
 * shares the same key and only the loaded data can prove the snapshot is the
 * first page.
 */
function holdsFirstPageOnly(queryKey: unknown, data: unknown): boolean {
  // The allowlist guarantees an array key with a meta segment.
  const meta = (queryKey as readonly unknown[])[1] as { type?: unknown } | null | undefined;
  if (meta?.type !== 'infinite') {
    return true;
  }
  const page = data as { pageParams?: unknown[] } | undefined;
  return (page?.pageParams?.length ?? 1) <= 1;
}

/** True when the snapshot passes the entry's payload rule and holds the first page only. */
function snapshotAllowed(
  lookup: (queryKey: unknown) => AllowedProcedure | undefined,
  queryKey: unknown,
  state: { status: string; data: unknown }
): boolean {
  if (state.status !== 'success') {
    return false;
  }
  const allowed = lookup(queryKey);
  return (
    allowed !== undefined &&
    (allowed.isAllowedPayload === undefined || allowed.isAllowedPayload(state.data)) &&
    holdsFirstPageOnly(queryKey, state.data)
  );
}

/**
 * True when a snapshot of this query may enter — or leave — the persisted
 * cache: an allowlisted key whose input and payload the entry accepts, holding
 * the first page only. The restore applies the same rule, so a stored entry the
 * write path would not keep never hydrates.
 */
function isPersistableSnapshot(
  queryKey: unknown,
  state: { status: string; data: unknown }
): boolean {
  return snapshotAllowed(admittedProcedure, queryKey, state);
}

/** Persist only successful queries whose snapshot this build restores. */
export function shouldPersistReadCacheQuery(query: Query): boolean {
  return isPersistableSnapshot(query.queryKey, query.state);
}

// ── Persister ──────────────────────────────────────────────────────────────

const READ_CACHE_MANIFEST_FORMAT = 'read-cache-manifest-v1';
const READ_CACHE_ENTRY_KEY_PREFIX = 'read-cache:q:';

type PersistedQuery = PersistedClient['clientState']['queries'][number];

type PersistedQueryMeta = {
  dataUpdatedAt: number;
  dataUpdateCount: number;
  status: string;
  isInvalidated: boolean;
  bytes: number;
};

type ReadCacheManifest = {
  format: typeof READ_CACHE_MANIFEST_FORMAT;
  timestamp: number;
  buster: string;
  queries: Record<string, PersistedQueryMeta>;
};

type CandidateEntry = {
  hash: string;
  query: PersistedQuery;
  meta: PersistedQueryMeta;
  serialized: string | undefined;
  changed: boolean;
};

type QuerySnapshotMeta = Omit<PersistedQueryMeta, 'bytes'>;

type RejectedQueryEntry =
  | {
      reason: 'oversized';
      data: unknown;
      meta: QuerySnapshotMeta;
    }
  | {
      reason: 'evicted';
      data: unknown;
      meta: PersistedQueryMeta;
    };

function snapshotMeta(state: {
  dataUpdatedAt: number;
  dataUpdateCount: number;
  status: string;
  isInvalidated: boolean;
}): QuerySnapshotMeta {
  return {
    dataUpdatedAt: state.dataUpdatedAt,
    dataUpdateCount: state.dataUpdateCount,
    status: state.status,
    isInvalidated: state.isInvalidated,
  };
}

function sameSnapshot(
  previous: { data: unknown; meta: QuerySnapshotMeta },
  state: {
    data: unknown;
    dataUpdatedAt: number;
    dataUpdateCount: number;
    status: string;
    isInvalidated: boolean;
  }
): boolean {
  return (
    Object.is(previous.data, state.data) &&
    previous.meta.dataUpdatedAt === state.dataUpdatedAt &&
    previous.meta.dataUpdateCount === state.dataUpdateCount &&
    previous.meta.status === state.status &&
    previous.meta.isInvalidated === state.isInvalidated
  );
}

const GET_ME_QUERY_HASH = hashKey(GET_ME_QUERY_KEY);

function entryKeyForQueryHash(queryHash: string): string {
  return `${READ_CACHE_ENTRY_KEY_PREFIX}${queryHash}`;
}

/**
 * Serialize one query entry within the per-entry byte budget. Returns null
 * when serialization throws or the entry exceeds the limit, so the caller can
 * reject that entry without failing the whole save.
 */
function serializeEntry(query: PersistedQuery): string | null {
  try {
    const serialized = JSON.stringify(query);
    if (!serialized || exceedsUtf8ByteLimit(serialized, READ_CACHE_MAX_BYTES)) {
      return null;
    }
    return serialized;
  } catch {
    return null;
  }
}

const persistedQueryMetaSchema = z.object({
  dataUpdatedAt: z.number(),
  dataUpdateCount: z.number(),
  status: z.string(),
  isInvalidated: z.boolean(),
  bytes: z.number(),
});

const readCacheManifestSchema = z.object({
  format: z.literal(READ_CACHE_MANIFEST_FORMAT),
  timestamp: z.number(),
  buster: z.string(),
  queries: z.record(z.string().min(1), persistedQueryMetaSchema),
});

const legacyPersistedClientShapeSchema = z.looseObject({
  timestamp: z.number(),
  buster: z.string(),
  clientState: z.looseObject({
    mutations: z.array(z.unknown()),
    queries: z.array(z.unknown()),
  }),
});

const persistedQueryShapeSchema = z.looseObject({
  queryHash: z.string(),
  queryKey: z.array(z.unknown()),
  state: z.looseObject({ status: z.string() }),
});

// The library's restore consumes the full dehydrated shapes; these schemas
// validate the fields the cache layout owns and forward the rest untouched.
const legacyPersistedClientSchema = z.custom<PersistedClient>(
  value => legacyPersistedClientShapeSchema.safeParse(value).success
);

const persistedQuerySchema = z.custom<PersistedQuery>(
  value => persistedQueryShapeSchema.safeParse(value).success
);

function parseManifest(raw: string | null): ReadCacheManifest | null {
  if (raw === null) {
    return null;
  }
  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const result = readCacheManifestSchema.safeParse(parsed);
  return result.success ? result.data : null;
}

function parseLegacyPersistedClient(raw: string): PersistedClient | null {
  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const result = legacyPersistedClientSchema.safeParse(parsed);
  return result.success ? result.data : null;
}

function parsePersistedQuery(serialized: string, expectedHash: string): PersistedQuery | null {
  let parsed = null;
  try {
    parsed = JSON.parse(serialized);
  } catch {
    return null;
  }
  const result = persistedQuerySchema.safeParse(parsed);
  if (!result.success || result.data.queryHash !== expectedHash) {
    return null;
  }
  return result.data;
}

type SerializedReadCacheManifest = { json: string; bytes: number };

function buildReadCacheManifest(
  client: PersistedClient,
  entries: readonly CandidateEntry[]
): SerializedReadCacheManifest {
  const queries: Record<string, PersistedQueryMeta> = {};
  for (const entry of entries) {
    queries[entry.hash] = entry.meta;
  }
  const manifest: ReadCacheManifest = {
    format: READ_CACHE_MANIFEST_FORMAT,
    timestamp: client.timestamp,
    buster: client.buster,
    queries,
  };
  const json = JSON.stringify(manifest);
  return { json, bytes: utf8ByteLength(json) };
}

function oldestEntryFirst(a: CandidateEntry, b: CandidateEntry): number {
  const age = a.meta.dataUpdatedAt - b.meta.dataUpdatedAt;
  if (age !== 0) {
    return age;
  }
  if (a.hash < b.hash) {
    return -1;
  }
  return a.hash > b.hash ? 1 : 0;
}

type ReadCachePersisterOptions = {
  queryClient: QueryClient;
  userId: string;
  epoch: number;
};

/**
 * Creates a `Persister` bound to one user's scope. The epoch and the cached
 * authoritative user id are captured at creation; a mismatch at write time
 * skips the write, so a throttled save from a torn-down persister can never
 * land in the previous account's scope.
 */
export function createReadCachePersister(options: ReadCachePersisterOptions): Persister {
  const { queryClient, userId, epoch } = options;
  const scope = readCacheScope(userId);

  // Publication fence: every sign-in and sign-out bumps the epoch, and the
  // authoritative user id comes from the live getMe query, so an epoch or
  // user mismatch at write time means the session changed after creation.
  // The shared sign-out flag (`@/lib/auth/sign-out-state`, the same one the
  // auth context exposes as `isSigningOut`) is flipped synchronously at the
  // start of sign-out, so a write is also refused while teardown is still
  // clearing scopes — even from a persister created at the current epoch while
  // the old user id is cached.
  // A dev-only forced data state (`force-state-fixture.ts`) holds every write
  // until the app restarts, so the cache keeps the snapshot from before it.
  const isPublicationAllowed = (): boolean =>
    !isSignOutActive() &&
    isCurrentAuthEpoch(epoch) &&
    readCachedUserId(queryClient) === userId &&
    !(__DEV__ && isForceStateHoldingReadCache());

  // `lastPersisted` keys only the queries this persister instance actually
  // wrote (so their live `data` references are comparable with `Object.is`).
  // `knownEntryHashes` also carries hashes read from an existing manifest on
  // the first save, so queries removed or pruned while the app was closed have
  // their entry rows removed too. `rejectedQueries` remembers the queries that
  // were dropped as oversized or evicted by the budget, so unchanged rejected
  // queries do not pay the serialization cost on every throttled save.
  let manifestLoaded = false;
  let knownEntryHashes = new Set<string>();
  const lastPersisted = new Map<string, { data: unknown; meta: PersistedQueryMeta }>();
  let rejectedQueries = new Map<string, RejectedQueryEntry>();

  const clearPersistedTracking = (): void => {
    manifestLoaded = false;
    knownEntryHashes = new Set<string>();
    lastPersisted.clear();
    rejectedQueries.clear();
  };

  const loadManifestOnFirstSave = async (manifestKey: string): Promise<boolean> => {
    if (manifestLoaded) {
      return true;
    }
    let raw: string | null = null;
    try {
      raw = await encryptedKv.getItem(scope, manifestKey);
    } catch {
      // Leave the manifest unloaded so the next save retries instead of
      // treating a transient read failure as an empty manifest and orphaning
      // the entry rows the existing manifest still references.
      return false;
    }
    const previous = parseManifest(raw);
    const parsedHashes = previous ? new Set(Object.keys(previous.queries)) : new Set<string>();
    try {
      // Sweep prefixed entry rows the loaded manifest does not reference. This
      // removes rows left behind by an earlier crash, a corrupt or legacy
      // manifest that could not name its entries, or stale deletions that did
      // not finish before the manifest was replaced. The prefix-bounded range
      // query skips unrelated rows in the shared scope.
      const entryKeys = await encryptedKv.listKeysByPrefix(scope, READ_CACHE_ENTRY_KEY_PREFIX);
      const orphanKeys = entryKeys.filter(
        key => !parsedHashes.has(key.slice(READ_CACHE_ENTRY_KEY_PREFIX.length))
      );
      if (orphanKeys.length > 0) {
        // The sweep is destructive and the read yielded: a fence failure
        // means teardown or an auth epoch change raced the reads, so leave the
        // manifest unloaded and do not touch rows a newer persister may own.
        if (!isPublicationAllowed()) {
          return false;
        }
        await encryptedKv.removeItems(scope, orphanKeys);
      }
    } catch {
      return false;
    }
    knownEntryHashes = parsedHashes;
    manifestLoaded = true;
    return true;
  };

  const writeSnapshot = async (manifestKey: string, client: PersistedClient): Promise<void> => {
    const previousHashes = knownEntryHashes;
    const candidates = new Map<string, CandidateEntry>();
    const droppedHashes = new Set<string>();
    const nextRejected = new Map<string, RejectedQueryEntry>();

    const collectCandidate = (query: PersistedQuery): void => {
      const { queryHash } = query;
      if (queryHash.length === 0) {
        return;
      }
      const { state } = query;
      const previous = lastPersisted.get(queryHash);
      if (previous && sameSnapshot(previous, state)) {
        candidates.set(queryHash, {
          hash: queryHash,
          query,
          meta: previous.meta,
          serialized: undefined,
          changed: false,
        });
        return;
      }
      const previouslyRejected = rejectedQueries.get(queryHash);
      if (previouslyRejected && sameSnapshot(previouslyRejected, state)) {
        if (previouslyRejected.reason === 'oversized') {
          nextRejected.set(queryHash, previouslyRejected);
          return;
        }
        // Re-admit an unchanged evicted query with its known byte size so the
        // budget can reconsider it without re-serializing; it is serialized
        // below only if it survives eviction.
        candidates.set(queryHash, {
          hash: queryHash,
          query,
          meta: previouslyRejected.meta,
          serialized: undefined,
          changed: true,
        });
        return;
      }

      // Serialization happens only here, on a throttled save, and only for a
      // query that changed since the last save.
      const serialized = serializeEntry(query);
      if (serialized === null) {
        // One oversized query is dropped on its own; the rest of the cache
        // stays intact and the query's previous entry is removed below.
        droppedHashes.add(queryHash);
        nextRejected.set(queryHash, {
          reason: 'oversized',
          data: state.data,
          meta: snapshotMeta(state),
        });
        return;
      }
      candidates.set(queryHash, {
        hash: queryHash,
        query,
        meta: {
          ...snapshotMeta(state),
          bytes: utf8ByteLength(serialized),
        },
        serialized,
        changed: true,
      });
    };
    for (const query of client.clientState.queries) {
      collectCandidate(query);
    }

    let kept = [...candidates.values()];
    const enforceBudget = (): SerializedReadCacheManifest => {
      let current = buildReadCacheManifest(client, kept);
      let entryBytes = kept.reduce((sum, entry) => sum + entry.meta.bytes, 0);
      while (kept.length > 0 && current.bytes + entryBytes > READ_CACHE_MAX_BYTES) {
        // Evict the oldest non-identity query first; user.getMe is preserved
        // while it fits, and evicted only when nothing else can make room.
        const nonIdentity = kept.filter(entry => entry.hash !== GET_ME_QUERY_HASH);
        const pool = nonIdentity.length > 0 ? nonIdentity : kept;
        const victim = [...pool].sort(oldestEntryFirst)[0];
        if (!victim) {
          break;
        }
        kept = kept.filter(entry => entry !== victim);
        entryBytes -= victim.meta.bytes;
        current = buildReadCacheManifest(client, kept);
      }
      return current;
    };
    let manifest = enforceBudget();

    // Re-admitted evicted queries were budgeted without re-serializing; once
    // they survive, serialize them through the same bounded serializer as
    // changed queries and verify their actual size before touching storage. A
    // non-snapshot field can change the serialized size or throw while the
    // shared snapshot fields still compare equal.
    const droppedReAdmitted = new Set<CandidateEntry>();
    for (const entry of kept) {
      if (entry.changed && entry.serialized === undefined) {
        const serialized = serializeEntry(entry.query);
        if (serialized === null) {
          droppedReAdmitted.add(entry);
          droppedHashes.add(entry.hash);
          nextRejected.set(entry.hash, {
            reason: 'oversized',
            data: entry.query.state.data,
            meta: snapshotMeta(entry.query.state),
          });
        } else {
          entry.serialized = serialized;
          entry.meta = { ...entry.meta, bytes: utf8ByteLength(serialized) };
        }
      }
    }
    if (droppedReAdmitted.size > 0) {
      kept = kept.filter(entry => !droppedReAdmitted.has(entry));
    }
    manifest = enforceBudget();

    const keptHashes = new Set(kept.map(entry => entry.hash));
    for (const entry of candidates.values()) {
      if (!keptHashes.has(entry.hash) && !nextRejected.has(entry.hash)) {
        nextRejected.set(entry.hash, {
          reason: 'evicted',
          data: entry.query.state.data,
          meta: entry.meta,
        });
      }
    }
    const keysToRemove = new Set<string>();
    for (const hash of previousHashes) {
      if (!keptHashes.has(hash)) {
        keysToRemove.add(entryKeyForQueryHash(hash));
      }
    }
    for (const hash of droppedHashes) {
      if (!keptHashes.has(hash)) {
        keysToRemove.add(entryKeyForQueryHash(hash));
      }
    }

    if (kept.length === 0) {
      // Nothing fits: remove the manifest and every stale entry key so no
      // partial snapshot can be restored.
      await encryptedKv.removeItems(scope, [manifestKey, ...keysToRemove]);
      knownEntryHashes = new Set<string>();
      lastPersisted.clear();
      rejectedQueries = nextRejected;
      return;
    }

    // Delete stale entries before publishing the manifest that stops
    // referencing them: a crash in between leaves only unreferenced-missing
    // entries the next restore skips, never orphaned rows.
    if (keysToRemove.size > 0) {
      await encryptedKv.removeItems(scope, [...keysToRemove]);
      // Those rows are gone even if publishing below fails, so stop treating
      // them as persisted; a query that returns unchanged will be rewritten.
      for (const hash of lastPersisted.keys()) {
        if (!keptHashes.has(hash)) {
          lastPersisted.delete(hash);
        }
      }
      // The deletion yielded: if the fence moved, do not publish a snapshot
      // from a torn-down or superseded persister (or into a newer epoch).
      if (!isPublicationAllowed()) {
        return;
      }
    }
    const items = kept
      .filter(entry => entry.changed && entry.serialized !== undefined)
      .map(entry => ({
        k: entryKeyForQueryHash(entry.hash),
        value: entry.serialized as string,
      }));
    items.push({ k: manifestKey, value: manifest.json });
    await encryptedKv.setItems(scope, items);

    knownEntryHashes = keptHashes;
    lastPersisted.clear();
    for (const entry of kept) {
      lastPersisted.set(entry.hash, {
        data: entry.query.state.data,
        meta: entry.meta,
      });
    }
    rejectedQueries = nextRejected;
  };

  const storage: AsyncStorage<PersistedClient> = {
    getItem: async manifestKey => {
      const raw = await encryptedKv.getItem(scope, manifestKey);
      if (raw === null) {
        return null;
      }
      const manifest = parseManifest(raw);
      if (manifest) {
        const hashes = Object.keys(manifest.queries);
        const entryKeys = hashes.map(hash => entryKeyForQueryHash(hash));
        if (Date.now() - manifest.timestamp > READ_CACHE_MAX_AGE_MS) {
          // A stale manifest is discarded with its referenced rows before any
          // entry is read, parsed, or validated.
          await (entryKeys.length > 0
            ? encryptedKv.removeItems(scope, [manifestKey, ...entryKeys])
            : encryptedKv.removeItem(scope, manifestKey));
          return null;
        }
        const entries =
          entryKeys.length > 0
            ? await encryptedKv.getItems(scope, entryKeys)
            : new Map<string, string>();
        const queries: PersistedQuery[] = [];
        for (const hash of hashes) {
          const serialized = entries.get(entryKeyForQueryHash(hash));
          if (serialized !== undefined) {
            const query = parsePersistedQuery(serialized, hash);
            if (query) {
              queries.push(query);
            }
          }
        }
        if (queries.length === 0) {
          await encryptedKv.removeItem(scope, manifestKey);
          return null;
        }
        return {
          timestamp: manifest.timestamp,
          buster: manifest.buster,
          clientState: { mutations: [], queries },
        };
      }
      const legacy = parseLegacyPersistedClient(raw);
      if (legacy) {
        return legacy;
      }
      // Match the legacy single-blob restore: a corrupt value rejects, so the
      // library runs `removeClient` and the cold-start restore stays best
      // effort without claiming the scope as restored.
      throw new Error('Corrupt read cache value');
    },
    setItem: async (manifestKey, client) => {
      // The fence also guards the storage write: the async-storage persister
      // throttles saves, so the actual write can happen after teardown.
      if (!isPublicationAllowed()) {
        return;
      }
      if (!manifestLoaded && !(await loadManifestOnFirstSave(manifestKey))) {
        return;
      }
      // Loading the manifest yielded: re-check the fence before writing so a
      // save cannot land after teardown or an auth epoch change.
      if (!isPublicationAllowed()) {
        return;
      }
      await writeSnapshot(manifestKey, client);
    },
    removeItem: async manifestKey => {
      let manifest: ReadCacheManifest | null = null;
      try {
        manifest = parseManifest(await encryptedKv.getItem(scope, manifestKey));
      } catch {
        manifest = null;
      }
      const entryKeys = new Set<string>();
      for (const hash of knownEntryHashes) {
        entryKeys.add(entryKeyForQueryHash(hash));
      }
      if (manifest) {
        for (const hash of Object.keys(manifest.queries)) {
          entryKeys.add(entryKeyForQueryHash(hash));
        }
      }
      try {
        // Sweep every prefixed row unconditionally: a valid manifest can still
        // coexist with orphans left by a prior crash or partial write.
        for (const key of await encryptedKv.listKeysByPrefix(scope, READ_CACHE_ENTRY_KEY_PREFIX)) {
          entryKeys.add(key);
        }
      } catch {
        // Best effort: the manifest and any referenced or tracked keys still go.
      }
      await (entryKeys.size > 0
        ? encryptedKv.removeItems(scope, [manifestKey, ...entryKeys])
        : encryptedKv.removeItem(scope, manifestKey));
      clearPersistedTracking();
    },
  };

  // The library's `persistClient` is the throttle itself. Identity
  // serialize/deserialize keeps that throttling in the library while each
  // `setItem` receives the live dehydrated client and writes only the queries
  // whose data reference or metadata changed. The library's option types are
  // string-shaped, so the live client values cross this boundary unchanged.
  const stringStorage: AsyncStorage = {
    getItem: async manifestKey => (await storage.getItem(manifestKey)) as never,
    setItem: async (manifestKey, serialized) => {
      await storage.setItem(manifestKey, serialized as never);
    },
    removeItem: async manifestKey => {
      await storage.removeItem(manifestKey);
    },
  };
  return createAsyncStoragePersister({
    storage: stringStorage,
    key: READ_CACHE_KEY,
    serialize: client => client as never,
    deserialize: serialized => serialized as never,
  });
}

// ── Cold-start restore ─────────────────────────────────────────────────────

export type ColdStartHintResolution =
  | { kind: 'resolved'; userId: string | null }
  | { kind: 'unresolved' };

export type ColdStartHintLookup =
  | { kind: 'none' }
  | { kind: 'resolved'; userId: string }
  | { kind: 'unresolved' }
  | { kind: 'pending'; promise: Promise<ColdStartHintResolution> };

type ColdStartHintControl = {
  taken: boolean;
  clearedAll: boolean;
  clearedUsers: Set<string>;
};

type ColdStartHintState =
  | { kind: 'none' }
  | { kind: 'resolved'; userId: string }
  | { kind: 'unresolved' }
  | {
      kind: 'pending';
      promise: Promise<ColdStartHintResolution>;
      control: ColdStartHintControl;
    };

let coldStartGeneration = 0;
let coldStartRestoredScope: string | null = null;
let coldStartHint: ColdStartHintState = { kind: 'none' };
let activeReadCacheUserId: string | null = null;

function clearResolvedColdStartHint(userId: string): void {
  if (coldStartHint.kind === 'resolved' && coldStartHint.userId === userId) {
    coldStartHint = { kind: 'none' };
  }
}

/**
 * Drops restored queries this build would not restore. A blob written by an
 * earlier build can hold an entry the current rule never hydrates, and a cold
 * start must not paint it once and fetch it after.
 */
function withoutUnrestorableQueries(persisted: PersistedClient): PersistedClient {
  const { queries } = persisted.clientState;
  const restorable = queries.filter(query => isPersistableSnapshot(query.queryKey, query.state));
  if (restorable.length === queries.length) {
    return persisted;
  }
  return { ...persisted, clientState: { ...persisted.clientState, queries: restorable } };
}

/**
 * Best-effort cold-start restore for the identity hint stored in
 * `ACTIVE_USER_ID_KEY`. Never blocks startup. A generation flag abandons the
 * restore once the authenticated mount takes over: a late restore no-ops —
 * including one whose KV read was still in flight at takeover, which never
 * hydrates — and never claims a scope, and the scope of a completed restore
 * is reported to the mount via {@link takeOverColdStartRestore}.
 */
export async function restorePersistedCacheOnColdStart(queryClient: QueryClient): Promise<void> {
  // The generation bump is synchronous so the authenticated mount can abandon
  // this restore immediately after scheduling it.
  coldStartGeneration += 1;
  const generation = coldStartGeneration;
  // Capture the epoch before the first stored-value read: a sign-in or sign-out
  // that lands while the hint read or the KV read is in flight fences the
  // whole restore, so it can never hydrate (or claim a scope) after the auth
  // epoch moved — including after a logout that cleared the query client.
  const epoch = currentAuthEpoch();
  // Preserve the identity hint lookup across takeover: if the authenticated
  // mount takes over while the SecureStore read is still pending, it must
  // still wait for this lookup to resolve ownership before allowing shared
  // translation hydration or publishing the new account.
  const pendingControl: ColdStartHintControl = {
    taken: false,
    clearedAll: false,
    clearedUsers: new Set<string>(),
  };
  const hintPromise = (async (): Promise<ColdStartHintResolution> => {
    const { promise: timeout, resolve: resolveTimeout } = Promise.withResolvers<'timeout'>();
    const timeoutId = setTimeout(() => {
      resolveTimeout('timeout');
    }, COLD_START_HINT_TIMEOUT_MS);
    try {
      // The identity hint read is retried on a transient keychain rejection: a
      // rejected read must not abandon the restore, or the profile's cached
      // identity is never hydrated and the first foreground refetch has nothing
      // to render. The wait is also bounded: a keychain read that never settles
      // reports unresolved ownership instead of holding startup, hydration,
      // or the account-switch cleanup chain indefinitely.
      const readResult = await Promise.race([
        readStoredValueWithRetry(ACTIVE_USER_ID_KEY).then(userId => ({
          kind: 'read' as const,
          userId,
        })),
        timeout.then(() => ({ kind: 'timeout' as const })),
      ]);
      if (readResult.kind === 'timeout') {
        if (coldStartHint.kind === 'pending' && coldStartHint.control === pendingControl) {
          coldStartHint = pendingControl.taken ? { kind: 'none' } : { kind: 'unresolved' };
        }
        return { kind: 'unresolved' };
      }
      const resolvedHintUserId = readResult.userId;
      if (
        !resolvedHintUserId ||
        !isCurrentAuthEpoch(epoch) ||
        pendingControl.clearedAll ||
        pendingControl.clearedUsers.has(resolvedHintUserId)
      ) {
        if (coldStartHint.kind === 'pending' && coldStartHint.control === pendingControl) {
          coldStartHint = { kind: 'none' };
        }
        return { kind: 'resolved', userId: null };
      }
      if (coldStartHint.kind === 'pending' && coldStartHint.control === pendingControl) {
        coldStartHint = pendingControl.taken
          ? { kind: 'none' }
          : { kind: 'resolved', userId: resolvedHintUserId };
      }
      return { kind: 'resolved', userId: resolvedHintUserId };
    } catch {
      if (coldStartHint.kind === 'pending' && coldStartHint.control === pendingControl) {
        coldStartHint = pendingControl.taken ? { kind: 'none' } : { kind: 'unresolved' };
      }
      return { kind: 'unresolved' };
    } finally {
      clearTimeout(timeoutId);
    }
  })();
  coldStartHint = { kind: 'pending', promise: hintPromise, control: pendingControl };
  let hintUserId: string | null = null;
  let completed = false;
  try {
    const hintResolution = await hintPromise;
    const resolvedHintUserId = hintResolution.kind === 'resolved' ? hintResolution.userId : null;
    hintUserId = resolvedHintUserId;
    if (generation !== coldStartGeneration || !resolvedHintUserId || !isCurrentAuthEpoch(epoch)) {
      return;
    }
    const persister = createReadCachePersister({
      queryClient,
      userId: resolvedHintUserId,
      epoch,
    });
    if (generation !== coldStartGeneration || !isCurrentAuthEpoch(epoch)) {
      return;
    }
    // The mount bumps the generation when it takes over, and
    // `persistQueryClientRestore` hydrates internally without a hook, so the
    // fence lives in a wrapped `restoreClient`: it reports no blob (and the
    // library therefore does nothing) whenever the generation moved or the
    // auth epoch changed while the KV read was in flight. A late restore can
    // never hydrate after the authoritative identity has taken over or a
    // sign-in/sign-out has moved the epoch.
    const restoredAt = new Map<string, number>();
    const fencedPersister: Persister = {
      ...persister,
      restoreClient: async () => {
        const stored = await persister.restoreClient();
        if (generation !== coldStartGeneration || !isCurrentAuthEpoch(epoch) || !stored) {
          return undefined;
        }
        const restored = withoutUnrestorableQueries(stored);
        for (const { queryHash, state } of restored.clientState.queries) {
          restoredAt.set(queryHash, state.dataUpdatedAt);
        }
        return restored;
      },
    };
    // No `buster`: the scope segment already carries the schema version, so a
    // blob written by an older schema lives in another scope and is never read.
    await persistQueryClientRestore({
      queryClient,
      persister: fencedPersister,
      maxAge: READ_CACHE_MAX_AGE_MS,
    });
    if (generation !== coldStartGeneration || !isCurrentAuthEpoch(epoch)) {
      // The mount took over, or the auth epoch changed, while the restore was
      // in flight: the late restore is abandoned and must not claim a scope.
      // The library hydrates after the fence above answered, so what it wrote
      // goes too; a query fetched since carries a newer time and stays.
      queryClient.removeQueries({
        predicate: query => restoredAt.get(query.queryHash) === query.state.dataUpdatedAt,
      });
      return;
    }
    coldStartRestoredScope = readCacheScope(resolvedHintUserId);
    completed = true;
  } catch {
    // Best effort: a failed or interrupted restore never blocks startup.
  } finally {
    if (!completed && generation === coldStartGeneration && hintUserId !== null) {
      // Every abandonment after the hint resolved (auth-epoch move, takeover,
      // or a failed restore) drops it; the auth transition owns the departing
      // account's cleanup, and a stale hint must not make the next mount clear
      // the new account's data.
      clearResolvedColdStartHint(hintUserId);
    }
  }
}

/**
 * Marks the authenticated mount as the cache owner: any still-pending cold-
 * start restore is abandoned, and the scope a completed restore hydrated is
 * returned (and cleared from the module) for identity comparison.
 */
export function takeOverColdStartRestore(): string | null {
  coldStartGeneration += 1;
  const scope = coldStartRestoredScope;
  coldStartRestoredScope = null;
  return scope;
}

/**
 * Hands over the cold-start identity hint lookup to the authenticated mount.
 * Returns a resolved user id when the SecureStore read already settled, a
 * pending lookup promise when the SecureStore read is still in flight at
 * takeover, `{ kind: 'unresolved' }` when the lookup timed out or failed, or
 * `{ kind: 'none' }` when no lookup is active or it was already claimed.
 */
export function takeOverColdStartHint(): ColdStartHintLookup {
  if (coldStartHint.kind === 'none') {
    return { kind: 'none' };
  }
  if (coldStartHint.kind === 'resolved') {
    const { userId } = coldStartHint;
    coldStartHint = { kind: 'none' };
    return { kind: 'resolved', userId };
  }
  if (coldStartHint.kind === 'unresolved') {
    coldStartHint = { kind: 'none' };
    return { kind: 'unresolved' };
  }
  if (coldStartHint.control.taken) {
    return { kind: 'none' };
  }
  coldStartHint.control.taken = true;
  return { kind: 'pending', promise: coldStartHint.promise };
}

/**
 * Records the account the authenticated mount is currently subscribing for and
 * returns the previously recorded account (or null when unchanged). Kept at
 * module scope so a remount does not forget which account's read cache and
 * translations still need clearing on a direct switch.
 */
export function recordActiveReadCacheUser(userId: string): string | null {
  const previous = activeReadCacheUserId;
  activeReadCacheUserId = userId;
  return previous;
}

// ── Sign-out cleanup ───────────────────────────────────────────────────────

/**
 * Removes every read-cache scope of the given user without touching the
 * identity tracking. Direct account switches clear the departing account's
 * scope through this: a queued cleanup for an account the mount has since
 * switched back to must not forget that account is active.
 */
export async function clearCacheScopeForAccount(knownUserId: string | null): Promise<void> {
  try {
    await encryptedKv.clearScopePrefix(
      knownUserId ? readCacheUserScopePrefix(knownUserId) : READ_CACHE_SCOPE_PREFIX
    );
  } catch {
    // Best effort: query and auth state reset still run after this returns.
  }
}

/**
 * Removes every read-cache scope of the signed-out user, or every `cache:`
 * scope when the identity is unknown — privacy wins over a warm start. The
 * user prefix ends in the scope separator, so it covers every schema version
 * (a bump would otherwise leave the previous version's blob on the device
 * forever) and matches neither another user's scope nor the `draft:` scopes.
 * Best effort: a storage failure is swallowed so a failed cleanup can never
 * abort sign-out; the stale blob only costs a future warm start.
 */
export async function clearCacheScopeForSignOut(knownUserId: string | null): Promise<void> {
  // The sign-out/sign-in cleanup owns the departing account's cleanup. Drop any
  // tracked identity for it so a later mount does not run a redundant late
  // cleanup that could wipe the incoming account's fresh translations.
  if (knownUserId === null || activeReadCacheUserId === knownUserId) {
    activeReadCacheUserId = null;
  }
  let hintCleared = false;
  if (coldStartHint.kind === 'pending') {
    if (knownUserId === null) {
      coldStartHint.control.clearedAll = true;
      coldStartHint = { kind: 'none' };
      hintCleared = true;
    } else {
      coldStartHint.control.clearedUsers.add(knownUserId);
    }
  } else if (
    coldStartHint.kind === 'resolved' &&
    (knownUserId === null || coldStartHint.userId === knownUserId)
  ) {
    coldStartHint = { kind: 'none' };
    hintCleared = true;
  } else if (coldStartHint.kind === 'unresolved' && knownUserId === null) {
    // Sign-out with no known identity clears every cache scope and the shared
    // translation cache, so the unresolved lookup no longer needs a follow-up.
    coldStartHint = { kind: 'none' };
    hintCleared = true;
  }
  const restoredScopeCleared =
    coldStartRestoredScope !== null &&
    (knownUserId === null ||
      coldStartRestoredScope.startsWith(readCacheUserScopePrefix(knownUserId)));
  if (restoredScopeCleared) {
    coldStartRestoredScope = null;
  }
  if (knownUserId === null || restoredScopeCleared || hintCleared) {
    // Abandon any restore still in flight for the cleared account so a late
    // result can never claim the scope this cleanup just removed.
    coldStartGeneration += 1;
  }
  await clearCacheScopeForAccount(knownUserId);
}
