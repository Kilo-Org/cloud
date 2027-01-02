/* eslint-disable max-lines -- one process-scoped identity store: hydration, write ordering, and account boundaries stay together */
import { z } from 'zod';

import {
  _resetGatedValueQueueForTests,
  type GatedSecureStore,
  readGatedValueForUpdate,
  widgetSecureStore,
  writeGatedValue,
} from '@/lib/auth/secure-store-gated';

import { SESSION_TOKEN_IDENTITY_KEY } from './widget-store';

/**
 * The tokens each followed session's server row was written with.
 *
 * A row's identity on the server is the account, the device token and the
 * session (`apps/web/src/routers/user-router.ts`). Expo can rotate the device
 * token between a follow and its unfollow, and a process that never learned the
 * token an upsert was accepted with would delete a token no row carries: the
 * delete reports success and the row outlives the follow. So the token an
 * upsert is sent with is recorded here, beside a memory mirror that answers
 * first: a same-process release needs no keychain read, and a fresh process — a
 * headless notification action — can still name the row it has to delete.
 *
 * A rotation adds to the list instead of replacing it, because the previous
 * token may be the one an earlier upsert landed with. The record is bounded and
 * holds session ids and opaque push tokens only, scoped by account, and is
 * cleared when the device leaves the scope.
 */

/** The account a token identity belongs to. */
export type SessionTokenScope = { readonly userId: string; readonly organizationId: string | null };

/**
 * Tokens one session's row was written with, newest kept last, and the version
 * that names this exact record: a retirement reads one and may drop only it.
 */
type SessionTokenIdentity = SessionTokenScope & {
  readonly version: number;
  readonly tokens: readonly string[];
};

const storedTokensSchema = z.array(z.string().min(1));

const storedRecordSchema = z.object({
  version: z.literal(1),
  sessions: z.record(
    z.string().min(1),
    z.object({
      userId: z.string().min(1),
      organizationId: z.string().min(1).nullable(),
      /** Absent in a record written before versions, which reads as 0. */
      version: z.number().int().nonnegative().optional(),
      tokens: storedTokensSchema,
    })
  ),
  /** Absent in a record written before scope tokens were persisted. */
  scopes: z.record(z.string().min(1), z.object({ tokens: storedTokensSchema })).optional(),
});

/** The newest tokens one session or one account's scope may have been written with. */
const MAX_RECORDED_TOKENS = 3;

/** The newest sessions kept; an older entry is dropped whole. */
const MAX_SESSIONS = 32;

/** What this process knows, authoritative over the store while it runs. */
const identities = new Map<string, SessionTokenIdentity>();

/** Scope-lifetime tokens this process knows, mirrored to the store per account. */
const scopeIdentities = new Map<string, readonly string[]>();

/** The highest version issued here or read from the store, so a restart cannot repeat one. */
let lastIssuedVersion = 0;

/** Bumped on reset so work that outlives its simulated process does not run as the next one. */
let writeGeneration = 0;

function nextVersion(): number {
  lastIssuedVersion += 1;
  return lastIssuedVersion;
}

// Test-only override so pure suites do not load expo-secure-store
// (→ expo-modules-core → RN), as `lib/glanceable/persist.ts` does.
let secureStoreForTests: GatedSecureStore | null = null;

function getSecureStore(): GatedSecureStore {
  return secureStoreForTests ?? widgetSecureStore();
}

type StoredIdentities = {
  readonly sessions: Map<string, SessionTokenIdentity>;
  readonly scopes: Map<string, readonly string[]>;
};

function emptyStoredIdentities(): StoredIdentities {
  return { sessions: new Map(), scopes: new Map() };
}

