/* eslint-disable max-lines -- the cold-start restore, allowlist, takeover and cleanup lifecycle keep their shared scope and identity-tracking state together */
import { type Query, type QueryClient } from '@tanstack/react-query';
import {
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
import { READ_CACHE_SCOPE_PREFIX, readCacheScope } from '@/lib/persist/cache-scope';
import * as encryptedKv from '@/lib/persist/encrypted-kv';
import { ACTIVE_USER_ID_KEY } from '@/lib/storage-keys';
import { utf8ByteLength } from '@/lib/utf8-utils';

/**
 * Encrypted read cache over the SQLCipher KV store (DEC-01).
 *
 * One scope per user per schema version (`cache:<userId>:<SCHEMA_VERSION>`)
 * holds a metadata row (`read-cache:meta`) plus one row per persisted query
 * (`read-cache:q:<queryHash>`). Only allowlisted, successful tRPC queries are
 * dehydrated into the cache; every other query shape (including flat
 * application keys) is denied without throwing. A save is fenced on the auth
 * epoch and the cached authoritative user id captured at persister creation,
 * writes only added or changed queries, and is bounded to 2 MB of UTF-8 JSON
 * across the metadata row and every active query row (an oversized cache is
 * removed without partial writes). The cache expires after 24 h.
 */

// Scope derivation and the schema-version constant live in a module with no
// native dependency, so the briefing surfaces (and anything else that keys its
// own persisted records into this scope) never pull the SQLCipher store into
// their import graph. Re-exported here: the existing callers import them from
// this module.
export { readCacheScope, SCHEMA_VERSION } from '@/lib/persist/cache-scope';

export const READ_CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const READ_CACHE_MAX_BYTES = 2 * 1024 * 1024;

const READ_CACHE_KEY = 'read-cache';
const READ_CACHE_META_KEY = 'read-cache:meta';
const READ_CACHE_QUERY_KEY_PREFIX = 'read-cache:q:';
// Matches the async-storage persister's default throttle window: the first
// save runs immediately and at most one coalesced trailing save follows per
// window.
const READ_CACHE_SAVE_THROTTLE_MS = 1000;

/**
 * The longest the cold-start identity-hint lookup waits for SecureStore before
 * ownership is treated as unresolved. A keychain read that never settles must
 * not hold the cleanup chain or translation hydration and persistence forever.
 */
export const COLD_START_HINT_TIMEOUT_MS = 2000;

// Test-only: resets the cold-start restore state and the shared sign-out flag
// so a test can drive each lifecycle from a clean module (the same pattern as
// `resetEncryptedKvOpenForTests` in encrypted-kv.ts).
export function resetReadCacheForTests(): void {
  coldStartGeneration = 0;
  coldStartRestoredScope = null;
  coldStartHint = { kind: 'none' };
  activeReadCacheUserId = null;
  scopePersistenceStates.clear();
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

function isPersonalBriefingList(data: unknown): boolean {
  const pages = briefingListPagesSchema.safeParse(data);
  if (pages.success) {
    return pages.data.pages.every(isPersonalBriefingPage);
  }
  const page = briefingListPageSchema.safeParse(data);
  return page.success && isPersonalBriefingPage(page.data);
}

function isPersonalBriefingReport(data: unknown): boolean {
  const parsed = briefingContextRefPayloadSchema.safeParse(data);
  return parsed.success && parsed.data.context.organizationId === null;
}

function isPersonalBriefingPreferences(data: unknown): boolean {
  const parsed = briefingPreferencesPayloadSchema.safeParse(data);
  return parsed.success && parsed.data.contexts.every(item => item.context.organizationId === null);
}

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

type ReadCachePersisterOptions = {
  queryClient: QueryClient;
  userId: string;
  epoch: number;
};

const readCacheMetaSchema = z.object({
  timestamp: z.number(),
  buster: z.string(),
  queryHashes: z.array(z.string()),
});

type ReadCacheMeta = z.infer<typeof readCacheMetaSchema>;

type PersistedQuery = PersistedClient['clientState']['queries'][number];
type PersistedQueryState = PersistedQuery['state'];

type TrackedQuery = {
  state: PersistedQueryState;
  rowBytes: number;
};

type PendingDeferred = {
  promise: Promise<undefined>;
  resolve: (value?: undefined) => void;
};

type ScopeBaseline =
  | { kind: 'unreconciled' }
  | {
      kind: 'reconciled';
      trackedQueries: Map<string, TrackedQuery>;
      storedQueryHashes: Set<string>;
      storedMetaQueryHashes: string[];
      storedBuster: string | undefined;
      hasStoredMeta: boolean;
    };

type ScopePersistenceState = {
  baseline: ScopeBaseline;
  queueTail: Promise<void> | undefined;
  queueToken: symbol | undefined;
  latestSubmittedSeq: number;
  clearVersion: number;
};

const scopePersistenceStates = new Map<string, ScopePersistenceState>();

function getScopePersistenceState(scope: string): ScopePersistenceState {
  let state = scopePersistenceStates.get(scope);
  if (!state) {
    state = {
      baseline: { kind: 'unreconciled' },
      queueTail: undefined,
      queueToken: undefined,
      latestSubmittedSeq: 0,
      clearVersion: 0,
    };
    scopePersistenceStates.set(scope, state);
  }
  return state;
}

function invalidateScopePersistencePrefix(prefix: string): void {
  for (const [scope, state] of scopePersistenceStates) {
    if (scope.startsWith(prefix)) {
      state.baseline = { kind: 'unreconciled' };
      state.clearVersion += 1;
      state.latestSubmittedSeq += 1;
      if (state.queueTail === undefined) {
        scopePersistenceStates.delete(scope);
      }
    }
  }
}

function enqueueOnScope(
  scopeState: ScopePersistenceState,
  operation: () => Promise<void>
): Promise<void> {
  const previous = scopeState.queueTail;
  const token = Symbol('read-cache scope persistence');
  const run = (async () => {
    try {
      if (previous !== undefined) {
        try {
          await previous;
        } catch {
          // A caller of an earlier explicit removal observes its own failure;
          // keep the scope queue moving so later operations still settle.
        }
      }
      await operation();
    } finally {
      if (scopeState.queueToken === token) {
        scopeState.queueToken = undefined;
        scopeState.queueTail = undefined;
      }
    }
  })();
  scopeState.queueTail = run;
  scopeState.queueToken = token;
  return run;
}

const persistedQueryStateSchema = z.object({
  data: z.unknown(),
  dataUpdateCount: z.number(),
  dataUpdatedAt: z.number(),
  error: z.custom<Error>().nullable(),
  errorUpdateCount: z.number(),
  errorUpdatedAt: z.number(),
  fetchFailureCount: z.number(),
  fetchFailureReason: z.custom<Error>().nullable(),
  fetchMeta: z
    .object({ fetchMore: z.object({ direction: z.enum(['forward', 'backward']) }).optional() })
    .nullable(),
  isInvalidated: z.boolean(),
  status: z.enum(['pending', 'error', 'success']),
  fetchStatus: z.enum(['fetching', 'paused', 'idle']),
});

const persistedQueryRowSchema = z.looseObject({
  queryHash: z.string(),
  queryKey: z.array(z.unknown()),
  dehydratedAt: z.number().optional(),
  state: persistedQueryStateSchema,
});

function readCacheQueryRowKey(queryHash: string): string {
  return `${READ_CACHE_QUERY_KEY_PREFIX}${queryHash}`;
}

function isReadCacheKey(key: string): boolean {
  return (
    key === READ_CACHE_KEY ||
    key === READ_CACHE_META_KEY ||
    key.startsWith(READ_CACHE_QUERY_KEY_PREFIX)
  );
}

function parseReadCacheMeta(raw: string): ReadCacheMeta {
  return readCacheMetaSchema.parse(JSON.parse(raw) as unknown);
}

function parsePersistedQueryRow(raw: string): PersistedQuery | null {
  try {
    const parsed = persistedQueryRowSchema.safeParse(JSON.parse(raw) as unknown);
    if (!parsed.success) {
      return null;
    }
    return { ...parsed.data, dehydratedAt: parsed.data.dehydratedAt ?? 0 };
  } catch {
    return null;
  }
}

/**
 * True when a query state carries the same fields the persister serializes.
 * Keeping the previous state lets a save skip serializing unchanged entries
 * without ever invoking `JSON.stringify` on their data.
 */
function queryStateUnchanged(previous: PersistedQueryState, next: PersistedQueryState): boolean {
  if (previous === next) {
    return true;
  }
  return (
    Object.is(previous.data, next.data) &&
    previous.dataUpdatedAt === next.dataUpdatedAt &&
    previous.dataUpdateCount === next.dataUpdateCount &&
    previous.status === next.status &&
    previous.isInvalidated === next.isInvalidated &&
    Object.is(previous.error, next.error) &&
    previous.errorUpdatedAt === next.errorUpdatedAt &&
    previous.errorUpdateCount === next.errorUpdateCount &&
    previous.fetchStatus === next.fetchStatus &&
    previous.fetchFailureCount === next.fetchFailureCount &&
    Object.is(previous.fetchFailureReason, next.fetchFailureReason) &&
    Object.is(previous.fetchMeta, next.fetchMeta)
  );
}

function queryHashListsEqual(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((hash, index) => hash === right[index]);
}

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

  // Coordinate writes, removals, and the dirty-row baseline per scope so the
  // mounted subscription and one-off writers (such as briefing prunes) never
  // interleave SQLCipher mutations or publish against a stale baseline.
  const scopeState = getScopePersistenceState(scope);

  const collectReadCacheKeys = async (
    extraQueryHashes: readonly string[] = []
  ): Promise<{ keys: string[]; listedCleanly: boolean }> => {
    const keys = new Set<string>([READ_CACHE_KEY, READ_CACHE_META_KEY]);
    if (scopeState.baseline.kind === 'reconciled') {
      for (const hash of scopeState.baseline.trackedQueries.keys()) {
        keys.add(readCacheQueryRowKey(hash));
      }
      for (const hash of scopeState.baseline.storedQueryHashes) {
        keys.add(readCacheQueryRowKey(hash));
      }
      for (const hash of scopeState.baseline.storedMetaQueryHashes) {
        keys.add(readCacheQueryRowKey(hash));
      }
    }
    for (const hash of extraQueryHashes) {
      keys.add(readCacheQueryRowKey(hash));
    }
    let listedCleanly = false;
    try {
      // Enumerating the scope removes any row a crash left outside the
      // metadata row, while still leaving sibling key families untouched.
      const entries = await encryptedKv.listEntries(scope);
      for (const entry of entries) {
        if (isReadCacheKey(entry.k)) {
          keys.add(entry.k);
        }
      }
      listedCleanly = true;
    } catch {
      // Best effort: the known keys still cover every row this persister
      // could have written.
    }
    return { keys: [...keys], listedCleanly };
  };

  const removeAllReadCacheRows = async (
    extraQueryHashes: readonly string[] = [],
    canRemove: () => boolean = () => true
  ): Promise<{ executed: boolean; listedCleanly: boolean }> => {
    const { keys, listedCleanly } = await collectReadCacheKeys(extraQueryHashes);
    if (!canRemove()) {
      return { executed: false, listedCleanly };
    }
    try {
      await encryptedKv.removeItems(scope, keys);
    } catch (error: unknown) {
      scopeState.baseline = { kind: 'unreconciled' };
      throw error;
    }
    return { executed: true, listedCleanly };
  };

  const restoreClient = async (): Promise<PersistedClient | undefined> => {
    const metaRaw = await encryptedKv.getItem(scope, READ_CACHE_META_KEY);
    if (metaRaw === null) {
      // Legacy single-blob cache written before per-query rows existed.
      const legacyRaw = await encryptedKv.getItem(scope, READ_CACHE_KEY);
      if (legacyRaw === null) {
        return undefined;
      }
      return JSON.parse(legacyRaw) as PersistedClient;
    }

    const meta = parseReadCacheMeta(metaRaw);
    const queryKeys = meta.queryHashes.map(hash => readCacheQueryRowKey(hash));
    const rows =
      queryKeys.length === 0
        ? new Map<string, string>()
        : await encryptedKv.getItems(scope, queryKeys);
    const queries: PersistedQuery[] = [];
    for (const hash of meta.queryHashes) {
      const raw = rows.get(readCacheQueryRowKey(hash));
      if (raw !== undefined) {
        const query = parsePersistedQueryRow(raw);
        if (query !== null) {
          queries.push(query);
        }
      }
    }
    return {
      timestamp: meta.timestamp,
      buster: meta.buster,
      clientState: { mutations: [], queries },
    };
  };

  const persistNow = async (client: PersistedClient): Promise<void> => {
    if (!isPublicationAllowed()) {
      return;
    }
    const startClearVersion = scopeState.clearVersion;
    const activeByHash = new Map<string, PersistedQuery>();
    for (const query of client.clientState.queries) {
      activeByHash.set(query.queryHash, query);
    }
    const activeHashes = [...activeByHash.keys()];
    const activeSet = new Set(activeHashes);

    const reconciledBaseline =
      scopeState.baseline.kind === 'reconciled' ? scopeState.baseline : undefined;
    const nextTracked = new Map<string, TrackedQuery>();
    const dirtyItems: { k: string; value: string }[] = [];
    for (const [hash, query] of activeByHash) {
      const previous = reconciledBaseline?.trackedQueries.get(hash);
      if (previous && queryStateUnchanged(previous.state, query.state)) {
        nextTracked.set(hash, { state: query.state, rowBytes: previous.rowBytes });
      } else {
        const serialized = JSON.stringify(query);
        const rowBytes = utf8ByteLength(serialized);
        dirtyItems.push({ k: readCacheQueryRowKey(hash), value: serialized });
        nextTracked.set(hash, { state: query.state, rowBytes });
      }
    }

    const needsMetaWrite =
      reconciledBaseline === undefined ||
      dirtyItems.length > 0 ||
      !reconciledBaseline.hasStoredMeta ||
      !queryHashListsEqual(reconciledBaseline.storedMetaQueryHashes, activeHashes) ||
      reconciledBaseline.storedBuster !== client.buster;

    let metaItem: { k: string; value: string } | undefined = undefined;
    if (needsMetaWrite) {
      const metaSerialized = JSON.stringify({
        timestamp: client.timestamp,
        buster: client.buster,
        queryHashes: activeHashes,
      } satisfies ReadCacheMeta);
      metaItem = { k: READ_CACHE_META_KEY, value: metaSerialized };
      let totalBytes = utf8ByteLength(metaSerialized);
      for (const entry of nextTracked.values()) {
        totalBytes += entry.rowBytes;
      }
      if (totalBytes > READ_CACHE_MAX_BYTES) {
        if (!isPublicationAllowed()) {
          return;
        }
        // Oversized caches are never written partially: remove every
        // read-cache row for this scope so no stale snapshot survives.
        const removal = await removeAllReadCacheRows(activeHashes, isPublicationAllowed);
        if (!removal.executed) {
          return;
        }
        scopeState.baseline =
          removal.listedCleanly && scopeState.clearVersion === startClearVersion
            ? {
                kind: 'reconciled',
                trackedQueries: new Map(),
                storedQueryHashes: new Set(),
                storedMetaQueryHashes: [],
                storedBuster: undefined,
                hasStoredMeta: false,
              }
            : { kind: 'unreconciled' };
        return;
      }
    }

    let removedKeys: string[] = [];
    if (reconciledBaseline !== undefined) {
      removedKeys = [...reconciledBaseline.storedQueryHashes]
        .filter(hash => !activeSet.has(hash))
        .map(hash => readCacheQueryRowKey(hash));
    } else {
      // Reconcile the actual keys currently in SQLCipher rather than trusting
      // `read-cache:meta`, so rows left behind by a failed deletion, a crash,
      // or a legacy single-blob cache are discovered and cleaned up while
      // sibling key families remain untouched.
      const entries = await encryptedKv.listEntries(scope);
      for (const entry of entries) {
        if (entry.k === READ_CACHE_KEY) {
          removedKeys.push(READ_CACHE_KEY);
        } else if (entry.k.startsWith(READ_CACHE_QUERY_KEY_PREFIX)) {
          const hash = entry.k.slice(READ_CACHE_QUERY_KEY_PREFIX.length);
          if (!activeSet.has(hash)) {
            removedKeys.push(entry.k);
          }
        }
      }
    }

    if (removedKeys.length === 0 && metaItem === undefined) {
      return;
    }

    if (!isPublicationAllowed()) {
      return;
    }

    // Remove obsolete rows before writing the new metadata so a failed
    // deletion cannot leave removed rows undiscoverable behind updated
    // metadata, and a failure after deletion never leaves pruned entries
    // behind. Any failure or mid-commit fence stop invalidates the in-memory
    // baseline so the next save reconciles actual scope keys via `listEntries`.
    let removedExecuted = false;
    try {
      if (removedKeys.length > 0) {
        await encryptedKv.removeItems(scope, [...new Set(removedKeys)]);
        removedExecuted = true;
      }
      if (metaItem !== undefined) {
        if (!isPublicationAllowed()) {
          if (removedExecuted) {
            scopeState.baseline = { kind: 'unreconciled' };
          }
          return;
        }
        await encryptedKv.setItems(scope, [metaItem, ...dirtyItems]);
      }
    } catch (error: unknown) {
      scopeState.baseline = { kind: 'unreconciled' };
      throw error;
    }

    scopeState.baseline =
      scopeState.clearVersion === startClearVersion
        ? {
            kind: 'reconciled',
            trackedQueries: nextTracked,
            storedQueryHashes: new Set(activeHashes),
            storedMetaQueryHashes: activeHashes,
            storedBuster: client.buster,
            hasStoredMeta: metaItem !== undefined || reconciledBaseline?.hasStoredMeta === true,
          }
        : { kind: 'unreconciled' };
  };

  const persistNowBestEffort = async (client: PersistedClient): Promise<void> => {
    try {
      await persistNow(client);
    } catch {
      // Best effort: TanStack's `persistQueryClientSubscribe` invokes
      // `persistQueryClientSave` without awaiting or catching it, matching
      // `createAsyncStoragePersister`'s non-rejecting save contract while
      // keeping the next snapshot retryable.
    }
  };

  let lastSaveAt = -Infinity;
  let trailingTimer: ReturnType<typeof setTimeout> | undefined = undefined;
  let pendingSave: { client: PersistedClient; seq: number } | undefined = undefined;
  let pendingDeferred: PendingDeferred | undefined = undefined;
  let inFlightCount = 0;

  const createDeferred = (): PendingDeferred => {
    const { promise, resolve } = Promise.withResolvers<undefined>();
    return {
      promise,
      resolve: value => {
        resolve(value);
      },
    };
  };

  const clearTrailingTimer = (): void => {
    if (trailingTimer !== undefined) {
      clearTimeout(trailingTimer);
      trailingTimer = undefined;
    }
  };

  function runPersisterOperation(operation: () => Promise<void>): Promise<void> {
    inFlightCount += 1;
    const run = enqueueOnScope(scopeState, operation);
    return (async () => {
      try {
        await run;
      } finally {
        inFlightCount -= 1;
        if (inFlightCount === 0 && pendingSave !== undefined && trailingTimer === undefined) {
          startPendingSave();
        }
      }
    })();
  }

  function startPendingSave(): void {
    if (inFlightCount > 0 || trailingTimer !== undefined || pendingSave === undefined) {
      return;
    }
    const { client, seq } = pendingSave;
    const deferred = pendingDeferred;
    pendingSave = undefined;
    pendingDeferred = undefined;
    if (seq < scopeState.latestSubmittedSeq) {
      deferred?.resolve(undefined);
      return;
    }
    lastSaveAt = Date.now();
    void (async () => {
      try {
        await runPersisterOperation(() => persistNowBestEffort(client));
      } finally {
        deferred?.resolve(undefined);
      }
    })();
  }

  function onTrailingTimer(): void {
    trailingTimer = undefined;
    if (inFlightCount > 0) {
      // An earlier operation on this persister is still running; its
      // completion drains the coalesced snapshot once it is safe to write.
      return;
    }
    if (pendingSave === undefined) {
      const deferred = pendingDeferred;
      pendingDeferred = undefined;
      deferred?.resolve(undefined);
      return;
    }
    startPendingSave();
  }

  const persistClientThrottled = (client: PersistedClient): Promise<void> => {
    const now = Date.now();
    const elapsed = now - lastSaveAt;
    scopeState.latestSubmittedSeq += 1;
    const seq = scopeState.latestSubmittedSeq;
    if (
      inFlightCount === 0 &&
      trailingTimer === undefined &&
      pendingSave === undefined &&
      elapsed >= READ_CACHE_SAVE_THROTTLE_MS
    ) {
      lastSaveAt = now;
      return runPersisterOperation(() => persistNowBestEffort(client));
    }
    pendingSave = { client, seq };
    const deferred = pendingDeferred ?? (pendingDeferred = createDeferred());
    if (trailingTimer === undefined) {
      if (elapsed >= READ_CACHE_SAVE_THROTTLE_MS) {
        if (inFlightCount === 0) {
          startPendingSave();
        }
        // Otherwise the running operation's completion drains the snapshot.
      } else {
        trailingTimer = setTimeout(onTrailingTimer, READ_CACHE_SAVE_THROTTLE_MS - elapsed);
      }
    }
    return deferred.promise;
  };

  const removeClient = (): Promise<void> => {
    clearTrailingTimer();
    pendingSave = undefined;
    const droppedDeferred = pendingDeferred;
    pendingDeferred = undefined;
    droppedDeferred?.resolve(undefined);
    scopeState.latestSubmittedSeq += 1;
    return runPersisterOperation(async () => {
      const startClearVersion = scopeState.clearVersion;
      const removal = await removeAllReadCacheRows();
      scopeState.baseline =
        removal.listedCleanly && scopeState.clearVersion === startClearVersion
          ? {
              kind: 'reconciled',
              trackedQueries: new Map(),
              storedQueryHashes: new Set(),
              storedMetaQueryHashes: [],
              storedBuster: undefined,
              hasStoredMeta: false,
            }
          : { kind: 'unreconciled' };
    });
  };

  const persistClient = (client: PersistedClient): Promise<void> => {
    // The fence also guards the throttled write: a save queued before teardown
    // must not land in the previous account's scope once the session changes.
    if (!isPublicationAllowed()) {
      return Promise.resolve();
    }
    return persistClientThrottled(client);
  };

  return { persistClient, restoreClient, removeClient };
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
  const prefix = knownUserId
    ? `${READ_CACHE_SCOPE_PREFIX}${knownUserId}:`
    : READ_CACHE_SCOPE_PREFIX;
  invalidateScopePersistencePrefix(prefix);
  try {
    await encryptedKv.clearScopePrefix(prefix);
  } catch {
    // Best effort: query and auth state reset still run after this returns.
  } finally {
    invalidateScopePersistencePrefix(prefix);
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
      coldStartRestoredScope.startsWith(`${READ_CACHE_SCOPE_PREFIX}${knownUserId}:`));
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
