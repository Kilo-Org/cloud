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

/** Bounded cache of resolved parent state, keyed by Durable Object storage. */
export const SESSION_INGEST_PARENT_CACHE_MAX_ENTRIES = 64;
export const SESSION_INGEST_PARENT_CACHE_TTL_MS = 60_000;
/** Above the longest legitimate STS mint plus UTS fetch, so a cancelled caller cannot leak. */
export const SESSION_INGEST_INFLIGHT_TTL_MS = 20_000;

/** A held token is used until this long before it expires, then minted again. */
const RENEW_BEFORE_MS = 60_000;

function usableHeldToken(
  held: HeldRuntimeToken,
  parentId: string,
  now: number
): string | undefined {
  if (held !== null && held.parentId === parentId && held.renewAt > now) return held.token;
  return undefined;
}
const REQUEST_TIMEOUT_MS = 3_000;
const MAX_RESPONSE_BYTES = 8192;

type Storage = {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
};

type ParentCacheEntry = {
  value: SessionIngestRuntimeTokenRequest | null;
  expiresAt: number;
  version: number;
};

type ReadFlight = {
  version: number;
  createdAt: number;
  promise: Promise<SessionIngestRuntimeTokenRequest | null>;
};

type MintFlight = {
  version: number;
  parentId: string;
  createdAt: number;
  superseded: boolean;
  holders: Set<{ current: HeldRuntimeToken }>;
  result?: { answer: MintAnswer; startedAt: number };
  promise: Promise<{ answer: MintAnswer; startedAt: number }>;
};

type StorageState = {
  parent: ParentCacheEntry | null;
  inFlightRead: ReadFlight | null;
  inFlightMint: MintFlight | null;
};

const storageStates = new Map<Storage, StorageState>();
const storageVersions = new WeakMap<Storage, number>();

function versionFor(storage: Storage): number {
  return storageVersions.get(storage) ?? 0;
}

function expireStaleFlights(state: StorageState, now: number): void {
  if (
    state.inFlightRead !== null &&
    now - state.inFlightRead.createdAt >= SESSION_INGEST_INFLIGHT_TTL_MS
  ) {
    state.inFlightRead = null;
  }
  if (
    state.inFlightMint !== null &&
    now - state.inFlightMint.createdAt >= SESSION_INGEST_INFLIGHT_TTL_MS
  ) {
    state.inFlightMint.superseded = true;
    state.inFlightMint = null;
  }
}

function stateFor(storage: Storage): StorageState {
  const now = Date.now();
  const existing = storageStates.get(storage);
  if (existing !== undefined) {
    storageStates.delete(storage);
    storageStates.set(storage, existing);
    expireStaleFlights(existing, now);
    return existing;
  }
  if (storageStates.size >= SESSION_INGEST_PARENT_CACHE_MAX_ENTRIES) {
    // Expire stale flights first so abandoned promises do not pin or block eviction.
    for (const candidateState of storageStates.values()) {
      expireStaleFlights(candidateState, now);
    }
    // Prefer evicting inactive states so an in-flight read or mint keeps its coalescing entry.
    let victim: Storage | undefined;
    for (const [candidate, candidateState] of storageStates) {
      if (candidateState.inFlightRead === null && candidateState.inFlightMint === null) {
        victim = candidate;
        break;
      }
    }
    victim ??= storageStates.keys().next().value;
    if (victim !== undefined) storageStates.delete(victim);
  }
  const state: StorageState = {
    parent: null,
    inFlightRead: null,
    inFlightMint: null,
  };
  storageStates.set(storage, state);
  return state;
}

function invalidateState(storage: Storage): void {
  storageVersions.set(storage, versionFor(storage) + 1);
  const state = storageStates.get(storage);
  if (state === undefined) return;
  state.parent = null;
  state.inFlightRead = null;
  state.inFlightMint = null;
  storageStates.delete(storage);
}

/**
 * Drops the in-memory parent cache and fences any in-flight read or mint for this storage,
 * for example when the Session DO wipes or resets its storage.
 */
export function invalidateSessionIngestRuntimeState(storage: Storage): void {
  invalidateState(storage);
}

/** The token minted last, held in the Session DO's memory only. */
export type HeldRuntimeToken = { parentId: string; token: string; renewAt: number } | null;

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
  invalidateState(storage);
  await storage.put(SESSION_INGEST_RUNTIME_PARENT_KEY, request);
  invalidateState(storage);
}