/** The stored record, or null when it cannot be read now (a locked keychain). */
async function readStoredIdentities(): Promise<StoredIdentities | null> {
  const stored = await readGatedValueForUpdate(getSecureStore, SESSION_TOKEN_IDENTITY_KEY);
  if (stored.status === 'unreadable') {
    return null;
  }
  if (stored.value === null) {
    return emptyStoredIdentities();
  }
  try {
    const parsed = storedRecordSchema.safeParse(JSON.parse(stored.value));
    if (!parsed.success) {
      return emptyStoredIdentities();
    }
    const sessions = new Map<string, SessionTokenIdentity>();
    for (const [sessionId, identity] of Object.entries(parsed.data.sessions)) {
      sessions.set(sessionId, { ...identity, version: identity.version ?? 0 });
    }
    const scopes = new Map<string, readonly string[]>();
    for (const [userId, identity] of Object.entries(parsed.data.scopes ?? {})) {
      scopes.set(userId, identity.tokens);
    }
    return { sessions, scopes };
  } catch {
    return emptyStoredIdentities();
  }
}

/** True when a record belongs to one session's account and organization. */
function belongsTo(identity: SessionTokenIdentity, scope: SessionTokenScope): boolean {
  return identity.userId === scope.userId && identity.organizationId === scope.organizationId;
}

/** The account a teardown retires for: every organization it followed under on this device. */
export type SessionTokenAccount = { readonly userId: string };

/**
 * One session's record after a restart: what the previous process wrote first,
 * then what this one recorded, with the bound applied to the merged list. A
 * re-registration after a rotation must not replace the token an earlier upsert
 * landed with, or the old row can never be named again.
 */
function mergeTokens(persisted: readonly string[], current: readonly string[]): readonly string[] {
  return [...persisted.filter(token => !current.includes(token)), ...current].slice(
    -MAX_RECORDED_TOKENS
  );
}

function mergedIdentity(
  persisted: SessionTokenIdentity,
  current: SessionTokenIdentity
): SessionTokenIdentity {
  if (persisted.userId !== current.userId || persisted.organizationId !== current.organizationId) {
    // Another account's row is not this one's to delete.
    return current;
  }
  return { ...current, tokens: mergeTokens(persisted.tokens, current.tokens) };
}

async function loadFromStore(generation: number): Promise<boolean> {
  const stored = await readStoredIdentities();
  if (stored === null || generation !== writeGeneration) {
    return false;
  }
  for (const [sessionId, persisted] of stored.sessions) {
    lastIssuedVersion = Math.max(lastIssuedVersion, persisted.version);
    const known = identities.get(sessionId);
    identities.set(sessionId, known === undefined ? persisted : mergedIdentity(persisted, known));
  }
  for (const [userId, persisted] of stored.scopes) {
    const known = scopeIdentities.get(userId);
    scopeIdentities.set(userId, known === undefined ? persisted : mergeTokens(persisted, known));
  }
  return true;
}

let hydration: Promise<boolean> | null = null;

/**
 * Load the store once before any write: a write persists the whole map, so it
 * may not run over sessions this process has not read. `false` when the store
 * cannot be read now, which leaves the write for a later call.
 */
function ensureHydrated(): Promise<boolean> {
  if (hydration === null) {
    const generation = writeGeneration;
    hydration = (async () => {
      const ready = await loadFromStore(generation);
      if (!ready && generation === writeGeneration) {
        hydration = null;
      }
      return ready;
    })();
  }
  return hydration;
}

/**
 * Writes run one at a time, newest last, so a delayed write cannot revive a
 * retired token. Mutations arriving while a write is in flight coalesce into one
 * trailing write of the latest map, and an unchanged serialized payload skips
 * the store write altogether.
 */
let activePersist: Promise<void> | null = null;
let persistDirty = false;
/** The last payload the current generation wrote successfully; `null` forces a write. */
let lastWrittenValue: string | null = null;

function serializeIdentities(): string {
  const sessions = Object.fromEntries(identities);
  const scopes = Object.fromEntries(
    [...scopeIdentities].map(([userId, tokens]) => [userId, { tokens }] as const)
  );
  return JSON.stringify({ version: 1, sessions, scopes });
}

function takePersistDirty(): boolean {
  if (!persistDirty) {
    return false;
  }
  persistDirty = false;
  return true;
}

