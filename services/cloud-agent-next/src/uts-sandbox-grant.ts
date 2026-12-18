import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  SANDBOX_GRANT_DENIALS,
  type SandboxGrantEndRequest,
  SandboxGrantResponseSchema,
  SandboxTokenResponseSchema,
  UTS_SANDBOX_GRANT_ISSUE_SCOPE,
  UTS_SANDBOX_GRANT_MAX_TTL_SECONDS,
  UTS_SANDBOX_GRANT_MIN_TTL_SECONDS,
  UTS_SANDBOX_GRANT_PATH,
  UTS_SANDBOX_TOKEN_MINT_SCOPE,
  UTS_SANDBOX_TOKEN_PATH,
} from '@kilocode/uts-contracts';
import type {
  RuntimeAuthorization,
  RuntimeTokenDestination,
} from '@kilocode/worker-utils/runtime-authorization-contract';
import { z } from 'zod';
import {
  localCredentialIssuer,
  requestUtsLocalCredential,
  type UtsLocalCredentialsEnv,
} from './uts-local-credentials.js';
import { invalidateUtsRuntimeHandleVerification } from './runtime-credential-proxy.js';

/**
 * The Cloud Agent side of the sandbox grant (contract C5). The Session DO records one UTS grant
 * when an allocation admits its runtime handle, and the broker mints each destination's token from
 * that grant instead of from the backing session token. A destination without a sandbox scope
 * keeps its existing token.
 */
export type SandboxGrantEnv = UtsLocalCredentialsEnv;

export const UTS_SANDBOX_GRANT_KEY = 'uts_sandbox_grant';

/** The one destination UTS approves for a sandbox broker today. */
const DESTINATION_SCOPES: Partial<Record<RuntimeTokenDestination, string>> = {
  'kilo-gateway': 'kilo-gateway:inference',
};
const GRANT_SCOPES = [...new Set(Object.values(DESTINATION_SCOPES))].sort();

const RETRY_MS = 60_000;

/**
 * One grant this session reserved. The key, account and binding are stored before UTS is asked,
 * so an issue whose answer is lost is asked again under the same key, and its end retires the key
 * at UTS whether or not a grant was ever written. `grantId` and `expiresAt` (the expiry UTS
 * persisted, in milliseconds) are null until UTS answers.
 */
const BindingSchema = z.strictObject({
  sessionKey: z.string().min(1).max(256),
  sub: z.string().min(1),
  org: z.string().min(1).nullable(),
  authorizationId: z.string().min(1),
  allocationId: z.string().min(1),
  /** The route attempt the key was reserved for; a Stop of that attempt retires it. */
  attemptId: z.string().min(1),
  grantId: z.uuid().nullable(),
  expiresAt: z.number().int().positive().nullable(),
});
type Binding = z.infer<typeof BindingSchema>;

function invalidateBindingVerification(binding: Binding): void {
  invalidateUtsRuntimeHandleVerification({
    sandboxSessionKey: binding.sessionKey,
    allocationId: binding.allocationId,
    authorizationId: binding.authorizationId,
    ...(binding.grantId === null ? {} : { grantId: binding.grantId }),
  });
}

/**
 * The whole C5 state of a session in one storage value: the current route attempt (the only one
 * that may admit), the reserved grant and the ends still owed. A Stop rewrites it together with
 * the session's stop epoch in one write, so no replay finds one without the other.
 */
const StateSchema = z.strictObject({
  generation: z.number().int().nonnegative(),
  /** The session's current route attempt, the only one that may admit; null after its Stop. */
  attempt: z.string().min(1).nullable(),
  current: BindingSchema.nullable(),
  retiring: z.array(BindingSchema),
  retryAt: z.number().int().positive().nullable(),
});
type State = z.infer<typeof StateSchema>;

type Storage = {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
};

const EMPTY: State = { generation: 0, attempt: null, current: null, retiring: [], retryAt: null };

async function readState(storage: Storage): Promise<State> {
  const parsed = StateSchema.safeParse(await storage.get<unknown>(UTS_SANDBOX_GRANT_KEY));
  return parsed.success ? parsed.data : EMPTY;
}