async function readParentRequest(
  storage: Storage
): Promise<SessionIngestRuntimeTokenRequest | null> {
  const raw = await storage.get<unknown>(SESSION_INGEST_RUNTIME_PARENT_KEY);
  if (raw === undefined) return null;
  const parsed = SessionIngestRuntimeTokenRequestSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

async function resolveParentRequest(storage: Storage): Promise<{
  parent: SessionIngestRuntimeTokenRequest | null;
  version: number;
}> {
  const state = stateFor(storage);
  const cached = state.parent;
  const currentVersion = versionFor(storage);
  if (cached !== null && cached.version === currentVersion && cached.expiresAt > Date.now()) {
    return { parent: cached.value, version: currentVersion };
  }
  const version = currentVersion;
  const now = Date.now();
  expireStaleFlights(state, now);
  let flight = state.inFlightRead;
  if (
    flight !== null &&
    (flight.version !== version || now - flight.createdAt >= SESSION_INGEST_INFLIGHT_TTL_MS)
  ) {
    state.inFlightRead = null;
    flight = null;
  }
  if (flight === null) {
    const created: ReadFlight = {
      version,
      createdAt: now,
      promise: readParentRequest(storage)
        .then(parent => {
          if (versionFor(storage) === version && state.inFlightRead === created) {
            state.parent = {
              value: parent,
              expiresAt: Date.now() + SESSION_INGEST_PARENT_CACHE_TTL_MS,
              version,
            };
          }
          return parent;
        })
        .finally(() => {
          if (state.inFlightRead === created) state.inFlightRead = null;
        }),
    };
    state.inFlightRead = created;
    flight = created;
  }
  return { parent: await flight.promise, version };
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
  for (;;) {
    const { parent, version } = await resolveParentRequest(input.storage);
    if (versionFor(input.storage) !== version) continue;
    if (parent === null) return undefined;
    const heldToken = usableHeldToken(input.held.current, parent.parent_id, now());
    if (heldToken !== undefined) return heldToken;
    input.held.current = null;
    if (input.beforeMint && !(await input.beforeMint())) {
      throw new SessionIngestRuntimeDeniedError();
    }
    if (versionFor(input.storage) !== version) continue;
    const admittedToken = usableHeldToken(input.held.current, parent.parent_id, now());
    if (admittedToken !== undefined) return admittedToken;
    const state = stateFor(input.storage);
    const mintCreatedAt = Date.now();
    expireStaleFlights(state, mintCreatedAt);
    let flight: MintFlight | null = null;
    if (state.inFlightMint !== null) {
      if (
        state.inFlightMint.version === version &&
        state.inFlightMint.parentId === parent.parent_id &&
        mintCreatedAt - state.inFlightMint.createdAt < SESSION_INGEST_INFLIGHT_TTL_MS
      ) {
        flight = state.inFlightMint;
      } else {
        state.inFlightMint.superseded = true;
        state.inFlightMint = null;
      }
    }
    if (flight === null) {
      const startedAt = now();
      const holders = new Set([input.held]);
      const created: MintFlight = {
        version,
        parentId: parent.parent_id,
        createdAt: mintCreatedAt,
        superseded: false,
        holders,
        promise: mintFromParent(input.env, parent, input.ctx)
          .then(answer => {
            const result = { answer, startedAt };
            created.result = result;
            if (
              answer.status === 'issued' &&
              versionFor(input.storage) === version &&
              state.inFlightMint === created &&
              storageStates.get(input.storage) === state
            ) {
              for (const held of holders) {
                held.current = {
                  parentId: parent.parent_id,
                  token: answer.token,
                  renewAt: startedAt + answer.expiresIn * 1000 - RENEW_BEFORE_MS,
                };
              }
            }
            return result;
          })
          .finally(() => {
            if (state.inFlightMint === created) state.inFlightMint = null;
          }),
      };
      flight = created;
      if (versionFor(input.storage) === version) state.inFlightMint = created;
    } else {
      flight.holders.add(input.held);
      if (
        flight.result !== undefined &&
        flight.result.answer.status === 'issued' &&
        versionFor(input.storage) === version &&
        !flight.superseded &&
        storageStates.get(input.storage) === state
      ) {
        input.held.current = {
          parentId: parent.parent_id,
          token: flight.result.answer.token,
          renewAt:
            flight.result.startedAt + flight.result.answer.expiresIn * 1000 - RENEW_BEFORE_MS,
        };
      }
    }
    const { answer, startedAt } = await flight.promise;
    if (answer.status === 'denied') throw new SessionIngestRuntimeDeniedError();
    if (
      !flight.superseded &&
      versionFor(input.storage) === version &&
      storageStates.get(input.storage) === state
    ) {
      input.held.current = {
        parentId: parent.parent_id,
        token: answer.token,
        renewAt: startedAt + answer.expiresIn * 1000 - RENEW_BEFORE_MS,
      };
    }
    return answer.token;
  }
}
