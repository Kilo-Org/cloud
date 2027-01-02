import { EVENT_SERVICE_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import type { KiloTokenPayload } from '@kilocode/worker-utils/kilo-token';
import {
  findKiloUserPepper,
  findKiloUserPepperWithDeviceSession,
  type GetKiloUserPepper,
  type GetActiveDeviceSession,
  type KiloBearerRefusal,
  type KiloUserPepperResult,
  verifyKiloBearerAgainstCurrentPepper,
} from '@kilocode/worker-utils/kilo-token-auth';
import { type UtsFeedBinding, type UtsUserGate } from '@kilocode/worker-uts-auth';
import { findActiveDeviceSession } from '@kilocode/worker-utils/device-session-auth';
import { observeUserAuth } from '@kilocode/worker-utils/user-auth-observation';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  logSecretUnavailable,
  readEventServiceSecret,
  secretRefusal,
  secretsSourceLabel,
  type EventServiceSecretsEnv,
  type GuardRoute,
  type SecretRefusal,
} from './secrets';
import { eventServiceFeedEnv, eventServiceUserGate, type UtsSession } from './uts-session';

export { eventServiceUserGate };

export class DeviceSessionCheckError extends Error {}

export type AccountLookupTimeoutReason = 'account_query_timeout' | 'account_connect_timeout';

export class AccountLookupTimeoutError extends Error {
  readonly reason: AccountLookupTimeoutReason;

  constructor(reason: AccountLookupTimeoutReason) {
    super('Account lookup timed out');
    this.name = 'AccountLookupTimeoutError';
    this.reason = reason;
  }
}

const ACCOUNT_TIMEOUT_REASON_BY_MESSAGE = new Map<string, AccountLookupTimeoutReason>([
  ['Query read timeout', 'account_query_timeout'],
  ['Connection terminated due to connection timeout', 'account_connect_timeout'],
  ['timeout exceeded when trying to connect', 'account_connect_timeout'],
  ['timeout expired', 'account_connect_timeout'],
]);

function accountLookupTimeoutReason(error: unknown): AccountLookupTimeoutReason | null {
  const seen = new Set<object>();
  let current: unknown = error;
  for (let depth = 0; depth < 8; depth += 1) {
    if (typeof current !== 'object' || current === null || seen.has(current)) return null;
    seen.add(current);
    if (current instanceof AccountLookupTimeoutError) return current.reason;
    if ('code' in current && current.code === 'ETIMEDOUT') return 'account_connect_timeout';
    const message =
      'message' in current && typeof current.message === 'string' ? current.message : '';
    const reason = ACCOUNT_TIMEOUT_REASON_BY_MESSAGE.get(message);
    if (reason !== undefined) return reason;
    current = 'cause' in current ? current.cause : undefined;
  }
  return null;
}

async function findKiloUserPepperWithTimeoutClassification(
  connectionString: string,
  userId: string
): Promise<KiloUserPepperResult | null | undefined> {
  try {
    return await findKiloUserPepper(connectionString, userId);
  } catch (error) {
    const reason = accountLookupTimeoutReason(error);
    if (reason !== null) throw new AccountLookupTimeoutError(reason);
    throw error;
  }
}

export type AuthResult = { userId: string; deviceSessionId?: string; utsSession?: UtsSession };
export type AuthEnv = Pick<Env, 'WORKER_ENV'> &
  EventServiceSecretsEnv & {
    HYPERDRIVE: Pick<Env['HYPERDRIVE'], 'connectionString'>;
  };
export type AuthenticateTokenOptions = {
  getUserPepper?: GetKiloUserPepper;
  getActiveDeviceSession?: GetActiveDeviceSession;
  /** The invocation's context, so a bundle revalidation runs under its `waitUntil`. */
  ctx?: SecretsExecutionContext;
  allowVerifiedPayload?: (payload: KiloTokenPayload) => boolean | Promise<boolean>;
};

/** Seconds a client waits before it retries while the account check cannot answer. */
const ACCOUNT_CHECK_RETRY_AFTER_SECONDS = 5;

/** The fixed route label: `POST /connect-ticket` is this check's one caller. */
const ROUTE: GuardRoute = 'connect_ticket';

