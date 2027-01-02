import { Hono } from 'hono';
import {
  STS_KILOCLAW_PLATFORM_GMAIL_OIDC_READ,
  requireWorkerEnvironment,
} from '@kilocode/sts-contracts';
import { readBoundedStream } from '@kilocode/worker-utils/bounded-stream-reader';
import { honoExecutionCtx } from '@kilocode/worker-utils/sts-sender';
import { z } from 'zod';
import type { HonoContext } from '../types';
import { verifyOidcToken } from '../auth/oidc';
import { parseTraceContext, toQueueTraceCarrier, traceHeaders, traceLogFields } from '../trace';
import {
  PlatformCredentialError,
  kiloclawPlatformCredential,
  type PlatformCredential,
} from '../platform-auth';
import { gmailOidcEmailCache, gmailOidcEmailCacheKey } from './gmail-oidc-email-cache';

const PubSubMessageIdSchema = z.looseObject({
  message: z.looseObject({
    messageId: z.string(),
  }),
});

// Kilo user ids are UUIDs or legacy email-shaped and `oauth/<provider>...` ids. The allow-list
// excludes whitespace, control characters, and URL delimiters; the refinement blocks path traversal.
const UserIdSchema = z
  .string()
  .max(255)
  .regex(/^[\w.:@|+/-]+$/)
  .refine(
    id => !id.includes('..') && !id.startsWith('/') && !id.endsWith('/') && !id.includes('//')
  );

export const pushRoute = new Hono<HonoContext>();

// Return 200 to Pub/Sub — a non-2xx would cause redelivery, but we handle
// retries ourselves via the CF Queue consumer with custom exponential backoff.
// Returning 200 on auth failures, invalid bodies, etc. just means "stop retrying".
// The one exception is a credential failure, below: a denied or unavailable credential can be
// fixed by a policy rollout or deployment fix, so answer 503 and let Pub/Sub's bounded retry
// redeliver instead of dropping the push.
const MAX_PUBSUB_BODY_BYTES = 65_536;

