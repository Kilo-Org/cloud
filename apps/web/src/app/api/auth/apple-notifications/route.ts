import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { kilocode_users, pending_auth_links, user_auth_provider } from '@kilocode/db/schema';
import { and, eq, inArray, isNull, lte } from 'drizzle-orm';
import * as z from 'zod';
import { captureException } from '@sentry/nextjs';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { APPLE_APP_BUNDLE_ID, APPLE_CLIENT_ID } from '@kilocode/web-shared/lib/config.server';
import { resolveAppleAppBundleId } from '@kilocode/web-shared/lib/constants';
import { AppleJwtClientError, verifyAppleJwtWithJwks } from '@/lib/auth/apple-jwks';
import { readBoundedRequestBytes } from '@/lib/auth/bounded-json';
import { safeDbErrorLog } from '@/lib/auth/safe-db-error-log';
import { sanitizeErrorForTelemetry } from '@/lib/sanitize-error-for-telemetry';
import { scheduleDeviceSessionRealtimeClose } from '@/lib/auth/device-session-realtime';
import { invalidateDeviceSession } from '@kilocode/web-shared/lib/auth/device-session-cache';
import { revokeUserSessions } from '@/lib/user/session-revocation';
import { revokeWebSessions } from '@kilocode/web-shared/lib/web-session-revocation';
import {
  credentialRemovalAuthorityEvent,
  enqueueUserAuthority,
  webAuthorityEnabled,
  withWebAuthorityWriter,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import {
  requiresWebAuthorityHold,
  runHeldWebAuthorityMutation,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-hold';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import {
  auditAuthRoute,
  authAuditRequestFromHeaders,
  recordAuthEvent,
  type AuthAuditAttempt,
} from '@/lib/auth/auth-audit';

const appleEventSchema = z.object({
  type: z.enum([
    'consent-revoked',
    'account-delete',
    'account-deleted',
    'email-disabled',
    'email-enabled',
  ]),
  sub: z.string().min(1),
  event_time: z.number().int().nonnegative().max(8_640_000_000_000_000),
});

function extractAppleEvent(payload: Record<string, unknown>): z.infer<typeof appleEventSchema> {
  let events = payload.events;
  if (typeof events === 'string') {
    try {
      events = JSON.parse(events);
    } catch {
      throw new AppleJwtClientError('Invalid Apple event');
    }
  }
  const parsed = appleEventSchema.safeParse(events);
  if (!parsed.success) throw new AppleJwtClientError('Invalid Apple event');
  return parsed.data;
}

/** An account whose Apple sign-in a notification removed, with its email for the audit row. */
type UnlinkedAccount = { userId: string; email: string | null };

/**
 * The email of each unlinked account, for its audit row only. The unlink has
 * committed, so a failed read is reported and the rows go without the hash.
 */
async function unlinkedAccountsWithEmail(userIds: string[]): Promise<UnlinkedAccount[]> {
  if (userIds.length === 0) return [];
  try {
    const rows = await db
      .select({ userId: kilocode_users.id, email: kilocode_users.google_user_email })
      .from(kilocode_users)
      .where(inArray(kilocode_users.id, userIds));
    const emails = new Map(rows.map(row => [row.userId, row.email]));
    return userIds.map(userId => ({ userId, email: emails.get(userId) ?? null }));
  } catch (error) {
    captureException(error, { tags: { operation: 'apple_unlink_audit_email' } });
    return userIds.map(userId => ({ userId, email: null }));
  }
}

/** Applies one Apple event and returns the accounts whose Apple sign-in it removed. */
async function handleAppleEvent(
  event: z.infer<typeof appleEventSchema>
): Promise<UnlinkedAccount[]> {
  const { type, sub, event_time } = event;

  if (type === 'consent-revoked' || type === 'account-delete' || type === 'account-deleted') {
    // Apple events appear with Unix timestamps in seconds or in milliseconds.
    const eventTime = new Date(event_time < 100_000_000_000 ? event_time * 1000 : event_time);
    // A pending link for this Apple identity has no provider row yet, so the
    // unlink below cannot reach it: without this delete it stays completable
    // and re-attaches the identity Apple just revoked. Links created after
    // the event (a fresh consent) are untouched.
    await db
      .delete(pending_auth_links)
      .where(
        and(
          eq(pending_auth_links.provider, 'apple'),
          eq(pending_auth_links.provider_account_id, sub),
          isNull(pending_auth_links.consumed_at),
          lte(pending_auth_links.created_at, eventTime.toISOString())
        )
      );
    const appleKey = and(
      eq(user_auth_provider.provider, 'apple'),
      eq(user_auth_provider.provider_account_id, sub),
      lte(user_auth_provider.created_at, eventTime.toISOString())
    );
    const actor = 'system:apple-notification';
    const effects = [
      { kind: 'end-browser-sessions', body: { actor, reason: 'apple_consent_revoked' } },
      { kind: 'end-device-sessions', body: { actor, reason: 'apple_consent_revoked' } },
      credentialRemovalAuthorityEvent(
        { kind: 'identity', provider: 'apple', provider_subject: sub },
        actor
      ),
    ] as const;
    const apply = async (tx: DrizzleTransaction, subject: string, capture = false) => {
      // oxlint-disable-next-line drizzle/credential-delete-owner -- credential-removal apple identity
      const [deleted] = await tx
        .delete(user_auth_provider)
        .where(and(appleKey, eq(user_auth_provider.kilo_user_id, subject)))
        .returning({ userId: user_auth_provider.kilo_user_id });
      if (!deleted) return null;

      await revokeWebSessions(deleted.userId, tx);
      const sessionIds = await revokeUserSessions(tx, deleted.userId, {
        stepUp: 'session_revoked',
        deviceSession: 'apple_provider_revoked',
      });
      if (capture) await enqueueUserAuthority(tx, deleted.userId, ...effects);
      return { userId: deleted.userId, sessionIds };
    };
    const [candidate] = webAuthorityEnabled()
      ? await db
          .select({ id: user_auth_provider.kilo_user_id })
          .from(user_auth_provider)
          .where(appleKey)
      : [];
    const unlinked =
      candidate && (await requiresWebAuthorityHold(candidate.id))
        ? await runHeldWebAuthorityMutation({
            subject: candidate.id,
            async plan(tx) {
              // Account recovery locks the user row before the provider rows.
              // Take the same order here: the source transaction later updates
              // the user, so provider-first could deadlock against it before
              // either reservation rejects the other.
              const [account] = await tx
                .select({ id: kilocode_users.id })
                .from(kilocode_users)
                .where(eq(kilocode_users.id, candidate.id))
                .for('update');
              if (!account) return null;
              const [current] = await tx
                .select({
                  id: user_auth_provider.kilo_user_id,
                  created: user_auth_provider.created_at,
                })
                .from(user_auth_provider)
                .where(appleKey)
                .for('update');
              return current?.id === candidate.id
                ? { mutation: ['apple-revocation', type, current.created], effects }
                : null;
            },
            async apply(tx) {
              const value = await apply(tx, candidate.id);
              return { value, effects: value ? effects : [] };
            },
          })
        : await withWebAuthorityWriter(async tx => {
            const [account] = await tx
              .select({ id: kilocode_users.id })
              .from(user_auth_provider)
              .innerJoin(kilocode_users, eq(kilocode_users.id, user_auth_provider.kilo_user_id))
              .where(appleKey)
              .for('update', { of: kilocode_users });
            return account ? apply(tx, account.id, true) : null;
          });
    if (!unlinked) return [];
    for (const sessionId of unlinked.sessionIds) invalidateDeviceSession(sessionId);
    await scheduleDeviceSessionRealtimeClose({ kiloUserId: unlinked.userId });
    return unlinkedAccountsWithEmail([unlinked.userId]);
  }
  // email-disabled and email-enabled are informational — no action needed
  return [];
}

const MAX_NOTIFICATION_BODY_BYTES = 64 * 1024;

type BodyEncoding = 'json' | 'form';

const BODY_ENCODINGS: Record<string, BodyEncoding> = {
  'application/json': 'json',
  'application/x-www-form-urlencoded': 'form',
  'multipart/form-data': 'form',
};

/** The encoding of `contentType`'s media type, ignoring parameters; null when unsupported. */
function bodyEncoding(contentType: string): BodyEncoding | null {
  const [mediaType] = contentType.split(';', 1);
  const key = mediaType.trim().toLowerCase();
  return Object.hasOwn(BODY_ENCODINGS, key) ? BODY_ENCODINGS[key] : null;
}

/** Apple's documented JSON notification body. */
const jsonNotificationSchema = z.object({ payload: z.string().min(1) });

class NotificationBodyTooLargeError extends Error {}

async function readBoundedBody(request: NextRequest): Promise<Uint8Array> {
  const contentLength = request.headers.get('content-length');
  if (contentLength !== null && !/^\d+$/.test(contentLength)) {
    void request.body?.cancel().catch(() => undefined);
    throw new Error('Invalid content-length header');
  }
  if (contentLength !== null && Number(contentLength) > MAX_NOTIFICATION_BODY_BYTES) {
    void request.body?.cancel().catch(() => undefined);
    throw new NotificationBodyTooLargeError();
  }
  const read = await readBoundedRequestBytes(request, MAX_NOTIFICATION_BODY_BYTES);
  if (!read.ok) {
    if (read.reason === 'too_large') throw new NotificationBodyTooLargeError();
    throw new Error(`Notification body read failed: ${read.reason}`);
  }
  return read.bytes;
}

/**
 * Apple Sign in with Apple server-to-server notification endpoint.
 * Apple sends a POST with a signed JWT when users change their
 * account or email forwarding preferences.
 *
 * See: https://developer.apple.com/documentation/sign_in_with_apple/processing_changes_for_sign_in_with_apple_accounts
 */
export async function POST(request: NextRequest) {
  // An unlink writes one success row per account it removed Apple from; a
  // refused or failed notification writes one failure row.
  const auditRequest = authAuditRequestFromHeaders(
    request.headers,
    '/api/auth/apple-notifications'
  );
  const attempt: AuthAuditAttempt = {
    action: 'auth.sign_in_method.unlink',
    method: 'apple',
    skipSuccessRow: true,
  };
  return auditAuthRoute(auditRequest, attempt, async () => {
    const contentType = request.headers.get('content-type');
    const encoding = contentType ? bodyEncoding(contentType) : null;
    if (!contentType || !encoding) {
      attempt.failureReason = 'unsupported_content_type';
      return NextResponse.json({ error: 'Unsupported content type' }, { status: 415 });
    }

    let body: Uint8Array;
    try {
      body = await readBoundedBody(request);
    } catch (error) {
      if (error instanceof NotificationBodyTooLargeError) {
        attempt.failureReason = 'payload_too_large';
        return NextResponse.json({ error: 'Payload too large' }, { status: 413 });
      }
      attempt.failureReason = 'invalid_body';
      return NextResponse.json({ error: 'Invalid body' }, { status: 400 });
    }

    // Body parsing answers a client error on its own, without reaching the
    // server-fault path below.
    let payload: unknown;
    if (encoding === 'json') {
      let json: unknown;
      try {
        json = JSON.parse(Buffer.from(body).toString('utf8'));
      } catch {
        attempt.failureReason = 'invalid_json';
        return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
      }
      const parsed = jsonNotificationSchema.safeParse(json);
      payload = parsed.success ? parsed.data.payload : undefined;
    } else {
      try {
        const formData = await new Response(Buffer.from(body), {
          headers: { 'content-type': contentType },
        }).formData();
        payload = formData.get('payload');
      } catch {
        attempt.failureReason = 'invalid_form_data';
        return NextResponse.json({ error: 'Invalid form data' }, { status: 400 });
      }
    }

    if (typeof payload !== 'string') {
      attempt.failureReason = 'missing_payload';
      return NextResponse.json({ error: 'Missing payload' }, { status: 400 });
    }

    try {
      const audiences = [APPLE_CLIENT_ID, resolveAppleAppBundleId(APPLE_APP_BUNDLE_ID)].filter(
        value => value.trim().length > 0
      );
      const jwtPayload = await verifyAppleJwtWithJwks(payload, audiences);
      const event = extractAppleEvent(jwtPayload);
      const unlinkedAccounts = await handleAppleEvent(event);
      for (const { userId, email } of unlinkedAccounts) {
        await recordAuthEvent(auditRequest, {
          action: 'auth.sign_in_method.unlink',
          outcome: 'success',
          userId,
          email,
          method: 'apple',
          metadata: {
            reason: event.type === 'consent-revoked' ? 'consent_revoked' : 'account_delete',
          },
        });
      }

      return NextResponse.json({ ok: true });
    } catch (error) {
      if (error instanceof AppleJwtClientError) {
        attempt.failureReason = 'invalid_notification';
        return NextResponse.json({ error: error.message }, { status: 400 });
      }
      captureException(sanitizeErrorForTelemetry(error));
      logExceptInTest('Apple notification error', safeDbErrorLog(error));
      attempt.failureReason = 'internal_error';
      return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
    }
  });
}