function persist(): Promise<void> {
  const generation = writeGeneration;
  persistDirty = true;
  if (activePersist !== null) {
    return activePersist;
  }
  const deferred = Promise.withResolvers<undefined>();
  const drain: Promise<void> = deferred.promise;
  activePersist = drain;
  const finish = (error?: unknown): void => {
    if (generation === writeGeneration && activePersist === drain) {
      activePersist = null;
    }
    if (error === undefined) {
      deferred.resolve(undefined);
    } else {
      deferred.reject(error);
    }
  };
  void (async () => {
    try {
      for (;;) {
        if (generation !== writeGeneration || !takePersistDirty()) {
          break;
        }
        // Snapshot when this write runs, so it includes every mutation queued
        // before it and an earlier write cannot restore a retired one.
        const value = serializeIdentities();
        if (value === lastWrittenValue) {
          break;
        }
        // eslint-disable-next-line no-await-in-loop -- writes are serialized one at a time
        const succeeded = await writeGatedValue(getSecureStore, SESSION_TOKEN_IDENTITY_KEY, value);
        if (generation !== writeGeneration) {
          break;
        }
        if (succeeded) {
          lastWrittenValue = value;
        }
      }
      finish();
    } catch (error) {
      finish(error);
    }
  })();
  return drain;
}

/** Persist the map once this process has read it; a failed read leaves memory authoritative. */
async function persistWhenHydrated(): Promise<void> {
  const generation = writeGeneration;
  if ((await ensureHydrated()) && generation === writeGeneration) {
    await persist();
  }
}

/** One session's tokens, newest last, bounded to what a row may have been written with. */
function nextIdentity(
  previous: SessionTokenIdentity | undefined,
  scope: SessionTokenScope,
  token: string
): SessionTokenIdentity {
  return {
    userId: scope.userId,
    organizationId: scope.organizationId,
    version: nextVersion(),
    tokens: mergeTokens(previous?.tokens ?? [], [token]),
  };
}

/** Record the token an upsert for this session is about to write. Memory answers first; the store is mirrored. */
export function rememberSessionTokenIdentity(
  sessionId: string,
  scope: SessionTokenScope,
  token: string
): void {
  const previous = identities.get(sessionId);
  // The newest session goes last, so the bound drops the one written longest ago.
  identities.delete(sessionId);
  identities.set(sessionId, nextIdentity(previous, scope, token));
  while (identities.size > MAX_SESSIONS) {
    const oldest = identities.keys().next();
    if (oldest.done === true) {
      break;
    }
    identities.delete(oldest.value);
  }
  void persistWhenHydrated();
}

/** Record a scope activity token an upsert for this account is about to write, before the upsert is sent. */
export async function rememberScopeTokenIdentity(
  account: SessionTokenAccount,
  token: string
): Promise<void> {
  const generation = writeGeneration;
  const previous = scopeIdentities.get(account.userId) ?? [];
  scopeIdentities.set(account.userId, mergeTokens(previous, [token]));
  if ((await ensureHydrated()) && generation === writeGeneration) {
    await persist();
  }
}

/** Every scope activity token recorded for one account, so a scope teardown can delete the rows they name. */
export async function readScopeTokenIdentitiesForAccount(
  account: SessionTokenAccount
): Promise<readonly string[]> {
  const generation = writeGeneration;
  await ensureHydrated();
  if (generation !== writeGeneration) {
    return [];
  }
  return scopeIdentities.get(account.userId) ?? [];
}

/** Retire one account's scope tokens whose rows the teardown deleted; a token whose delete failed stays recorded. */
export async function retireScopeTokenIdentities(
  account: SessionTokenAccount,
  failed: ReadonlySet<string>
): Promise<void> {
  const generation = writeGeneration;
  const hydrated = await ensureHydrated();
  if (generation !== writeGeneration) {
    return;
  }
  const tokens = scopeIdentities.get(account.userId);
  if (tokens === undefined) {
    return;
  }
  const kept = tokens.filter(token => failed.has(token));
  if (kept.length === tokens.length) {
    return;
  }
  if (kept.length === 0) {
    scopeIdentities.delete(account.userId);
  } else {
    scopeIdentities.set(account.userId, kept);
  }
  // The store may be unreadable now: memory is still authoritative for this process.
  if (hydrated) {
    await persist();
  }
}