const GRANT_DENIALS: ReadonlySet<string> = new Set(SANDBOX_GRANT_DENIALS);
function isGrantDenial(description: string | null): boolean {
  return description !== null && GRANT_DENIALS.has(description);
}

type IssueOutcome = { grantId: string; expiresAt: number } | 'refused' | 'unavailable';

/** Asks UTS for the grant of `binding`; a repeat of an issued binding answers the same grant. */
async function issue(
  env: SandboxGrantEnv,
  ctx: SecretsExecutionContext | undefined,
  binding: Binding,
  ttl: number
): Promise<IssueOutcome> {
  const answer = await requestUtsLocalCredential(
    env,
    UTS_SANDBOX_GRANT_PATH,
    UTS_SANDBOX_GRANT_ISSUE_SCOPE,
    {
      sub: binding.sub,
      session_id: binding.sessionKey,
      authorization_id: binding.authorizationId,
      allocation_id: binding.allocationId,
      ...(binding.org === null ? {} : { org: binding.org }),
      scopes: GRANT_SCOPES,
      ttl,
    },
    ctx
  );
  // Only a named grant refusal (inactive account, removed membership, or a key that is retired or
  // bound elsewhere) is final: no live grant has this key. Any other refusal is the caller's.
  if (answer.status === 'denied') {
    return answer.error === 'access_denied' && isGrantDenial(answer.description)
      ? 'refused'
      : 'unavailable';
  }
  if (answer.status !== 'ok') return 'unavailable';
  const issued = SandboxGrantResponseSchema.safeParse(answer.body);
  return issued.success
    ? { grantId: issued.data.grant_id, expiresAt: issued.data.expires_at * 1000 }
    : 'unavailable';
}

/**
 * Whether this deployment dispatches the C5 sandbox grant. Production stays off until STS grants
 * `uts:sandbox-grant.issue`/`uts:sandbox-token.mint` and UTS enables its grant routes.
 */
export function sandboxGrantSelected(env: SandboxGrantEnv): boolean {
  return localCredentialIssuer(env.SANDBOX_GRANT_ISSUER) === 'uts';
}

/** The sandbox scope of a destination when the grant serves it, else null. */
export function sandboxGrantScope(
  env: SandboxGrantEnv,
  destination: RuntimeTokenDestination | undefined
): string | null {
  if (!sandboxGrantSelected(env) || destination === undefined) return null;
  return DESTINATION_SCOPES[destination] ?? null;
}

/**
 * Records the grant for one allocation before its handle is issued. The caller runs it in the
 * session's serial queue, so a stop or delete sees every grant it reserved. A replay for the same
 * authorization and allocation keeps the recorded grant; a new allocation or authorization
 * supersedes it, and the superseded grant waits in `retiring` for its end. `refused` is terminal
 * for this allocation; `unavailable` is retryable. Either fails the handle. An admitted grant
 * answers its reserved key, which the runtime handle names so UTS finds the grant.
 */
