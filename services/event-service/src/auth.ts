import { EVENT_SERVICE_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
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
import { z } from 'zod';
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

export const utsSessionSchema = z
  .object({
    sub: z.string().min(1),
    sid: z.string().min(1),
    issuedAt: z.number().int().nonnegative(),
    expiresAt: z.number().int().positive(),
    kid: z.string().min(1).optional(),
  })
  .refine(session => session.expiresAt > session.issuedAt);

export type UtsSessionMetadata = z.infer<typeof utsSessionSchema>;

export type AuthResult = {
  userId: string;
  deviceSessionId?: string;
  utsSession?: UtsSessionMetadata;
};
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

const UTS_SOCKET_HEADER_PREFIX = 'x-kilo-uts-';
const UTS_SOCKET_HEADER = {
  sub: 'x-kilo-uts-sub',
  sid: 'x-kilo-uts-sid',
  issuedAt: 'x-kilo-uts-issued-at',
  expiresAt: 'x-kilo-uts-expires-at',
  kid: 'x-kilo-uts-kid',
  checkedAt: 'x-kilo-uts-checked-at',
} as const;

export function stripUtsSocketHeaders(headers: Headers): void {
  for (const name of [...headers.keys()]) {
    if (name.toLowerCase().startsWith(UTS_SOCKET_HEADER_PREFIX)) headers.delete(name);
  }
}

export function setUtsSocketHeaders(
  headers: Headers,
  session: UtsSessionMetadata,
  checkedAt: number
): void {
  stripUtsSocketHeaders(headers);
  headers.set(UTS_SOCKET_HEADER.sub, session.sub);
  headers.set(UTS_SOCKET_HEADER.sid, session.sid);
  headers.set(UTS_SOCKET_HEADER.issuedAt, String(session.issuedAt));
  headers.set(UTS_SOCKET_HEADER.expiresAt, String(session.expiresAt));
  if (session.kid !== undefined) headers.set(UTS_SOCKET_HEADER.kid, session.kid);
  headers.set(UTS_SOCKET_HEADER.checkedAt, String(checkedAt));
}

export type ParsedUtsSocketHeaders =
  | { kind: 'none' }
  | { kind: 'invalid' }
  | { kind: 'ok'; session: UtsSessionMetadata; checkedAt: number };

function headerInteger(value: string | null, allowZero: boolean): number | null {
  if (value === null || !/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) return null;
  if (!allowZero && parsed === 0) return null;
  return parsed;
}

export function parseUtsSocketHeaders(
  headers: Headers | Readonly<Record<string, string | undefined>>
): ParsedUtsSocketHeaders {
  const entries: [string, string][] =
    headers instanceof Headers
      ? [...headers.entries()]
      : Object.entries(headers).flatMap(([name, value]) =>
          value === undefined ? [] : [[name, value] as [string, string]]
        );
  const values = new Map<string, string>();
  let seen = false;
  for (const [rawName, value] of entries) {
    const name = rawName.toLowerCase();
    if (!name.startsWith(UTS_SOCKET_HEADER_PREFIX)) continue;
    seen = true;
    if (values.has(name)) return { kind: 'invalid' };
    values.set(name, value);
  }
  if (!seen) return { kind: 'none' };
  for (const name of values.keys()) {
    if (!(Object.values(UTS_SOCKET_HEADER) as readonly string[]).includes(name)) {
      return { kind: 'invalid' };
    }
  }
  const sub = values.get(UTS_SOCKET_HEADER.sub);
  const sid = values.get(UTS_SOCKET_HEADER.sid);
  const issuedAt = headerInteger(values.get(UTS_SOCKET_HEADER.issuedAt) ?? null, true);
  const expiresAt = headerInteger(values.get(UTS_SOCKET_HEADER.expiresAt) ?? null, false);
  const checkedAt = headerInteger(values.get(UTS_SOCKET_HEADER.checkedAt) ?? null, false);
  const kid = values.get(UTS_SOCKET_HEADER.kid);
  if (
    sub === undefined ||
    sub === '' ||
    sid === undefined ||
    sid === '' ||
    issuedAt === null ||
    expiresAt === null ||
    checkedAt === null ||
    (kid !== undefined && kid === '')
  ) {
    return { kind: 'invalid' };
  }
  const parsed = utsSessionSchema.safeParse({
    sub,
    sid,
    issuedAt,
    expiresAt,
    ...(kid !== undefined ? { kid } : {}),
  });
  return parsed.success ? { kind: 'ok', session: parsed.data, checkedAt } : { kind: 'invalid' };
}

export function eventServiceGateEnv(env: BearerAuthEnv) {
  return {
    environment: env.WORKER_ENV,
    feed: env.UTS_FEED,
    feedAuth: stsFeedAuthFromEnv(env, env.WORKER_ENV, 'event-service'),
  };
}

export type UtsTicketSessionCheck =
  | { ok: true; feedHeadAt: number }
  | { ok: false; status: 401 }
  | { ok: false; status: 503; retryAfterSeconds: number };

/**
 * Rechecks a consumed UTS connection ticket against the live revocation feed before the socket is
 * opened. The ticket has already been authenticated at mint time; this only asks whether its
 * session, signing key and subject remain valid and whether its token has not expired.
 */
export async function checkUtsTicketSession(
  userId: string,
  utsSession: UtsSessionMetadata,
  env: BearerAuthEnv,
  waitUntil: (promise: Promise<unknown>) => void
): Promise<UtsTicketSessionCheck> {
  const parsed = utsSessionSchema.safeParse(utsSession);
  if (!parsed.success || parsed.data.sub !== userId || parsed.data.expiresAt * 1000 <= Date.now()) {
    return { ok: false, status: 401 };
  }
  const gateEnv = eventServiceGateEnv(env);
  let result: Awaited<ReturnType<UtsUserGate<'connectTicket'>['checkTokenRecord']>>;
  try {
    result =
      parsed.data.kid !== undefined
        ? await eventServiceUserGate.checkTokenRecord(
            {
              sub: parsed.data.sub,
              sid: parsed.data.sid,
              issuedAt: parsed.data.issuedAt,
              kid: parsed.data.kid,
            },
            gateEnv,
            waitUntil,
            'refresh'
          )
        : await eventServiceUserGate.checkSession(
            {
              sub: parsed.data.sub,
              sid: parsed.data.sid,
              issuedAt: parsed.data.issuedAt,
            },
            gateEnv,
            { waitUntil, feed: 'refresh' }
          );
  } catch {
    return { ok: false, status: 503, retryAfterSeconds: ACCOUNT_CHECK_RETRY_AFTER_SECONDS };
  }
  if (!result.ok) {
    if (result.status === 401) return { ok: false, status: 401 };
    return {
      ok: false,
      status: 503,
      retryAfterSeconds: result.retryAfterSeconds ?? ACCOUNT_CHECK_RETRY_AFTER_SECONDS,
    };
  }
  if (parsed.data.expiresAt * 1000 <= Date.now()) return { ok: false, status: 401 };
  if (typeof result.feedHeadAt !== 'number' || !Number.isFinite(result.feedHeadAt)) {
    return { ok: false, status: 503, retryAfterSeconds: ACCOUNT_CHECK_RETRY_AFTER_SECONDS };
  }
  return { ok: true, feedHeadAt: result.feedHeadAt };
}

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
  | ({ outcome: 'user' } & AuthResult)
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
  const nowSeconds = Math.floor(Date.now() / 1000);
  const expiresAt = decision.claims.exp;
  const sid = decision.caller.sessionId ?? decision.claims.sid;
  const utsSession = utsSessionSchema.safeParse({
    sub: userId,
    sid,
    issuedAt: decision.claims.iat,
    expiresAt,
    ...(decision.kid !== undefined ? { kid: decision.kid } : {}),
  });
  if (expiresAt <= nowSeconds || !utsSession.success) return { outcome: 'unauthorized' };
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
    ? { outcome: 'user', userId, utsSession: utsSession.data }
    : { outcome: 'unauthorized' };
}
