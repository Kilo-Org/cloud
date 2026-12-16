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

type Storage = {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
};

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
  await storage.put(SESSION_INGEST_RUNTIME_PARENT_KEY, request);
}

async function readParentRequest(
  storage: Storage
): Promise<SessionIngestRuntimeTokenRequest | null> {
  const parsed = SessionIngestRuntimeTokenRequestSchema.safeParse(
    await storage.get<unknown>(SESSION_INGEST_RUNTIME_PARENT_KEY)
  );
  return parsed.success ? parsed.data : null;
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
  const parent = await readParentRequest(input.storage);
  if (parent === null) return undefined;
  const now = input.now ?? Date.now;
  const held = input.held.current;
  if (held !== null && held.parentId === parent.parent_id && held.renewAt > now()) {
    return held.token;
  }
  input.held.current = null;
  if (input.beforeMint && !(await input.beforeMint())) {
    throw new SessionIngestRuntimeDeniedError();
  }
  const startedAt = now();
  const answer = await mintFromParent(input.env, parent, input.ctx);
  if (answer.status === 'denied') throw new SessionIngestRuntimeDeniedError();
  input.held.current = {
    parentId: parent.parent_id,
    token: answer.token,
    renewAt: startedAt + answer.expiresIn * 1000 - RENEW_BEFORE_MS,
  };
  return answer.token;
}
