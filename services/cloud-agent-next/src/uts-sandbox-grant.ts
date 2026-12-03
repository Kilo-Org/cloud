import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import {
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

/**
 * The Cloud Agent side of the sandbox grant (contract C5). With `SANDBOX_GRANT_ISSUER=uts` the
 * Session DO records one UTS grant when an allocation admits its runtime handle, and the broker
 * mints each destination's token from that grant instead of from the backing session token. A
 * destination without a sandbox scope keeps its existing token. Unset or `legacy` changes nothing.
 */
export type SandboxGrantEnv = UtsLocalCredentialsEnv & { SANDBOX_GRANT_ISSUER?: string };

export const UTS_SANDBOX_GRANT_KEY = 'uts_sandbox_grant';

/** The one destination UTS approves for a sandbox broker today. */
const DESTINATION_SCOPES: Partial<Record<RuntimeTokenDestination, string>> = {
  'kilo-gateway': 'kilo-gateway:inference',
};
const GRANT_SCOPES = [...new Set(Object.values(DESTINATION_SCOPES))].sort();

const RETRY_MS = 60_000;
/** Covers a pending issue still in flight and the clock gap between this Worker and UTS. */
const EXPIRY_MARGIN_MS = 10 * 60_000;

/**
 * One grant this session reserved. The key, account and binding are stored before UTS is asked,
 * so an issue whose answer is lost can still be found (a repeated issue answers the same grant)
 * and ended. `grantId` is null until UTS answers. `liveUntil` is when UTS ends the grant on its own
 * at the latest: the answer's arrival plus its lifetime, or for a pending issue the reservation
 * plus its lifetime and the request timeout.
 */
const BindingSchema = z.strictObject({
  sessionKey: z.string().min(1).max(256),
  sub: z.string().min(1),
  org: z.string().min(1).nullable(),
  authorizationId: z.string().min(1),
  allocationId: z.string().min(1),
  grantId: z.uuid().nullable(),
  liveUntil: z.number().int().positive(),
});
type Binding = z.infer<typeof BindingSchema>;

const StateSchema = z.strictObject({
  generation: z.number().int().nonnegative(),
  current: BindingSchema.nullable(),
  retiring: z.array(BindingSchema),
  retryAt: z.number().int().positive().nullable(),
});
type State = z.infer<typeof StateSchema>;

type Storage = {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
};

const EMPTY: State = { generation: 0, current: null, retiring: [], retryAt: null };

async function readState(storage: Storage): Promise<State> {
  const parsed = StateSchema.safeParse(await storage.get<unknown>(UTS_SANDBOX_GRANT_KEY));
  return parsed.success ? parsed.data : EMPTY;
}

type IssueOutcome = { grantId: string } | 'refused' | 'unavailable';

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
  // `access_denied` refuses the grant itself (inactive account, removed membership, or a key whose
  // grant ended or expired), so no live grant has this key. Any other refusal is the caller's.
  if (answer.status === 'denied')
    return answer.error === 'access_denied' ? 'refused' : 'unavailable';
  if (answer.status !== 'ok') return 'unavailable';
  const issued = SandboxGrantResponseSchema.safeParse(answer.body);
  return issued.success ? { grantId: issued.data.grant_id } : 'unavailable';
}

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
 * for this allocation; `unavailable` is retryable. Either fails the handle.
 */