pushRoute.post('/user/:userId', async c => {
  const trace = parseTraceContext(c.req.raw.headers);
  const parsedUserId = UserIdSchema.safeParse(c.req.param('userId'));
  if (!parsedUserId.success) {
    console.warn('[gmail-push] Invalid userId parameter, ignoring delivery', traceLogFields(trace));
    return c.json({ ok: true }, 200);
  }
  const userId = parsedUserId.data;

  // Validate Google OIDC token (issuer, per-user audience) before any platform credential or
  // lookup so unauthenticated requests cannot trigger STS, Postgres, or Durable Object work.
  const perUserAudience = `${c.env.OIDC_AUDIENCE_BASE}/push/user/${encodeURIComponent(userId)}`;
  const oidcResult = await verifyOidcToken(c.req.header('authorization'), perUserAudience);
  if (!oidcResult.valid) {
    console.warn(
      `[gmail-push] OIDC validation failed for user ${userId}: ${oidcResult.error}`,
      traceLogFields(trace)
    );
    return c.json({ ok: true }, 200);
  }

  // Validate the worker environment before consulting the cache so a hit never bypasses the
  // environment check the credential path performs.
  const workerEnvironment = requireWorkerEnvironment(c.env.WORKER_ENV);
  const cacheKey = gmailOidcEmailCacheKey(userId, c.env.OIDC_AUDIENCE_BASE, workerEnvironment);

  // Look up the expected OIDC service account email for this user.
  // This prevents cross-project forgery: an attacker with their own GCP project
  // can get Google-signed tokens with a matching audience, but not with the
  // victim's service account email.
  let gmailPushOidcEmail: string | null;
  const cachedEmail = gmailOidcEmailCache.get(cacheKey);
  if (cachedEmail !== undefined && cachedEmail === oidcResult.email) {
    gmailPushOidcEmail = cachedEmail;
  } else {
    if (cachedEmail !== undefined) {
      // The verified token is for a different email, so the cached authorization is stale.
      gmailOidcEmailCache.invalidate(cacheKey);
    }
    const lookup = gmailOidcEmailCache.beginLookup(cacheKey);
    try {
      let credential: PlatformCredential;
      try {
        credential = await kiloclawPlatformCredential(
          c.env,
          STS_KILOCLAW_PLATFORM_GMAIL_OIDC_READ,
          honoExecutionCtx(c)
        );
      } catch (error) {
        gmailOidcEmailCache.abandonLookup(cacheKey, lookup);
        if (error instanceof PlatformCredentialError) {
          console.error(
            `[gmail-push] Platform credential unavailable for user ${userId}: ${error.reason}`,
            traceLogFields(trace)
          );
          return c.json({ ok: false }, 503);
        }
        throw error;
      }
      const emailRes = await c.env.KILOCLAW.fetch(
        new Request(
          `https://kiloclaw/api/platform/gmail-oidc-email?userId=${encodeURIComponent(userId)}`,
          { headers: { [credential.header]: credential.value, ...traceHeaders(trace) } }
        )
      );
      if (!emailRes.ok) {
        console.error(
          `[gmail-push] OIDC email lookup failed for user ${userId}: ${emailRes.status}`,
          traceLogFields(trace)
        );
        gmailPushOidcEmail = null;
      } else {
        ({ gmailPushOidcEmail } = await emailRes.json<{
          gmailPushOidcEmail: string | null;
        }>());
        if (!gmailPushOidcEmail) {
          // User has disconnected Gmail — acknowledge so Pub/Sub stops retrying.
          // The watch will expire on its own; no point building a retry backlog.
          console.warn(
            `[gmail-push] No OIDC email configured for user ${userId}, acking stale delivery`,
            traceLogFields(trace)
          );
        }
      }
      if (gmailPushOidcEmail && oidcResult.email === gmailPushOidcEmail) {
        gmailOidcEmailCache.commitLookup(cacheKey, lookup, gmailPushOidcEmail);
      } else {
        gmailOidcEmailCache.abandonLookup(cacheKey, lookup);
      }
    } catch (error) {
      gmailOidcEmailCache.abandonLookup(cacheKey, lookup);
      throw error;
    }
  }

  if (!gmailPushOidcEmail) {
    return c.json({ ok: true }, 200);
  }

  // Prevent cross-project forgery: the verified JWT email must match the
  // victim's stored service-account email.
  if (oidcResult.email !== gmailPushOidcEmail) {
    console.warn(
      `[gmail-push] OIDC validation failed for user ${userId}: Unexpected email`,
      traceLogFields(trace)
    );
    return c.json({ ok: true }, 200);
  }

  const declaredLength = Number(c.req.header('content-length') ?? '');
  if (Number.isFinite(declaredLength) && declaredLength > MAX_PUBSUB_BODY_BYTES) {
    console.warn(
      `[gmail-push] Oversized message for user ${userId}: ${declaredLength} bytes`,
      traceLogFields(trace)
    );
    return c.json({ ok: true }, 200);
  }

  let pubSubBody = '';
  if (c.req.raw.body) {
    const bounded = await readBoundedStream(c.req.raw.body, MAX_PUBSUB_BODY_BYTES);
    if (!bounded.ok) {
      console.warn(
        `[gmail-push] Oversized message for user ${userId}: over ${MAX_PUBSUB_BODY_BYTES} bytes`,
        traceLogFields(trace)
      );
      return c.json({ ok: true }, 200);
    }
    pubSubBody = new TextDecoder().decode(bounded.bytes);
  }

  // Extract Pub/Sub messageId for idempotency; fall back to a random UUID
  let messageId: string;
  try {
    const parsed = PubSubMessageIdSchema.safeParse(JSON.parse(pubSubBody));
    messageId = parsed.success ? parsed.data.message.messageId : crypto.randomUUID();
  } catch {
    messageId = crypto.randomUUID();
  }

  await c.env.GMAIL_PUSH_QUEUE.send({
    userId,
    pubSubBody,
    messageId,
    ...toQueueTraceCarrier(trace),
  });

  return c.json({ ok: true }, 200);
});
