import { stsBrokerProof, type StsBrokerEnv } from './secrets.js';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import type { MintBinding } from '@kilocode/service-token-client';
import {
  SESSION_INGEST_RUNTIME_MINT_STS_SCOPE,
  SESSION_INGEST_RUNTIME_TOKEN_PATH,
  type SessionIngestRuntimeTokenRequest,
  SessionIngestRuntimeTokenRequestSchema,
  SessionIngestRuntimeTokenResponseSchema,
  UTS_ENDPOINTS,
  UtsEnvironmentSchema,
} from '@kilocode/uts-contracts';
import { readBoundedStream } from '@kilocode/worker-utils/bounded-stream-reader';
import { readStsToken } from '@kilocode/worker-utils/sts-sender';

/**
 * The Session DO's runtime Session Ingest token (`@kilocode/uts-contracts`,
 * `session-ingest-runtime.ts`). A runtime lease (a worktree runtime grant, a bot or automation
 * lease, a runtime delegation) records its parent here once UTS has registered it; from then on,
 * the `session-ingest` destination gets a token minted from that parent, renewed before it
 * expires, and never the backing session token or the inference token. A session without a
 * recorded parent keeps its existing token.
 */

export type SessionIngestRuntimeEnv = StsBrokerEnv & {
  ENVIRONMENT?: string;
  STS?: Partial<MintBinding>;
};

/** The parent lease: its id (the tokens' `sid`), its root session and its organization. */
export type SessionIngestRuntimeParent = {
  parentId: string;
  rootSessionId: string;
  orgId: string | null;
};

export const SESSION_INGEST_RUNTIME_PARENT_KEY = 'session_ingest_runtime_parent';

/** A held token is used until this long before it expires, then minted again. */
const RENEW_BEFORE_MS = 60_000;
const REQUEST_TIMEOUT_MS = 3_000;
const MAX_RESPONSE_BYTES = 8192;
/** Bounds for the in-memory cache of resolved runtime parents. */
export const SESSION_INGEST_PARENT_CACHE_MAX_ENTRIES = 64;
export const SESSION_INGEST_PARENT_CACHE_TTL_MS = 60_000;

type Storage = {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
};

/** The token minted last, held in the Session DO's memory only. */
export type HeldRuntimeToken = { parentId: string; token: string; renewAt: number } | null;
export type HeldRuntimeTokenContainer = {
  current: HeldRuntimeToken;
  /** Bumped on storage reset so a mint begun before it cannot restore the old token. */
  generation?: number;
};

function heldRuntimeToken(held: HeldRuntimeTokenContainer): HeldRuntimeToken {
  return held.current;
}

type ParentRead = {
  parent: SessionIngestRuntimeTokenRequest | null;
  version: number;
};

type ParentCacheEntry = {
  version: number;
  cached: {
    parent: SessionIngestRuntimeTokenRequest | null;
    expiresAt: number;
  } | null;
  inflight: { version: number; promise: Promise<ParentRead> } | null;
  storageRef: WeakRef<Storage>;
};

/** Weakly keyed so evicted or hibernated Session DO storage objects can be reclaimed. */
const parentCaches = new WeakMap<Storage, ParentCacheEntry>();
/** LRU order of cache keys without strongly retaining the storage objects. */
const parentCacheOrder = new Set<WeakRef<Storage>>();

/** Drops dead storage keys and expired cached parents so live entries hold no stale state. */
function pruneParentCacheEntries(now: number): void {
  for (const ref of parentCacheOrder) {
    const storage = ref.deref();
    if (storage === undefined) {
      parentCacheOrder.delete(ref);
      continue;
    }
    const entry = parentCaches.get(storage);
    if (entry !== undefined && entry.cached !== null && entry.cached.expiresAt <= now) {
      entry.cached = null;
    }
  }
}

function parentCacheEntryFor(storage: Storage, now: number = Date.now()): ParentCacheEntry {
  let entry = parentCaches.get(storage);
  if (entry === undefined) {
    const storageRef = new WeakRef(storage);
    entry = { version: 0, cached: null, inflight: null, storageRef };
    parentCaches.set(storage, entry);
    parentCacheOrder.add(storageRef);
  } else {
    parentCacheOrder.delete(entry.storageRef);
    parentCacheOrder.add(entry.storageRef);
  }
  pruneParentCacheEntries(now);
  while (parentCacheOrder.size > SESSION_INGEST_PARENT_CACHE_MAX_ENTRIES) {
    const oldest = parentCacheOrder.values().next().value;
    if (oldest === undefined) break;
    parentCacheOrder.delete(oldest);
    const oldestStorage = oldest.deref();
    if (oldestStorage !== undefined) parentCaches.delete(oldestStorage);
  }
  return entry;
}