export async function admitSandboxGrant(input: {
  env: SandboxGrantEnv;
  ctx?: SecretsExecutionContext;
  storage: Storage;
  sessionId: string;
  authorization: RuntimeAuthorization;
  allocationId: string;
  attemptId: string;
  now?: number;
}): Promise<{ sessionKey: string } | 'refused' | 'unavailable'> {
  const now = input.now ?? Date.now();
  const { authorization } = input;
  // The grant acts for the owner alone; a delegated actor has no sandbox grant.
  if (
    authorization.state !== 'active' ||
    authorization.userId !== authorization.authorizationUserId
  ) {
    invalidateUtsRuntimeHandleVerification({ sessionId: input.sessionId });
    return 'refused';
  }
  const ttl = Math.min(
    UTS_SANDBOX_GRANT_MAX_TTL_SECONDS,
    Math.floor((Date.parse(authorization.delegationExpiresAt) - now) / 1000)
  );
  if (!(ttl >= UTS_SANDBOX_GRANT_MIN_TTL_SECONDS)) {
    invalidateUtsRuntimeHandleVerification({ sessionId: input.sessionId });
    return 'refused';
  }

  let state = await readState(input.storage);
  // Only the session's current route attempt admits.
  if (state.attempt !== input.attemptId) return 'unavailable';
  let binding = state.current;
  const same =
    binding !== null &&
    binding.attemptId === input.attemptId &&
    binding.authorizationId === authorization.id &&
    binding.allocationId === input.allocationId &&
    (binding.expiresAt === null || binding.expiresAt > now);
  if (same && binding !== null && binding.grantId !== null)
    return { sessionKey: binding.sessionKey };
  if (!same || binding === null) {
    // Reserve a fresh key, and keep any earlier grant for its end, before UTS is asked.
    if (state.current !== null) invalidateBindingVerification(state.current);
    const retiring = state.current === null ? state.retiring : [...state.retiring, state.current];
    binding = {
      sessionKey: `${input.sessionId}:${state.generation}`,
      sub: authorization.userId,
      org: authorization.organizationId ?? null,
      authorizationId: authorization.id,
      allocationId: input.allocationId,
      attemptId: input.attemptId,
      grantId: null,
      expiresAt: null,
    };
    state = {
      ...state,
      generation: state.generation + 1,
      current: binding,
      retiring,
      retryAt: retiring.length > 0 ? now : state.retryAt,
    };
    await input.storage.put(UTS_SANDBOX_GRANT_KEY, state);
  }

  const outcome = await issue(input.env, input.ctx, binding, ttl);
  if (outcome === 'unavailable') return 'unavailable';
  if (outcome === 'refused') {
    // The key serves no more, but only a confirmed end lets go of it.
    invalidateBindingVerification(binding);
    invalidateUtsRuntimeHandleVerification({ sessionId: input.sessionId });
    await input.storage.put(UTS_SANDBOX_GRANT_KEY, {
      ...state,
      current: null,
      retiring: [...state.retiring, binding],
      retryAt: now,
    });
    return 'refused';
  }
  invalidateBindingVerification(binding);
  await input.storage.put(UTS_SANDBOX_GRANT_KEY, {
    ...state,
    current: { ...binding, ...outcome },
  });
  return { sessionKey: binding.sessionKey };
}

/**
 * Mints the destination's token from the recorded grant. `null` denies with no fallback; a
 * transport failure throws so the caller answers a retryable error.
 */
export async function mintSandboxGrantToken(input: {
  env: SandboxGrantEnv;
  ctx?: SecretsExecutionContext;
  storage: Storage;
  scope: string;
  authorization: RuntimeAuthorization | null;
  allocationId: string | null;
  now?: number;
}): Promise<string | null> {
  const now = input.now ?? Date.now();
  const { authorization } = input;
  const held = (await readState(input.storage)).current;
  if (
    held === null ||
    held.grantId === null ||
    authorization === null ||
    authorization.state !== 'active' ||
    Date.parse(authorization.delegationExpiresAt) <= now ||
    held.authorizationId !== authorization.id ||
    held.allocationId !== input.allocationId ||
    held.expiresAt === null ||
    held.expiresAt <= now
  )
    return null;
  const answer = await requestUtsLocalCredential(
    input.env,
    UTS_SANDBOX_TOKEN_PATH,
    UTS_SANDBOX_TOKEN_MINT_SCOPE,
    { grant_id: held.grantId, scope: input.scope },
    input.ctx
  );
  if (answer.status === 'denied') return null;
  if (answer.status !== 'ok') throw new Error('Sandbox grant mint unavailable');
  const minted = SandboxTokenResponseSchema.safeParse(answer.body);
  if (!minted.success || minted.data.scope !== input.scope) return null;
  return minted.data.access_token;
}

/**
 * Ends superseded grants, and with `all` the current one too. Each end is idempotent and stays
 * recorded until UTS confirms it with 204; the answer is the next retry time, or null when none remain.
 */
