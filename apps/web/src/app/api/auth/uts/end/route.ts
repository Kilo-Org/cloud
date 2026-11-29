import { randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { kilocode_users } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import {
  isWebSessionCurrent,
  revokeWebSessions,
} from '@kilocode/web-shared/lib/web-session-revocation';
import {
  browserSessionResponse,
  browserSessionSetup,
  endBrowserSession,
  isAppOriginSubmission,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import {
  browserReservation,
  browserReservationIsLive,
  completedBrowserEnd,
  consumeBrowserContinuation,
  deletedBrowserCookies,
  hasBrowserBinding,
  hasScopedBrowserAuthority,
  markBrowserEndRotation,
  ownsBrowserReservation,
  readBrowserAuthority,
  readBrowserContinuation,
  staleBrowserAuthorityCookies,
  retireBrowserAuthority,
  storeBrowserContinuation,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { authAuditRequestFromHeaders, recordAuthEvent } from '@/lib/auth/auth-audit';

const requestSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('prepare'), revokeAllBrowsers: z.boolean() }),
  z.strictObject({ action: z.literal('commit'), receipt: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }),
]);
const scopeSchema = z.enum(['end', 'end_all']);

const RECEIPT_LIFETIME_SECONDS = 120;

function newEndReceipt(): string {
  const bytes = randomBytes(32);
  bytes.writeUInt32BE(Math.floor(Date.now() / 1000) + RECEIPT_LIFETIME_SECONDS);
  return bytes.toString('base64url');
}

function receiptIsLive(receipt: string): boolean {
  // Every admission and replay still matches the hash of the entire server-issued receipt.
  return Buffer.from(receipt, 'base64url').readUInt32BE() * 1000 > Date.now();
}