export async function admitSandboxGrant(input: {
  env: SandboxGrantEnv;
  ctx?: SecretsExecutionContext;
  storage: Storage;
  sessionId: string;
  authorization: RuntimeAuthorization;
  allocationId: string;
  now?: number;
}): Promise<'admitted' | 'refused' | 'unavailable'> {
  const now = input.now ?? Date.now();
  const { authorization } = input;
  // The grant acts for the owner alone; a delegated actor has no sandbox grant.
  if (
    authorization.state !== 'active' ||
    authorization.userId !== authorization.authorizationUserId
  )
    return 'refused';
  const ttl = Math.min(
    UTS_SANDBOX_GRANT_MAX_TTL_SECONDS,
    Math.floor((Date.parse(authorization.delegationExpiresAt) - now) / 1000)
  );
  if (!(ttl >= UTS_SANDBOX_GRANT_MIN_TTL_SECONDS)) return 'refused';

  let state = await readState(input.storage);
  let binding = state.current;
  const same =
    binding !== null &&
    binding.authorizationId === authorization.id &&
    binding.allocationId === input.allocationId &&
    binding.liveUntil > now;
  if (same && binding?.grantId !== null) return 'admitted';
  if (!same || binding === null) {
    // Reserve a fresh key, and keep any earlier grant for its end, before UTS is asked.
    const retiring = state.current === null ? state.retiring : [...state.retiring, state.current];
    binding = {
      sessionKey: `${input.sessionId}:${state.generation}`,
      sub: authorization.userId,
      org: authorization.organizationId ?? null,
      authorizationId: authorization.id,
      allocationId: input.allocationId,
      grantId: null,
      liveUntil: now + ttl * 1000 + EXPIRY_MARGIN_MS,
    };
    state = {
      generation: state.generation + 1,
      current: binding,
      retiring,
      retryAt: retiring.length > 0 ? now : state.retryAt,
    };
    await input.storage.put(UTS_SANDBOX_GRANT_KEY, state);
  }

  const outcome = await issue(input.env, input.ctx, binding, ttl);
  // UTS starts the lifetime when it commits, before its answer arrives.
  const receivedAt = input.now ?? Date.now();
  if (outcome === 'unavailable') return 'unavailable';
  if (outcome === 'refused') {
    await input.storage.put(UTS_SANDBOX_GRANT_KEY, { ...state, current: null });
    return 'refused';
  }
  await input.storage.put(UTS_SANDBOX_GRANT_KEY, {
    ...state,
    current: { ...binding, grantId: outcome.grantId, liveUntil: receivedAt + ttl * 1000 },
  });
  return 'admitted';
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
    held.liveUntil <= now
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
 * recorded until UTS confirms it (the end, or that no grant has the binding), or until UTS has
 * certainly expired the grant itself; the answer is the next retry time, or null when none remain.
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
    state = { ...state, current: null, retiring: [...state.retiring, state.current], retryAt: now };
    await input.storage.put(UTS_SANDBOX_GRANT_KEY, state);
  }
  if (state.retiring.length === 0) return null;
  const left: Binding[] = [];
  for (const binding of state.retiring) {
    if (binding.liveUntil + EXPIRY_MARGIN_MS <= now) continue;
    let grantId = binding.grantId;
    if (grantId === null) {
      // The issue's answer was lost: asking again answers the grant UTS holds for this key.
      const outcome = await issue(input.env, input.ctx, binding, UTS_SANDBOX_GRANT_MIN_TTL_SECONDS);
      if (outcome === 'refused') continue;
      if (outcome === 'unavailable') {
        left.push(binding);
        continue;
      }
      grantId = outcome.grantId;
    }
    const answer = await requestUtsLocalCredential(
      input.env,
      UTS_SANDBOX_GRANT_PATH,
      UTS_SANDBOX_GRANT_ISSUE_SCOPE,
      {
        grant_id: grantId,
        session_id: binding.sessionKey,
        authorization_id: binding.authorizationId,
        allocation_id: binding.allocationId,
      },
      input.ctx,
      'DELETE'
    );
    // 204 ended it; `access_denied` means UTS holds no grant with this binding. Anything else,
    // a refused caller included, keeps the end for a retry.
    const ended =
      answer.status === 'ok' || (answer.status === 'denied' && answer.error === 'access_denied');
    if (!ended) left.push({ ...binding, grantId });
  }
  const retryAt = left.length === 0 ? null : now + RETRY_MS;
  await input.storage.put(UTS_SANDBOX_GRANT_KEY, { ...state, retiring: left, retryAt });
  return retryAt;
}

/** When the alarm must retry pending ends, or null. */
export async function sandboxGrantRetryAt(storage: Storage): Promise<number | null> {
  return (await readState(storage)).retryAt;
}