function logDeviceSessionCheckFailed(): void {
  console.error(
    JSON.stringify({
      event: 'device_session_check_failed',
      receiver: 'event-service',
      stage: 'legacy_auth',
    })
  );
}

function logAccountCheckFailed(error: unknown): void {
  const reason = accountLookupTimeoutReason(error);
  console.error(
    JSON.stringify({
      event: 'account_check_failed',
      receiver: 'event-service',
      stage: 'uts_account',
      errorClass: error instanceof Error ? error.name : typeof error,
      ...(reason !== null ? { reason } : {}),
    })
  );
}

function logSignerUnavailable(env: AuthEnv, reason: SecretRefusal): void {
  logSecretUnavailable({
    route: ROUTE,
    secret: 'NEXTAUTH_SECRET',
    source: secretsSourceLabel(env),
    reason,
  });
}

/**
 * The legacy bearer: a Kilo JWT checked against the account's current pepper.
 *
 * A failed or empty signer read logs one line of fixed labels (route, secret name, source,
 * reason); it changes neither the answer nor the error. A refused bearer logs nothing here: the
 * route's duration line already counts every 401, and a per-401 line would repeat it millions of
 * times a day.
 */
export async function authenticateToken(
  token: string | null,
  env: AuthEnv,
  options: AuthenticateTokenOptions = {}
): Promise<AuthResult | null> {
  if (!token) return null;
  // Read the signer on every request from the source `WORKER_ENV` fixes. The STS client holds the
  // bundle for its short TTL, so a rotated or withdrawn secret reaches this check; a verifier-side
  // per-isolate cache would pin the first value for the isolate's whole life.
  let secret: string;
  try {
    secret = await readEventServiceSecret(env, 'NEXTAUTH_SECRET', options.ctx);
  } catch (error) {
    logSignerUnavailable(env, secretRefusal(env, 'NEXTAUTH_SECRET', error));
    throw error;
  }
  if (secret === '') {
    logSignerUnavailable(env, 'empty');
    throw new Error('NEXTAUTH_SECRET is not configured');
  }
  const customLookup =
    options.getUserPepper !== undefined || options.getActiveDeviceSession !== undefined;
  const auth = await verifyKiloBearerAgainstCurrentPepper({
    token,
    nextAuthSecret: secret,
    workerEnv: env.WORKER_ENV,
    connectionString: env.HYPERDRIVE.connectionString,
    resourceAudience: { audience: EVENT_SERVICE_AUDIENCE, mode: 'allow-legacy' },
    ...(options.allowVerifiedPayload ? { allowVerifiedPayload: options.allowVerifiedPayload } : {}),
    ...(customLookup
      ? {
          ...(options.getUserPepper ? { getUserPepper: options.getUserPepper } : {}),
          getActiveDeviceSession: async (...args) => {
            try {
              return await (options.getActiveDeviceSession ?? findActiveDeviceSession)(...args);
            } catch {
              logDeviceSessionCheckFailed();
              throw new DeviceSessionCheckError('Device session check failed');
            }
          },
        }
      : {
          getUserPepper: findKiloUserPepperWithTimeoutClassification,
          getUserAuthWithDeviceSession: async (connectionString, userId, deviceSessionId) => {
            try {
              return await findKiloUserPepperWithDeviceSession(
                connectionString,
                userId,
                deviceSessionId
              );
            } catch {
              logDeviceSessionCheckFailed();
              throw new DeviceSessionCheckError('Device session check failed');
            }
          },
        }),
    onRefusal: (reason: KiloBearerRefusal) => {
      if (reason === 'device_session_revoked') {
        console.warn(
          JSON.stringify({ event: reason, receiver: 'event-service', stage: 'legacy_auth' })
        );
      }
    },
  });
  if (auth) observeUserAuth('event-service', 'events.subscribe', 'legacy');
  return auth;
}

export type BearerAuthEnv = AuthEnv & {
  UTS_FEED?: UtsFeedBinding;
};

export type BearerAuthStage = 'bearer_gate' | 'legacy_auth' | 'uts_account';

export type BearerAuthResult =
  | ({ outcome: 'user' } & AuthResult)
  | { outcome: 'unauthorized' }
  | { outcome: 'rate_limited' }
  /** A UTS answer to send as is: 401/403 with the challenge, 503 with Retry-After, or 500. */
  | { outcome: 'refused'; response: Response };

