import 'server-only';
import crypto from 'node:crypto';
import { and, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { app_shell_handoff_tokens, kilocode_users } from '@kilocode/db/schema';
import type { ScopedUtsBrowserSession } from '@kilocode/web-shared/lib/user/server';
import { isAppShellPath } from './shell-paths';

/**
 * Two minutes is long enough for the app to hand the URL to the in-app browser
 * immediately after minting it, and short enough that a leaked URL is worthless
 * by the time anyone could use it.
 */
export const APP_SHELL_HANDOFF_TTL_SECONDS = 120;

/**
 * Mints the one-time token the native app puts in the hand-off URL. The target
 * path is stored with the token, so the consuming request cannot choose where
 * the shell opens.
 *
 * The row records the account's web-session pepper, read from the primary in
 * the inserting statement; a request's user row may come from a replica that
 * lags a rotation. The token is good only while the account keeps that pepper,
 * so a session revocation between mint and consume leaves it unusable.
 */
export async function createAppShellHandoff(params: {
  userId: string;
  targetPath: string;
  /** The UTS browser session the hand-off was minted from, when it was. */
  utsSessionId?: string | null;
}): Promise<string> {
  if (!isAppShellPath(params.targetPath)) {
    throw new Error(`Refusing to mint an app-shell hand-off for ${params.targetPath}`);
  }

  const token = crypto.randomBytes(32).toString('base64url');
  await db.insert(app_shell_handoff_tokens).values({
    token_hash: crypto.createHash('sha256').update(token).digest('hex'),
    kilo_user_id: params.userId,
    target_path: params.targetPath,
    uts_session_id: params.utsSessionId ?? null,
    web_session_pepper: sql`(SELECT ${kilocode_users.web_session_pepper} FROM ${kilocode_users} WHERE ${kilocode_users.id} = ${params.userId})`,
    expires_at: new Date(Date.now() + APP_SHELL_HANDOFF_TTL_SECONDS * 1000).toISOString(),
  });

  return token;
}

export type ConsumedAppShellHandoff = {
  userId: string;
  targetPath: string;
  /** The account's `web_session_pepper`, unchanged since the mint. */
  webSessionPepper: string | null;
  /**
   * The UTS browser session the hand-off was minted from, or null for a
   * hand-off minted before the shell required one.
   */
  utsSessionId: string | null;
};

/**
 * Deletes the hand-off rows no request can use again: ones a browser already
 * consumed, and ones whose two-minute window has passed. The mint-then-consume
 * flow adds a row per hand-off, so the sweep runs with the other credential
 * cleanup jobs; a consumed row is dead the moment it is spent, and keeping it
 * would only serve an audit the token digest cannot support.
 */
export async function cleanupExpiredAppShellHandoffTokens(): Promise<number> {
  const result = await db
    .delete(app_shell_handoff_tokens)
    .where(
      sql`${app_shell_handoff_tokens.expires_at} <= NOW() OR ${app_shell_handoff_tokens.consumed_at} IS NOT NULL`
    );

  return result.rowCount ?? 0;
}

function tokenHash(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

/** The row conditions every spend requires: unspent, unexpired, this token. */
function spendableHandoff(hash: string) {
  return and(
    eq(app_shell_handoff_tokens.token_hash, hash),
    isNull(app_shell_handoff_tokens.consumed_at),
    sql`${app_shell_handoff_tokens.expires_at} > NOW()`
  );
}

/**
 * One conditional update spends the token and enforces the account's current
 * web-session pepper in the same statement. A revocation that commits before
 * it makes it match nothing; one that commits after it rotates the pepper the
 * minted session is bound to, which ends that session.
 */
async function spendHandoff(
  hash: string,
  browser: Pick<ScopedUtsBrowserSession, 'userId' | 'sessionId'> | null
): Promise<ConsumedAppShellHandoff | null> {
  const accountPepper = db
    .select({ pepper: kilocode_users.web_session_pepper })
    .from(kilocode_users)
    .where(eq(kilocode_users.id, app_shell_handoff_tokens.kilo_user_id));

  const [row] = await db
    .update(app_shell_handoff_tokens)
    .set({ consumed_at: sql`NOW()` })
    .where(
      and(
        spendableHandoff(hash),
        browser === null
          ? isNull(app_shell_handoff_tokens.uts_session_id)
          : and(
              eq(app_shell_handoff_tokens.uts_session_id, browser.sessionId),
              eq(app_shell_handoff_tokens.kilo_user_id, browser.userId)
            ),
        sql`${app_shell_handoff_tokens.web_session_pepper} IS NOT DISTINCT FROM (${accountPepper})`
      )
    )
    .returning({
      userId: app_shell_handoff_tokens.kilo_user_id,
      targetPath: app_shell_handoff_tokens.target_path,
      webSessionPepper: app_shell_handoff_tokens.web_session_pepper,
      utsSessionId: app_shell_handoff_tokens.uts_session_id,
    });

  if (!row) return null;
  // A row that is not a shell path cannot be opened as one; the credential is
  // already spent, so the caller reports it as unusable rather than redirecting.
  if (!isAppShellPath(row.targetPath)) return null;

  return {
    userId: row.userId,
    targetPath: row.targetPath,
    webSessionPepper: row.webSessionPepper,
    utsSessionId: row.utsSessionId,
  };
}

/**
 * Spends a hand-off. A legacy token is spent by one statement and never
 * resolves a browser session. Only a missing legacy row triggers the bound
 * path: look up a bound row, ask the caller for the request's browser session,
 * then spend under that session and account.
 */
export async function consumeAppShellHandoff(
  token: string,
  resolveBrowser?: () => Promise<Pick<ScopedUtsBrowserSession, 'userId' | 'sessionId'> | null>
): Promise<ConsumedAppShellHandoff | null> {
  if (!token) return null;
  const hash = tokenHash(token);

  const legacy = await spendHandoff(hash, null);
  if (legacy !== null || resolveBrowser === undefined) return legacy;

  const bound = await db
    .select({ utsSessionId: app_shell_handoff_tokens.uts_session_id })
    .from(app_shell_handoff_tokens)
    .where(and(spendableHandoff(hash), isNotNull(app_shell_handoff_tokens.uts_session_id)))
    .limit(1);
  if (bound.length === 0) return null;

  const browser = await resolveBrowser();
  return browser === null ? null : await spendHandoff(hash, browser);
}
