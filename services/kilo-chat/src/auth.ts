import { DeviceSessionLookupError } from '@kilocode/worker-utils/device-session-auth';
import { createMiddleware } from 'hono/factory';
import {
  findKiloUserPepper,
  verifyKiloBearerAgainstCurrentPepper,
  type KiloUserPepperResult,
} from '@kilocode/worker-utils/kilo-token-auth';
import { extractBearerToken } from '@kilocode/worker-utils';
import { KILO_CHAT_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import { createUtsUserGate, stsFeedAuthFromEnv, type UtsUserGate } from '@kilocode/worker-uts-auth';
import { observeUserAuth } from '@kilocode/worker-utils/user-auth-observation';
import { honoExecutionCtx } from '@kilocode/worker-utils/sts-sender';
import { SecretUnavailableError } from '@kilocode/secrets-client';
import { logger } from './util/logger';
import { readKiloChatSecret } from './secrets';

export type AuthContext = {
  callerId: string;
  callerKind: 'user' | 'bot';
};

/** Seconds a client waits before it retries while the account check cannot answer. */
const ACCOUNT_CHECK_RETRY_AFTER_SECONDS = 5;

/** Seconds a client waits before it retries while STS cannot serve the signer. */
const SIGNER_RETRY_AFTER_SECONDS = 5;

/**
 * The UTS contract of the public user routes (`/v1/*`). The chat client sends one token for every
 * read and write, so the routes share one scope. They act for the caller alone: a token bound to
 * an organization or acting for someone else is refused (`@kilocode/worker-uts-auth`).
 */
export const kiloChatUserGate = createUtsUserGate({
  audience: KILO_CHAT_AUDIENCE,
  routes: { chat: { scope: 'kilo-chat:chat.use', requiresSession: true, org: 'forbidden' } },
});

/**
 * Public HTTP auth for kilo-chat — humans only. It accepts both bearer families: a legacy Kilo
 * JWT verified with NEXTAUTH_SECRET against the account's current pepper, or a UTS access token
 * for `kilo-chat:chat.use` from this environment's issuer. A UTS caller must still name an existing, unblocked account; conversation
 * membership and sandbox ownership stay with the routes.
 *
 * Bots (kiloclaw sandboxes) reach the bot surface via this Worker's RPC
 * methods (service binding from the kiloclaw worker). They never hit HTTP,
 * so this middleware has no bot-identity path.
 */
export function createAuthMiddleware(gate: UtsUserGate<'chat'> = kiloChatUserGate) {
  return createMiddleware<{ Bindings: Env; Variables: AuthContext }>(async (c, next) => {
    const token = extractBearerToken(c.req.header('authorization'));
    const ctx = honoExecutionCtx(c);
    const decision = await gate.decide(
      token,
      {
        environment: c.env.WORKER_ENV,
        feed: c.env.UTS_FEED,
        feedAuth: stsFeedAuthFromEnv(c.env, c.env.WORKER_ENV, 'kilo-chat'),
      },
      'chat',
      promise => ctx?.waitUntil(promise)
    );
    if (decision.kind === 'refused') {
      logger.warn('UTS bearer refused', { reason: decision.reason });
      return decision.response;
    }

    if (decision.kind === 'uts') {
      const userId = decision.caller.userId;
      let account: KiloUserPepperResult | null | undefined;
      try {
        account = await findKiloUserPepper(c.env.HYPERDRIVE.connectionString, userId);
      } catch {
        return c.json({ error: 'Account checks are temporarily unavailable' }, 503, {
          'cache-control': 'no-store',
          'retry-after': String(ACCOUNT_CHECK_RETRY_AFTER_SECONDS),
        });
      }
      if (!account || account.blocked) return c.json({ error: 'Unauthorized' }, 401);
      observeUserAuth('kilo-chat', 'chat.use', 'uts');
      c.set('callerId', userId);
      c.set('callerKind', 'user');
      logger.setTags({ callerId: userId, callerKind: 'user' });
      return next();
    }

    if (!token) {
      return c.json({ error: 'Unauthorized' }, 401);
    }

    // The STS client holds the bundle for its short TTL, so a rotated or withdrawn signer
    // reaches this check; a verifier-side per-isolate cache would pin the first value.
    let secret: string;
    try {
      secret = await readKiloChatSecret(c.env, 'NEXTAUTH_SECRET', ctx);
    } catch (error) {
      // A bundle STS did not serve is an outage to retry, not an invalid bearer. Missing,
      // ungranted and denied values stay 401: waiting cannot fix them.
      if (error instanceof SecretUnavailableError && error.retryable) {
        logger.warn('signer temporarily unavailable', { reason: error.reason });
        return c.json({ error: 'Signer is temporarily unavailable' }, 503, {
          'cache-control': 'no-store',
          'retry-after': String(SIGNER_RETRY_AFTER_SECONDS),
        });
      }
      return c.json({ error: 'Unauthorized' }, 401);
    }
    if (secret === '') return c.json({ error: 'Unauthorized' }, 401);
    try {
      const auth = await verifyKiloBearerAgainstCurrentPepper({
        token,
        nextAuthSecret: secret,
        workerEnv: c.env.WORKER_ENV,
        connectionString: c.env.HYPERDRIVE.connectionString,
        resourceAudience: { audience: KILO_CHAT_AUDIENCE, mode: 'allow-legacy' },
        onRefusal: reason => {
          if (reason === 'device_session_revoked')
            console.warn(
              JSON.stringify({ event: reason, receiver: 'kilo-chat', stage: 'legacy_auth' })
            );
        },
      });
      if (!auth) {
        return c.json({ error: 'Unauthorized' }, 401);
      }

      observeUserAuth('kilo-chat', 'chat.use', 'legacy');
      c.set('callerId', auth.userId);
      c.set('callerKind', 'user');
      logger.setTags({ callerId: auth.userId, callerKind: 'user' });
      return next();
    } catch (error) {
      if (error instanceof DeviceSessionLookupError) {
        console.error(
          JSON.stringify({
            event: 'device_session_check_failed',
            receiver: 'kilo-chat',
            stage: 'legacy_auth',
          })
        );
        return c.json({ error: 'Authentication is temporarily unavailable' }, 503, {
          'Retry-After': '5',
          'Cache-Control': 'no-store',
        });
      }
      return c.json({ error: 'Unauthorized' }, 401);
    }
  });
}

export const authMiddleware = createAuthMiddleware();