export async function retireSandboxGrants(input: {
  env: SandboxGrantEnv;
  ctx?: SecretsExecutionContext;
  storage: Storage;
  all: boolean;
  now?: number;
}): Promise<number | null> {
  const now = input.now ?? Date.now();
  let state = await readState(input.storage);
  if (input.all && state.current !== null) {
    invalidateBindingVerification(state.current);
    state = { ...state, current: null, retiring: [...state.retiring, state.current], retryAt: now };
    await input.storage.put(UTS_SANDBOX_GRANT_KEY, state);
  }
  if (state.retiring.length === 0) return null;
  const left: Binding[] = [];
  for (const binding of state.retiring) {
    invalidateBindingVerification(binding);
    // The end names the reserved key and binding, so it also retires a key whose issue answer was
    // lost or never written: UTS refuses any later issue for it.
    const answer = await requestUtsLocalCredential(
      input.env,
      UTS_SANDBOX_GRANT_PATH,
      UTS_SANDBOX_GRANT_ISSUE_SCOPE,
      {
        session_id: binding.sessionKey,
        authorization_id: binding.authorizationId,
        allocation_id: binding.allocationId,
      } satisfies SandboxGrantEndRequest,
      input.ctx,
      'DELETE'
    );
    // Only 204 confirms the key is retired. Every refusal, the caller's or the issuer's, keeps the
    // end queued for a retry.
    if (answer.status !== 'ok') left.push(binding);
  }
  const retryAt = left.length === 0 ? null : now + RETRY_MS;
  await input.storage.put(UTS_SANDBOX_GRANT_KEY, { ...state, retiring: left, retryAt });
  return retryAt;
}

/** When the alarm must retry pending ends, or null. */
export async function sandboxGrantRetryAt(storage: Storage): Promise<number | null> {
  return (await readState(storage)).retryAt;
}

/** Makes `attemptId` the session's current route attempt; a new attempt replaces the last. */
export async function recordSandboxAttempt(storage: Storage, attemptId: string): Promise<void> {
  const state = await readState(storage);
  if (state.attempt === attemptId) return;
  await storage.put(UTS_SANDBOX_GRANT_KEY, { ...state, attempt: attemptId });
}

/**
 * The C5 state after a Stop, for the caller to write in the same storage write as its stop epoch,
 * or null when nothing changes. A Stop that names its attempt closes that attempt if it is
 * current and moves the grant reserved for it into the ends still owed; any other attempt and its
 * grant, such as a newer one on the same allocation, stay live. A Stop that names none fails
 * closed: it closes the current attempt and ends every stored grant, whatever its attempt.
 * A Stop the session learns of late, from a Sandbox status that names `survivingAttemptId` as its
 * current route, did not stop that attempt: it stays current with its grant, and only the other
 * attempts close and end.
 */
export async function sandboxStateAfterStop(
  storage: Storage,
  namedAttemptId: string | undefined,
  now: number,
  survivingAttemptId?: string
): Promise<{ key: string; value: State } | null> {
  if ((await storage.get<unknown>(UTS_SANDBOX_GRANT_KEY)) === undefined) return null;
  const state = await readState(storage);
  if (survivingAttemptId !== undefined) {
    const closes = state.attempt !== null && state.attempt !== survivingAttemptId;
    const retires = state.current !== null && state.current.attemptId !== survivingAttemptId;
    if (!closes && !retires) return null;
    if (retires && state.current !== null) invalidateBindingVerification(state.current);
    return {
      key: UTS_SANDBOX_GRANT_KEY,
      value: {
        ...state,
        attempt: closes ? null : state.attempt,
        current: retires ? null : state.current,
        retiring:
          retires && state.current !== null ? [...state.retiring, state.current] : state.retiring,
        retryAt: retires ? now : state.retryAt,
      },
    };
  }
  if (namedAttemptId === undefined) {
    // Unnamed: fail closed. The current attempt closes and every stored grant becomes an owed end.
    if (state.attempt === null && state.current === null) return null;
    if (state.current !== null) invalidateBindingVerification(state.current);
    return {
      key: UTS_SANDBOX_GRANT_KEY,
      value: {
        ...state,
        attempt: null,
        current: null,
        retiring: state.current === null ? state.retiring : [...state.retiring, state.current],
        retryAt: state.current === null ? state.retryAt : now,
      },
    };
  }
  const stoppedAttemptId = namedAttemptId;
  const closes = state.attempt === stoppedAttemptId;
  const retires = state.current?.attemptId === stoppedAttemptId;
  if (!closes && !retires) return null;
  if (retires && state.current !== null) invalidateBindingVerification(state.current);
  const value: State = { ...state, attempt: closes ? null : state.attempt };
  if (retires && state.current !== null) {
    value.current = null;
    value.retiring = [...state.retiring, state.current];
    value.retryAt = now;
  }
  return { key: UTS_SANDBOX_GRANT_KEY, value };
}
