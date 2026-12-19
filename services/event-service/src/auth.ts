import { EVENT_SERVICE_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import { z } from 'zod';
import {
  findKiloUserPepper,
  findKiloUserPepperWithDeviceSession,
  type GetKiloUserPepper,
  type GetActiveDeviceSession,
  type KiloBearerRefusal,
  type KiloUserPepperResult,
  verifyKiloBearerAgainstCurrentPepper,
} from '@kilocode/worker-utils/kilo-token-auth';
import {
  createUtsUserGate,
  stsFeedAuthFromEnv,
  type UtsFeedBinding,
  type UtsUserGate,
} from '@kilocode/worker-uts-auth';
import { findActiveDeviceSession } from '@kilocode/worker-utils/device-session-auth';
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

export class DeviceSessionCheckError extends Error {}

export type AuthResult = { userId: string; deviceSessionId?: string };

const UTS_SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A UTS-authenticated WebSocket may live at most this long after its authorization. */
export const UTS_MAX_AUTHORIZATION_MS = 12 * 60 * 60 * 1000;

/** How long a signed revocation-feed head confirms a UTS session without another refresh. */
export const UTS_REVOCATION_FRESHNESS_MS = 30_000;

export function isFreshUtsFeedHead(feedHeadAt: number, now: number): boolean {
  return (
    Number.isSafeInteger(feedHeadAt) &&
    feedHeadAt > 0 &&
    feedHeadAt + UTS_REVOCATION_FRESHNESS_MS > now &&
    feedHeadAt <= now + UTS_REVOCATION_FRESHNESS_MS
  );
}

/** Verified UTS access-token metadata carried from `POST /connect-ticket` to the session object. */
export const utsSessionSchema = z.object({
  sub: z.string().min(1).max(255),
  sid: z.string().regex(UTS_SESSION_ID_PATTERN),
  issuedAt: z.number().int().positive(),
  expiresAt: z.number().int().positive(),
  kid: z.string().min(1).max(255).optional(),
});

export type UtsSessionMetadata = z.infer<typeof utsSessionSchema>;

/**
 * Query parameters the Worker forwards to `UserSessionDO` after verifying a ticket's UTS session.
 * Every name is deleted from the upstream URL before the verified values are set, so a client can
 * never inject or override session metadata.
 */
export const UTS_SESSION_QUERY_PARAMS = {
  sub: 'utsSub',
  sid: 'utsSid',
  issuedAt: 'utsIssuedAt',
  expiresAt: 'utsExpiresAt',
  kid: 'utsKid',
  feedHeadAt: 'utsFeedHeadAt',
} as const;

/** Every spelling accepted from the Worker and stripped from client query strings. */
export const UTS_SESSION_QUERY_PARAM_ALIASES = {
  sub: ['utsSub', 'utsSessionSub', 'uts_sub', 'uts_session_sub'],
  sid: ['utsSid', 'utsSessionSid', 'uts_sid', 'uts_session_sid'],
  issuedAt: ['utsIssuedAt', 'utsSessionIssuedAt', 'uts_issued_at', 'uts_session_issued_at'],
  expiresAt: ['utsExpiresAt', 'utsSessionExpiresAt', 'uts_expires_at', 'uts_session_expires_at'],
  kid: ['utsKid', 'utsSessionKid', 'uts_kid', 'uts_session_kid'],
  feedHeadAt: [
    'utsFeedHeadAt',
    'utsSessionFeedHeadAt',
    'uts_feed_head_at',
    'uts_session_feed_head_at',
  ],
} as const;

export const UTS_SESSION_QUERY_PARAM_NAMES: readonly string[] = [
  ...new Set(Object.values(UTS_SESSION_QUERY_PARAM_ALIASES).flat()),
];
export type AuthEnv = Pick<Env, 'WORKER_ENV'> &
  EventServiceSecretsEnv & {
    HYPERDRIVE: Pick<Env['HYPERDRIVE'], 'connectionString'>;
  };
export type AuthenticateTokenOptions = {
  getUserPepper?: GetKiloUserPepper;
  getActiveDeviceSession?: GetActiveDeviceSession;
  /** The invocation's context, so a bundle revalidation runs under its `waitUntil`. */
  ctx?: SecretsExecutionContext;
};

/** Seconds a client waits before it retries while the account check cannot answer. */
const ACCOUNT_CHECK_RETRY_AFTER_SECONDS = 5;

/**
 * The UTS contract of `POST /connect-ticket`: the ticket opens the caller's own event stream, so a
 * token bound to an organization or acting for someone else is refused.
 */
export const eventServiceUserGate = createUtsUserGate({
  audience: EVENT_SERVICE_AUDIENCE,
  routes: {
    connectTicket: {
      scope: 'event-service:events.subscribe',
      requiresSession: true,
      org: 'forbidden',
    },
  },
});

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
  return verifyKiloBearerAgainstCurrentPepper({
    token,
    nextAuthSecret: secret,
    workerEnv: env.WORKER_ENV,
    connectionString: env.HYPERDRIVE.connectionString,
    resourceAudience: { audience: EVENT_SERVICE_AUDIENCE, mode: 'allow-legacy' },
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
}

export type BearerAuthEnv = AuthEnv & {
  UTS_FEED?: UtsFeedBinding;
};

export type BearerAuthStage = 'bearer_gate' | 'legacy_auth' | 'uts_account';

export type BearerAuthResult =
  | ({ outcome: 'user' } & AuthResult & { utsSession?: UtsSessionMetadata })
  | { outcome: 'unauthorized' }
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
  } = {}
): Promise<BearerAuthResult> {
  const gate = options.gate ?? eventServiceUserGate;
  const { ctx } = options;
  options.onStage?.('bearer_gate');
  const decision = await gate.decide(
    token,
    {
      environment: env.WORKER_ENV,
      feed: env.UTS_FEED,
      feedAuth: stsFeedAuthFromEnv(env, env.WORKER_ENV, 'event-service'),
    },
    'connectTicket',
    promise => ctx?.waitUntil(promise)
  );
  if (decision.kind === 'refused') return { outcome: 'refused', response: decision.response };
  if (decision.kind === 'legacy') {
    options.onStage?.('legacy_auth');
    const auth = await authenticateToken(token, env, options);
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
  const utsSession: UtsSessionMetadata = {
    sub: userId,
    sid: decision.caller.sessionId,
    issuedAt: decision.claims.iat,
    expiresAt: decision.claims.exp,
    ...(decision.kid !== undefined && { kid: decision.kid }),
  };
  let account: KiloUserPepperResult | null | undefined;
  try {
    account = await (options.getUserPepper ?? findKiloUserPepper)(
      env.HYPERDRIVE.connectionString,
      userId
    );
  } catch {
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
  return account && !account.blocked
    ? { outcome: 'user', userId, utsSession }
    : { outcome: 'unauthorized' };
}

export type UtsSessionCheckResult = Awaited<
  ReturnType<UtsUserGate<'connectTicket'>['checkTokenRecord']>
>;

/**
 * Recheck a previously verified UTS session against the revocation feed. Used by `GET /connect`
 * (fresh refresh before upgrade) and by `UserSessionDO` (periodic freshness rechecks). A missing
 * signing key id falls back to the session check, which applies the same revocation rules.
 */
export async function checkUtsSession(
  session: UtsSessionMetadata,
  env: BearerAuthEnv,
  options: {
    gate?: UtsUserGate<'connectTicket'>;
    feed?: 'refresh' | 'held-only';
    waitUntil?: (work: Promise<unknown>) => void;
  } = {}
): Promise<UtsSessionCheckResult> {
  const gate = options.gate ?? eventServiceUserGate;
  const waitUntil = options.waitUntil ?? (() => undefined);
  const record = { sub: session.sub, sid: session.sid, issuedAt: session.issuedAt };
  const userEnv = {
    environment: env.WORKER_ENV,
    feed: env.UTS_FEED,
    feedAuth: stsFeedAuthFromEnv(env, env.WORKER_ENV, 'event-service'),
  };
  if (session.kid !== undefined) {
    return gate.checkTokenRecord({ ...record, kid: session.kid }, userEnv, waitUntil, options.feed);
  }
  return gate.checkSession(record, userEnv, {
    waitUntil,
    ...(options.feed !== undefined && { feed: options.feed }),
  });
}