export async function POST(request: Request): Promise<Response> {
  const cookieHeader = request.headers.get('cookie');
  const scoped = hasBrowserBinding(cookieHeader) || hasScopedBrowserAuthority(cookieHeader);
  const setup = browserSessionSetup(undefined, undefined, scoped ? 'existing' : 'issue');
  if (setup === null) return browserSessionResponse({ status: 404 });
  if (request.headers.has('authorization') || !isAppOriginSubmission(setup, request)) {
    return browserSessionResponse({ status: 403, json: { status: 'forbidden' } });
  }
  const body = requestSchema.safeParse(await request.json().catch(() => null));
  if (!body.success)
    return browserSessionResponse({ status: 400, json: { status: 'invalid_request' } });

  const secure = setup.appOrigin.startsWith('https://');
  let expiryCookies: readonly string[] = [];
  const ended = (setCookies: readonly string[] = expiryCookies) =>
    browserSessionResponse({
      status: 200,
      json: { status: 'ended' },
      setCookies,
    });
  const refused = () =>
    browserSessionResponse({
      status: 409,
      json: { status: 'fresh_action_required' },
      setCookies: expiryCookies,
    });
  const retry = (retryAfterSeconds: number | null = null) =>
    browserSessionResponse({
      status: 503,
      json: { status: 'retry' },
      retryAfterSeconds,
      setCookies: expiryCookies,
    });

  const expired = body.data.action === 'commit' && !receiptIsLive(body.data.receipt);
  let originalBinding: string | undefined;
  const settledAfterLoss = async (fallback: () => Response) => {
    if (originalBinding === undefined) return fallback();
    const current = await readBrowserAuthority(cookieHeader, secure);
    if (
      current.kind === 'unavailable' ||
      current.kind === 'unbound' ||
      current.kind === 'initial' ||
      current.authority.binding_hash !== originalBinding
    )
      return fallback();
    const setCookies = deletedBrowserCookies(current, cookieHeader, secure);
    if (setCookies !== null) return ended(setCookies);
    expiryCookies = staleBrowserAuthorityCookies(current, cookieHeader, secure);
    return fallback();
  };

  try {
    const selected = await readBrowserAuthority(cookieHeader, secure);
    expiryCookies = staleBrowserAuthorityCookies(selected, cookieHeader, secure);
    const deleted = deletedBrowserCookies(selected, cookieHeader, secure);
    if (deleted !== null) return ended(deleted);
    if (expired) return refused();
    if (selected.kind === 'unavailable') return retry();
    if (selected.kind === 'unbound') return refused();
    const { authority } = selected;
    originalBinding = authority.binding_hash;
    const reservation = browserReservation(authority);
    if (body.data.action === 'prepare') {
      // If the original operation already rotated the account pepper, finish only its browser end.
      const revokeAll =
        body.data.revokeAllBrowsers &&
        !(reservation.kind === 'end_all' && reservation.phase === 'retire');
      if (
        (selected.kind !== 'current' && (selected.kind !== 'recoverable' || revokeAll)) ||
        authority.user_id === null ||
        browserReservationIsLive(authority) ||
        (revokeAll && reservation.kind === 'end')
      ) {
        return refused();
      }
      const receipt = newEndReceipt();
      await storeBrowserContinuation(receipt, authority, {
        kind: 'sign_out',
        user_id: authority.user_id,
        facts: revokeAll ? 'end_all' : 'end',
      });
      return browserSessionResponse({
        status: 200,
        json: { status: 'prepared', receipt },
        setCookies: expiryCookies,
      });
    }

    const { receipt } = body.data;
    if (completedBrowserEnd(authority, receipt)) return ended();
    if (
      (selected.kind !== 'current' && selected.kind !== 'recoverable') ||
      authority.user_id === null
    )
      return refused();
    const resumed = scopeSchema.safeParse(reservation.kind);
    let action: z.infer<typeof scopeSchema>;
    if (resumed.success && ownsBrowserReservation(authority, receipt, resumed.data)) {
      action = resumed.data;
    } else {
      const proof = await readBrowserContinuation(receipt, 'sign_out');
      if (
        proof?.binding_hash !== authority.binding_hash ||
        proof.generation !== authority.generation ||
        proof.user_id !== authority.user_id
      )
        return settledAfterLoss(refused);
      const scope = scopeSchema.safeParse(proof.facts);
      if (!scope.success) return refused();
      action = scope.data;
      if (!(await consumeBrowserContinuation(receipt, authority, 'sign_out', action)))
        return settledAfterLoss(refused);
    }

    const rotatedEarlier = reservation.kind === 'end_all' && reservation.phase === 'retire';
    if (action === 'end_all' && selected.kind !== 'current' && !rotatedEarlier)
      return settledAfterLoss(refused);
    if (action === 'end_all' && !rotatedEarlier) {
      const auth = await getUserFromAuth({
        adminOnly: false,
        allowRefusedAccountSelfCleanup: true,
      });
      if (auth.sessionCheckUnavailable) {
        const { retryAfterSeconds } = auth.sessionCheckUnavailable;
        return settledAfterLoss(() => retry(retryAfterSeconds));
      }
      if (!auth.user || auth.user.id !== authority.user_id || auth.webSessionPepper === undefined) {
        return settledAfterLoss(refused);
      }
      const userId = authority.user_id;
      const rotated = await db.transaction(async tx => {
        const [user] = await tx
          .select({ web_session_pepper: kilocode_users.web_session_pepper })
          .from(kilocode_users)
          .where(eq(kilocode_users.id, userId))
          .for('update');
        if (!user || !isWebSessionCurrent(auth.webSessionPepper, user)) return false;
        if (!(await markBrowserEndRotation(authority, receipt, tx))) return false;
        await revokeWebSessions(userId, tx);
        return true;
      });
      if (!rotated) return settledAfterLoss(retry);
    }

    const audit = authAuditRequestFromHeaders(request.headers, '/api/auth/uts/end');
    if (authority.family === 'uts' && selected.kind === 'current') {
      const outcome = await endBrowserSession(
        setup,
        `${setup.cookies.session}=${selected.credential}`,
        true
      );
      if (outcome.kind === 'retry') {
        const settled = await settledAfterLoss(() => retry(outcome.retryAfterSeconds));
        if (settled.status === 200) return settled;
        await recordAuthEvent(audit, {
          action: 'auth.sign_out',
          outcome: 'failure',
          method: 'uts',
          failureReason: outcome.reason,
        });
        return settled;
      }
    }
    const setCookies = await retireBrowserAuthority(
      authority,
      receipt,
      secure,
      cookieHeader,
      authority.family === 'uts' && selected.kind === 'recoverable' ? 'issuer_expiry' : 'confirmed'
    );
    if (setCookies === null) return settledAfterLoss(retry);
    await recordAuthEvent(audit, {
      action: 'auth.sign_out',
      outcome: 'success',
      method: 'uts',
    }).catch(() => warnExceptInTest('Could not schedule the Web sign-out audit'));
    return ended(setCookies);
  } catch {
    return settledAfterLoss(expired ? refused : retry);
  }
}