/** One session's identity and the version that names it, or null when this account has none. */
export async function readSessionTokenIdentity(
  sessionId: string,
  scope: SessionTokenScope | null
): Promise<{ readonly version: number; readonly tokens: readonly string[] } | null> {
  const generation = writeGeneration;
  await ensureHydrated();
  if (generation !== writeGeneration) {
    return null;
  }
  const identity = identities.get(sessionId);
  if (identity === undefined || (scope !== null && !belongsTo(identity, scope))) {
    return null;
  }
  return { version: identity.version, tokens: identity.tokens };
}

/** Every token this session's row may exist under, for this account when one is known. Memory first, then the store. */
export async function readSessionTokenIdentities(
  sessionId: string,
  scope: SessionTokenScope | null
): Promise<readonly string[]> {
  const identity = await readSessionTokenIdentity(sessionId, scope);
  return identity?.tokens ?? [];
}

/** Every recorded identity of one account, so a scope teardown can delete the rows they name. */
export async function readSessionTokenIdentitiesForScope(account: SessionTokenAccount): Promise<
  readonly {
    readonly sessionId: string;
    readonly version: number;
    readonly tokens: readonly string[];
  }[]
> {
  const generation = writeGeneration;
  await ensureHydrated();
  if (generation !== writeGeneration) {
    return [];
  }
  const records: { sessionId: string; version: number; tokens: readonly string[] }[] = [];
  for (const [sessionId, identity] of identities) {
    if (identity.userId === account.userId) {
      records.push({ sessionId, version: identity.version, tokens: identity.tokens });
    }
  }
  return records;
}

/**
 * Drop one session's identity, when it is still the record the caller read. Its
 * row is gone, so nothing may name it again; a newer follow that recorded its
 * own identity meanwhile owns the session now and stays.
 */
export function forgetSessionTokenIdentity(sessionId: string, version?: number): void {
  const current = identities.get(sessionId);
  // A record that is gone is still worth a write: the stored copy may still
  // hold it, and the next process would merge it back.
  if (version !== undefined && current !== undefined && current.version !== version) {
    return;
  }
  const generation = writeGeneration;
  identities.delete(sessionId);
  void (async () => {
    if (!(await ensureHydrated()) || generation !== writeGeneration) {
      return;
    }
    // Hydration may have merged a newer record back in: retire only the version
    // this call read. The absence this call created is not a newer version.
    const latest = identities.get(sessionId);
    if (version !== undefined && latest !== undefined && latest.version !== version) {
      return;
    }
    identities.delete(sessionId);
    await persist();
  })();
}

/**
 * Retire the identities of one account whose rows the teardown deleted. A
 * token whose delete failed stays recorded, because it still names a row the
 * next cleanup has to remove.
 */
export async function retireSessionTokenIdentities(
  account: SessionTokenAccount,
  failed: ReadonlySet<string>
): Promise<void> {
  const generation = writeGeneration;
  if (!(await ensureHydrated()) || generation !== writeGeneration) {
    return;
  }
  let changed = false;
  /* A delete or a rewrite of the entry being visited is well defined for a
     `Map` iterator, and every other entry keeps its turn. */
  for (const [sessionId, identity] of identities) {
    if (identity.userId === account.userId) {
      const kept = identity.tokens.filter(token => failed.has(token));
      if (kept.length !== identity.tokens.length) {
        changed = true;
        if (kept.length === 0) {
          identities.delete(sessionId);
        } else {
          identities.set(sessionId, { ...identity, version: nextVersion(), tokens: kept });
        }
      }
    }
  }
  if (changed) {
    await persist();
  }
}

// ── Test-only helpers ──────────────────────────────────────────────────────

export function _setSessionTokenIdentityStoreForTests(store: GatedSecureStore | null): void {
  secureStoreForTests = store;
}

export function _resetSessionTokenIdentityForTests(): void {
  secureStoreForTests = null;
  identities.clear();
  scopeIdentities.clear();
  hydration = null;
  lastIssuedVersion = 0;
  writeGeneration += 1;
  activePersist = null;
  persistDirty = false;
  lastWrittenValue = null;
  _resetGatedValueQueueForTests(SESSION_TOKEN_IDENTITY_KEY);
}
