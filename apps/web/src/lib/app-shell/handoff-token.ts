import 'server-only';
import crypto from 'node:crypto';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { app_shell_handoff_tokens, kilocode_users } from '@kilocode/db/schema';
import type { ScopedUtsBrowserSession } from '@kilocode/web-shared/lib/user/server';
import { isAppShellPath } from './shell-paths';

/**
 * Two minutes is long enough for the browser-start route to mint the token and
 * redirect to the hand-off route, which consumes it immediately, and short
 * enough that a leaked URL is worthless by the time anyone could use it.
 */
export const APP_SHELL_HANDOFF_TTL_SECONDS = 120;

/**
 * Mints the one-time token the browser-start route redirects to the hand-off
 * URL with. The target path is stored with the token, so the consuming request
 * cannot choose where the shell opens.
 *
 * The row records the account's web-session pepper, read from the primary in
 * the inserting statement; a request's user row may come from a replica that
 * lags a rotation. The token is good only while the account keeps that pepper,
 * so a session revocation between mint and consume leaves it unusable.
 */
export async function createAppShellHandoff(params: {
  userId: string;
  targetPath: string;
  /** The UTS browser session the hand-off is bound to. */
  utsSessionId: string;
}): Promise<string> {
  if (!isAppShellPath(params.targetPath)) {
    throw new Error(`Refusing to mint an app-shell hand-off for ${params.targetPath}`);
  }
  if (typeof params.utsSessionId !== 'string' || params.utsSessionId.trim() === '') {
    throw new Error('Refusing to mint an unbound app-shell hand-off');
  }

  const token = crypto.randomBytes(32).toString('base64url');
  await db.insert(app_shell_handoff_tokens).values({
    token_hash: crypto.createHash('sha256').update(token).digest('hex'),
    kilo_user_id: params.userId,
    target_path: params.targetPath,
    uts_session_id: params.utsSessionId,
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
  /** The UTS browser session the hand-off is bound to. */
  utsSessionId: string;
};

/** Rows one hand-off token delete statement removes at most. */
export const APP_SHELL_HANDOFF_TOKEN_CLEANUP_BATCH_SIZE = 1_000;
/** Delete statements one hand-off token cleanup run issues at most. */
export const APP_SHELL_HANDOFF_TOKEN_CLEANUP_MAX_BATCHES = 10;

/**
 * Deletes the hand-off rows no request can use again: ones a browser already
 * consumed, and ones whose two-minute window has passed. The mint-then-consume
 * flow adds a row per hand-off, so the sweep runs with the other credential
 * cleanup jobs; a consumed row is dead the moment it is spent, and keeping it
 * would only serve an audit the token digest cannot support.
 */
export async function cleanupExpiredAppShellHandoffTokens(): Promise<number> {
  let deleted = 0;
  for (let batch = 0; batch < APP_SHELL_HANDOFF_TOKEN_CLEANUP_MAX_BATCHES; batch += 1) {
    const result = await db.execute(sql`
      DELETE FROM ${app_shell_handoff_tokens}
      WHERE id = ANY (ARRAY(
        SELECT id FROM ${app_shell_handoff_tokens}
        WHERE expires_at <= NOW() OR consumed_at IS NOT NULL
        ORDER BY expires_at ASC
        LIMIT ${APP_SHELL_HANDOFF_TOKEN_CLEANUP_BATCH_SIZE}
        FOR UPDATE SKIP LOCKED
      ))
    `);
    const batchDeleted = result.rowCount ?? 0;
    deleted += batchDeleted;
    if (batchDeleted < APP_SHELL_HANDOFF_TOKEN_CLEANUP_BATCH_SIZE) break;
  }
  return deleted;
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
  browser: Pick<ScopedUtsBrowserSession, 'userId' | 'sessionId'>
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
        eq(app_shell_handoff_tokens.uts_session_id, browser.sessionId),
        eq(app_shell_handoff_tokens.kilo_user_id, browser.userId),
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
  if (!row.utsSessionId) return null;

  return {
    userId: row.userId,
    targetPath: row.targetPath,
    webSessionPepper: row.webSessionPepper,
    utsSessionId: row.utsSessionId,
  };
}

/**
 * Spends a hand-off bound to the request's live UTS browser session. The
 * browser session is resolved first; an unbound row or a row bound to another
 * session or account is never spent.
 */
export async function consumeAppShellHandoff(
  token: string,
  resolveBrowser: () => Promise<Pick<ScopedUtsBrowserSession, 'userId' | 'sessionId'> | null>
): Promise<ConsumedAppShellHandoff | null> {
  if (!token) return null;
  const browser = await resolveBrowser();
  if (browser === null) return null;
  return spendHandoff(tokenHash(token), browser);
}
