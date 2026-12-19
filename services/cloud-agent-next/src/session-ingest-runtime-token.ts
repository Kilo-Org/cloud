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

/** Resolved parent lookups in the Session DO's memory are bounded by count and time. */
export const SESSION_INGEST_RUNTIME_CACHE_MAX_ENTRIES = 64;
export const SESSION_INGEST_RUNTIME_CACHE_TTL_MS = 60_000;

/** A held token is used until this long before it expires, then minted again. */
const RENEW_BEFORE_MS = 60_000;
const REQUEST_TIMEOUT_MS = 3_000;
const MAX_RESPONSE_BYTES = 8192;

type Storage = {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
};

/** The token minted last, held in the Session DO's memory only. */
export type HeldRuntimeToken = { parentId: string; token: string; renewAt: number } | null;

type CachedParentEntry = {
  value: SessionIngestRuntimeTokenRequest | null;
  version: number;
  fetchedAt: number;
};

type ReadFlight = {
  version: number;
  promise: Promise<SessionIngestRuntimeTokenRequest | null>;
};

type MintFlight = {
  version: number;
  startedAt: number;
  promise: Promise<MintAnswer>;
};

type StorageState = {
  version: number;
  readFlight: ReadFlight | null;
  mintFlights: Map<string, MintFlight>;
};

/** LRU of resolved parent lookups (including absent parents), keyed by storage identity. */
const parentCache = new Map<Storage, CachedParentEntry>();
const storageStates = new WeakMap<Storage, StorageState>();

function storageStateFor(storage: Storage): StorageState {
  let state = storageStates.get(storage);
  if (state === undefined) {
    state = { version: 0, readFlight: null, mintFlights: new Map() };
    storageStates.set(storage, state);
  }
  return state;
}

function readCachedParent(
  storage: Storage,
  version: number,
  now: number
): { value: SessionIngestRuntimeTokenRequest | null } | undefined {
  const entry = parentCache.get(storage);
  if (entry === undefined) return undefined;
  if (
    entry.version !== version ||
    now < entry.fetchedAt ||
    now - entry.fetchedAt >= SESSION_INGEST_RUNTIME_CACHE_TTL_MS
  ) {
    parentCache.delete(storage);
    return undefined;
  }
  // Refresh recency so the bounded map evicts the least recently used storage.
  parentCache.delete(storage);
  parentCache.set(storage, entry);
  return { value: entry.value };
}

function writeCachedParent(
  storage: Storage,
  value: SessionIngestRuntimeTokenRequest | null,
  version: number,
  now: number
): void {
  parentCache.delete(storage);
  parentCache.set(storage, { value, version, fetchedAt: now });
  while (parentCache.size > SESSION_INGEST_RUNTIME_CACHE_MAX_ENTRIES) {
    const oldest = parentCache.keys().next().value;
    if (oldest === undefined) break;
    parentCache.delete(oldest);
  }
}

/**
 * Drops cached parent state and active coalesced reads/mints for a storage, bumping its version
 * so work already in flight cannot repopulate the cache or the held token. Called on parent writes
 * and when the Session DO wipes or resets its storage.
 */
export function invalidateSessionIngestRuntimeCache(
  storage: Storage,
  held?: { current: HeldRuntimeToken }
): void {
  parentCache.delete(storage);
  const state = storageStates.get(storage);
  if (state !== undefined) {
    state.version += 1;
    state.readFlight = null;
    state.mintFlights.clear();
  }
  if (held !== undefined) held.current = null;
}