function invalidateParentCache(storage: Storage): void {
  const entry = parentCacheEntryFor(storage);
  entry.version += 1;
  entry.cached = null;
  entry.inflight = null;
}

/**
 * Drops cached parent state and the held token after the durable storage is wiped. The Session DO
 * calls this whenever it resets session storage, since the storage object outlives the wipe.
 */
export function clearSessionIngestRuntimeState(
  storage: Storage,
  held: HeldRuntimeTokenContainer
): void {
  invalidateParentCache(storage);
  held.generation = (held.generation ?? 0) + 1;
  held.current = null;
}

/**
 * Records the parent lease a runtime lease registered at UTS; a new parent replaces the old. It
 * stays recorded after its lease ends, so the destination is refused, never served another token.
 */
export async function recordSessionIngestRuntimeParent(
  storage: Storage,
  parent: SessionIngestRuntimeParent
): Promise<void> {
  const request: SessionIngestRuntimeTokenRequest = SessionIngestRuntimeTokenRequestSchema.parse({
    parent_id: parent.parentId,
    root_session_id: parent.rootSessionId,
    org_id: parent.orgId,
  });
  // Bump the version on both sides of the write so reads begun before or during the write cannot
  // populate the cache with the previous generation once it settles.
  invalidateParentCache(storage);
  try {
    await storage.put(SESSION_INGEST_RUNTIME_PARENT_KEY, request);
  } finally {
    invalidateParentCache(storage);
  }
}

async function readParentState(storage: Storage, now: () => number): Promise<ParentRead> {
  const entry = parentCacheEntryFor(storage, now());
  if (entry.cached !== null) {
    if (entry.cached.expiresAt > now()) {
      return { parent: entry.cached.parent, version: entry.version };
    }
    entry.cached = null;
  }
  const version = entry.version;
  if (entry.inflight !== null && entry.inflight.version === version) {
    return entry.inflight.promise;
  }
  const promise = (async () => {
    const parsed = SessionIngestRuntimeTokenRequestSchema.safeParse(
      await storage.get<unknown>(SESSION_INGEST_RUNTIME_PARENT_KEY)
    );
    const parent = parsed.success ? parsed.data : null;
    if (entry.version === version) {
      entry.cached = { parent, expiresAt: now() + SESSION_INGEST_PARENT_CACHE_TTL_MS };
    }
    return { parent, version };
  })();
  const inflight = { version, promise };
  entry.inflight = inflight;
  promise
    .finally(() => {
      if (entry.inflight === inflight) entry.inflight = null;
    })
    .catch(() => undefined);
  return promise;
}

/**
 * UTS refused the recorded parent, or the caller's own admission declined before a mint. Terminal
 * for the session's `session-ingest` destination: the runtime credential proxy denies on it and
 * never resolves the destination through a shared scope's other members.
 */
export class SessionIngestRuntimeDeniedError extends Error {
  constructor() {
    super('Session Ingest runtime parent denied');
    this.name = 'SessionIngestRuntimeDeniedError';
  }
}

type MintAnswer = { status: 'issued'; token: string; expiresIn: number } | { status: 'denied' };

/**
 * The STS binding itself, never a detached or re-bound copy of its method. A Workers RPC method
 * runs only when it is called on its own stub: workerd answers "The RPC receiver does not implement
 * the method" for a bound copy, even though the copy keeps the stub as `this`.
 */
function canMint(sts: SessionIngestRuntimeEnv['STS']): sts is MintBinding {
  return typeof sts?.mintTokens === 'function';
}

