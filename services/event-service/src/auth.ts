import { EVENT_SERVICE_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import {
  findKiloUserPepper,
  type GetKiloUserPepper,
  type KiloUserPepperResult,
  verifyKiloBearerAgainstCurrentPepper,
} from '@kilocode/worker-utils/kilo-token-auth';
import {
  createUtsUserGate,
  type UtsFeedBinding,
  type UtsUserGate,
} from '@kilocode/worker-uts-auth';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  logSecretUnavailable,
  readEventServiceSecret,
  secretRefusal,
  secretsSourceLabel,
  type GuardRoute,
  type SecretRefusal,
} from './secrets';
import { secretsComparison, type SecretsCompareEnv } from './secrets-compare';

export type AuthResult = { userId: string };
export type AuthEnv = Pick<Env, 'WORKER_ENV'> &
  SecretsCompareEnv & {
    HYPERDRIVE: Pick<Env['HYPERDRIVE'], 'connectionString'>;
  };
export type AuthenticateTokenOptions = {
  getUserPepper?: GetKiloUserPepper;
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
  // The exact value this call's own read handed the verifier. It stays `undefined` when the
  // verifier answers from its isolate cache, and is never cached or served from here.
  let selected: string | undefined;
  const auth = await verifyKiloBearerAgainstCurrentPepper({
    token,
    // A lazy binding, not an eager read: the verifier caches the resolved value by name for the
    // isolate, so one read serves every later request whichever source `SECRETS_SOURCE` selects.
    nextAuthSecret: {
      get: async () => {
        let value: string;
        try {
          value = await readEventServiceSecret(env, 'NEXTAUTH_SECRET', options.ctx);
        } catch (error) {
          logSignerUnavailable(env, secretRefusal(env, 'NEXTAUTH_SECRET', error));
          throw error;
        }
        if (value === '') logSignerUnavailable(env, 'empty');
        else selected = value;
        return value;
      },
    },
    workerEnv: env.WORKER_ENV,
    connectionString: env.HYPERDRIVE.connectionString,
    resourceAudience: { audience: EVENT_SERVICE_AUDIENCE, mode: 'allow-legacy' },
    ...(options.getUserPepper ? { getUserPepper: options.getUserPepper } : {}),
  });
  if (!auth) return null;
  // At most one background check per isolate when enabled (src/secrets-compare.ts), and only on an
  // acceptance whose own read supplied the verified value; a cache-only acceptance leaves it armed.
  // It never changes this answer.
  if (selected !== undefined) {
    secretsComparison.admitted(env, options.ctx, { route: ROUTE, selected });
  }
  return auth;
}

export type BearerAuthEnv = AuthEnv & {
  USER_BEARER_ACCEPT?: string;
  UTS_FEED?: UtsFeedBinding;
};

export type BearerAuthResult =
  | { outcome: 'user'; userId: string }
  | { outcome: 'unauthorized' }
  /** A UTS answer to send as is: 401/403 with the challenge, 503 with Retry-After, or 500. */
  | { outcome: 'refused'; response: Response };

/**
 * The bearer of `POST /connect-ticket`, by `USER_BEARER_ACCEPT` (default `legacy-only`): the legacy
 * Kilo JWT, or a UTS access token for `event-service:events.subscribe` whose account still exists
 * and is not blocked. A legacy failure stays `unauthorized` and a legacy dependency failure still
 * throws, as before.
 */
export async function authenticateBearer(
  token: string | null,
  env: BearerAuthEnv,
  options: AuthenticateTokenOptions & { gate?: UtsUserGate<'connectTicket'> } = {}
): Promise<BearerAuthResult> {
  const gate = options.gate ?? eventServiceUserGate;
  const { ctx } = options;
  const decision = await gate.decide(
    token,
    { mode: env.USER_BEARER_ACCEPT, environment: env.WORKER_ENV, feed: env.UTS_FEED },
    'connectTicket',
    promise => ctx?.waitUntil(promise)
  );
  if (decision.kind === 'refused') return { outcome: 'refused', response: decision.response };
  if (decision.kind === 'legacy') {
    const auth = await authenticateToken(token, env, options);
    return auth ? { outcome: 'user', userId: auth.userId } : { outcome: 'unauthorized' };
  }

  const userId = decision.caller.userId;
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
  return account && !account.blocked ? { outcome: 'user', userId } : { outcome: 'unauthorized' };
}