async function resolveParentRequest(
  storage: Storage,
  now: () => number
): Promise<{ parent: SessionIngestRuntimeTokenRequest | null; version: number }> {
  const state = storageStateFor(storage);
  for (;;) {
    const version = state.version;
    const cached = readCachedParent(storage, version, now());
    if (cached !== undefined) return { parent: cached.value, version };
    const existing = state.readFlight;
    if (existing !== null && existing.version === version) {
      const parent = await existing.promise;
      if (state.version !== version) continue;
      writeCachedParent(storage, parent, version, now());
      return { parent, version };
    }
    const promise = (async () => {
      const parsed = SessionIngestRuntimeTokenRequestSchema.safeParse(
        await storage.get<unknown>(SESSION_INGEST_RUNTIME_PARENT_KEY)
      );
      return parsed.success ? parsed.data : null;
    })();
    const flight: ReadFlight = { version, promise };
    state.readFlight = flight;
    try {
      const parent = await promise;
      if (state.version !== version) continue;
      writeCachedParent(storage, parent, version, now());
      return { parent, version };
    } finally {
      if (state.readFlight === flight) state.readFlight = null;
    }
  }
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
  invalidateSessionIngestRuntimeCache(storage);
  await storage.put(SESSION_INGEST_RUNTIME_PARENT_KEY, request);
  invalidateSessionIngestRuntimeCache(storage);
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
    await response.body?.cancel();
    return { status: 'denied' };
  }
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error(`Session Ingest runtime token mint answered ${response.status}`);
  }
  const body: ReadableStream<unknown> = response.body;
  const read = await readBoundedStream(
    body.pipeThrough(
      new TransformStream<unknown, Uint8Array>({
        transform(chunk, controller) {
          if (!(chunk instanceof Uint8Array)) {
            throw new Error('Session Ingest runtime token answer');
          }
          controller.enqueue(chunk);
        },
      })
    ),
    MAX_RESPONSE_BYTES
  );
  if (!read.ok) throw new Error('Session Ingest runtime token answer too large');
  const answer = SessionIngestRuntimeTokenResponseSchema.parse(
    JSON.parse(new TextDecoder().decode(read.bytes))
  );
  return { status: 'issued', token: answer.access_token, expiresIn: answer.expires_in };
}

function currentHeldToken(held: { current: HeldRuntimeToken }): HeldRuntimeToken {
  return held.current;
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
  held: { current: HeldRuntimeToken };
  /** Re-checks the caller's own admission before a new token is minted. */
  beforeMint?: () => Promise<boolean>;
  now?: () => number;
}): Promise<string | undefined> {
  const now = input.now ?? Date.now;
  const state = storageStateFor(input.storage);
  for (;;) {
    const { parent, version } = await resolveParentRequest(input.storage, now);
    if (parent === null) return undefined;
    const held = input.held.current;
    if (held !== null && held.parentId === parent.parent_id && held.renewAt > now()) {
      return held.token;
    }
    input.held.current = null;
    if (input.beforeMint && !(await input.beforeMint())) {
      throw new SessionIngestRuntimeDeniedError();
    }
    // Read through a helper: TS would otherwise keep the earlier `null` narrowing across the
    // awaited beforeMint even though another caller may have populated held.
    const afterCheck = currentHeldToken(input.held);
    if (
      afterCheck !== null &&
      afterCheck.parentId === parent.parent_id &&
      afterCheck.renewAt > now()
    ) {
      return afterCheck.token;
    }
    if (state.version !== version) continue;
    const flightKey = `${version}\u0000${parent.parent_id}`;
    let flight = state.mintFlights.get(flightKey);
    if (flight === undefined) {
      const startedAt = now();
      const promise = mintFromParent(input.env, parent, input.ctx);
      const started: MintFlight = { version, startedAt, promise };
      flight = started;
      state.mintFlights.set(flightKey, started);
      const settle = () => {
        if (state.mintFlights.get(flightKey) === started) state.mintFlights.delete(flightKey);
      };
      void promise.then(settle, settle);
    }
    const answer = await flight.promise;
    if (answer.status === 'denied') throw new SessionIngestRuntimeDeniedError();
    if (state.version === version) {
      input.held.current = {
        parentId: parent.parent_id,
        token: answer.token,
        renewAt: flight.startedAt + answer.expiresIn * 1000 - RENEW_BEFORE_MS,
      };
    }
    return answer.token;
  }
}