async function mintFromParent(
  env: SessionIngestRuntimeEnv,
  parent: SessionIngestRuntimeTokenRequest,
  ctx: SecretsExecutionContext | undefined
): Promise<MintAnswer> {
  const environment = UtsEnvironmentSchema.safeParse(env.ENVIRONMENT);
  const sts = env.STS;
  if (!environment.success || !canMint(sts)) {
    throw new Error('Session Ingest runtime token mint is not configured');
  }
  const caller = await readStsToken(
    sts,
    { audience: 'uts', scope: SESSION_INGEST_RUNTIME_MINT_STS_SCOPE },
    ctx,
    { brokerProof: stsBrokerProof(env) }
  );
  if (caller.kind !== 'token') throw new Error('Session Ingest runtime token mint unavailable');
  const response = await fetch(
    `${UTS_ENDPOINTS[environment.data].issuer}${SESSION_INGEST_RUNTIME_TOKEN_PATH}`,
    {
      method: 'POST',
      redirect: 'manual',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${caller.token}` },
      body: JSON.stringify(parent),
    }
  );
  // `invalid_grant`: the parent is ended, expired or bound elsewhere. Every other failure is
  // retryable and never falls back to another credential.
  if (response.status === 400) {
    await response.body?.cancel().catch(() => undefined);
    return { status: 'denied' };
  }
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`Session Ingest runtime token mint answered ${response.status}`);
  }
  const read = await readBoundedStream(response.body, MAX_RESPONSE_BYTES);
  if (!read.ok) throw new Error('Session Ingest runtime token answer too large');
  const answer = SessionIngestRuntimeTokenResponseSchema.parse(
    JSON.parse(new TextDecoder().decode(read.bytes))
  );
  return { status: 'issued', token: answer.access_token, expiresIn: answer.expires_in };
}

const inFlightMints = new WeakMap<HeldRuntimeTokenContainer, Map<string, Promise<string>>>();

function mintSessionIngestRuntimeToken(
  input: {
    env: SessionIngestRuntimeEnv;
    ctx?: SecretsExecutionContext;
    held: HeldRuntimeTokenContainer;
    now?: () => number;
  },
  parent: SessionIngestRuntimeTokenRequest,
  version: number,
  generation: number
): Promise<string> {
  const existingMap = inFlightMints.get(input.held);
  const byParent = existingMap ?? new Map<string, Promise<string>>();
  if (existingMap === undefined) inFlightMints.set(input.held, byParent);
  const key = `${version}\u0000${generation}\u0000${parent.parent_id}`;
  const existing = byParent.get(key);
  if (existing !== undefined) return existing;
  const startedAt = (input.now ?? Date.now)();
  const promise = (async () => {
    const answer = await mintFromParent(input.env, parent, input.ctx);
    if (answer.status === 'denied') throw new SessionIngestRuntimeDeniedError();
    if ((input.held.generation ?? 0) === generation) {
      input.held.current = {
        parentId: parent.parent_id,
        token: answer.token,
        renewAt: startedAt + answer.expiresIn * 1000 - RENEW_BEFORE_MS,
      };
    }
    return answer.token;
  })();
  byParent.set(key, promise);
  promise
    .finally(() => {
      if (byParent.get(key) === promise) {
        byParent.delete(key);
        if (byParent.size === 0) inFlightMints.delete(input.held);
      }
    })
    .catch(() => undefined);
  return promise;
}

/**
 * The `session-ingest` token of a session whose runtime lease recorded a parent: the held token
 * while it has more than a minute left, else a new one from UTS. `undefined` when no parent is
 * recorded (the caller keeps its existing token). Throws `SessionIngestRuntimeDeniedError` when
 * UTS refuses the parent or `beforeMint` declines (no fallback); a UTS or STS failure throws a
 * plain error, so the caller answers a retryable error.
 */
export async function sessionIngestRuntimeToken(input: {
  env: SessionIngestRuntimeEnv;
  ctx?: SecretsExecutionContext;
  storage: Storage;
  held: HeldRuntimeTokenContainer;
  /** Re-checks the caller's own admission before a new token is minted. */
  beforeMint?: () => Promise<boolean>;
  now?: () => number;
}): Promise<string | undefined> {
  const now = input.now ?? Date.now;
  const generation = input.held.generation ?? 0;
  const { parent, version } = await readParentState(input.storage, now);
  if ((input.held.generation ?? 0) !== generation) return undefined;
  if (parent === null) return undefined;
  const held = input.held.current;
  if (held !== null && held.parentId === parent.parent_id && held.renewAt > now()) {
    return held.token;
  }
  input.held.current = null;
  if (input.beforeMint) {
    const admitted = await input.beforeMint();
    if ((input.held.generation ?? 0) !== generation) return undefined;
    if (!admitted) throw new SessionIngestRuntimeDeniedError();
  }
  const renewed = heldRuntimeToken(input.held);
  if (renewed !== null && renewed.parentId === parent.parent_id && renewed.renewAt > now()) {
    return renewed.token;
  }
  return mintSessionIngestRuntimeToken(input, parent, version, generation);
}