/**
 * The bearer of `POST /connect-ticket`: the legacy Kilo JWT, or a UTS access token for
 * `event-service:events.subscribe` whose account still exists and is not blocked. A legacy failure stays `unauthorized` and a legacy dependency failure still
 * throws, as before.
 */
export async function authenticateBearer(
  token: string | null,
  env: BearerAuthEnv,
  options: AuthenticateTokenOptions & {
    gate?: UtsUserGate<'connectTicket'>;
    onStage?: (stage: BearerAuthStage) => void;
    /** Runs after cryptographic verification and before any account lookup; false rate-limits. */
    beforeAccountLookup?: (userId: string) => boolean | Promise<boolean>;
  } = {}
): Promise<BearerAuthResult> {
  const gate = options.gate ?? eventServiceUserGate;
  const { ctx } = options;
  options.onStage?.('bearer_gate');
  const decision = await gate.decide(token, eventServiceFeedEnv(env), 'connectTicket', promise =>
    ctx?.waitUntil(promise)
  );
  if (decision.kind === 'refused') return { outcome: 'refused', response: decision.response };
  if (decision.kind === 'legacy') {
    options.onStage?.('legacy_auth');
    let rateLimited = false;
    const { beforeAccountLookup, allowVerifiedPayload } = options;
    const markBefore = (allowed: boolean): boolean => {
      if (!allowed) rateLimited = true;
      return allowed;
    };
    const checkBefore = (payload: KiloTokenPayload): boolean | Promise<boolean> => {
      if (!beforeAccountLookup) return true;
      const allowed = beforeAccountLookup(payload.kiloUserId);
      return typeof allowed === 'boolean' ? markBefore(allowed) : allowed.then(markBefore);
    };
    const composedAllowVerifiedPayload =
      beforeAccountLookup || allowVerifiedPayload
        ? (payload: KiloTokenPayload): boolean | Promise<boolean> => {
            if (!allowVerifiedPayload) return checkBefore(payload);
            const allowed = allowVerifiedPayload(payload);
            if (typeof allowed === 'boolean') return allowed ? checkBefore(payload) : false;
            return allowed.then(value => (value ? checkBefore(payload) : false));
          }
        : undefined;
    const auth = await authenticateToken(token, env, {
      ...options,
      ...(composedAllowVerifiedPayload
        ? { allowVerifiedPayload: composedAllowVerifiedPayload }
        : {}),
    });
    if (rateLimited) return { outcome: 'rate_limited' };
    return auth
      ? {
          outcome: 'user',
          userId: auth.userId,
          ...(auth.deviceSessionId ? { deviceSessionId: auth.deviceSessionId } : {}),
        }
      : { outcome: 'unauthorized' };
  }

  options.onStage?.('uts_account');
  const userId = decision.caller.userId;
  if (decision.claims.exp * 1000 <= Date.now()) {
    return { outcome: 'unauthorized' };
  }
  if (options.beforeAccountLookup) {
    const allowed = await options.beforeAccountLookup(userId);
    if (!allowed) return { outcome: 'rate_limited' };
  }
  let account: KiloUserPepperResult | null | undefined;
  try {
    account = await (options.getUserPepper ?? findKiloUserPepper)(
      env.HYPERDRIVE.connectionString,
      userId
    );
  } catch (error) {
    logAccountCheckFailed(error);
    return {
      outcome: 'refused',
      response: Response.json(
        { error: 'Account checks are temporarily unavailable' },
        {
          status: 503,
          headers: {
            'cache-control': 'no-store',
            'retry-after': String(ACCOUNT_CHECK_RETRY_AFTER_SECONDS),
          },
        }
      ),
    };
  }
  if (!account || account.blocked || decision.claims.exp * 1000 <= Date.now()) {
    return { outcome: 'unauthorized' };
  }
  observeUserAuth('event-service', 'events.subscribe', 'uts');
  return {
    outcome: 'user',
    userId,
    utsSession: {
      sub: userId,
      sid: decision.caller.sessionId,
      issuedAt: decision.claims.iat,
      expiresAt: decision.claims.exp,
      ...(decision.kid !== undefined ? { kid: decision.kid } : {}),
    },
  };
}
