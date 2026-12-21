import { afterAll, describe, expect, it, jest } from '@jest/globals';
import { and, eq } from 'drizzle-orm';
import { app_shell_handoff_tokens } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { revokeWebSessions } from '@kilocode/web-shared/lib/web-session-revocation';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  cleanupExpiredAppShellHandoffTokens,
  consumeAppShellHandoff,
  createAppShellHandoff,
} from './handoff-token';

const createdUserIds: string[] = [];
const UTS_SESSION_ID = 'uts-session-1';

async function mintHandoff(
  targetPath: string,
  webSessionPepper: string | null = null,
  utsSessionId = UTS_SESSION_ID
) {
  const user = await insertTestUser({ web_session_pepper: webSessionPepper });
  createdUserIds.push(user.id);
  const token = await createAppShellHandoff({
    userId: user.id,
    targetPath,
    utsSessionId,
  });
  return { token, userId: user.id, utsSessionId };
}

function browser(userId: string, sessionId = UTS_SESSION_ID) {
  return async () => ({ userId, sessionId });
}

describe('app shell hand-off tokens', () => {
  afterAll(async () => {
    for (const userId of createdUserIds) {
      await db
        .delete(app_shell_handoff_tokens)
        .where(eq(app_shell_handoff_tokens.kilo_user_id, userId));
    }
  });

  it('consumes a token exactly once, for the user it was minted for', async () => {
    const { token, userId } = await mintHandoff('/app-shell/github-app');

    const first = await consumeAppShellHandoff(token, browser(userId));
    expect(first).toEqual({
      userId,
      targetPath: '/app-shell/github-app',
      webSessionPepper: null,
      utsSessionId: UTS_SESSION_ID,
    });

    // A replay — a second browser, or a refreshed tab — gets nothing.
    await expect(consumeAppShellHandoff(token, browser(userId))).resolves.toBeNull();

    const [row] = await db
      .select()
      .from(app_shell_handoff_tokens)
      .where(eq(app_shell_handoff_tokens.kilo_user_id, userId));
    expect(row?.consumed_at).not.toBeNull();
  });

  it('consumes a token while the account keeps the pepper it was minted under', async () => {
    const { token, userId } = await mintHandoff('/app-shell/github-app', 'pepper-at-mint');

    await expect(consumeAppShellHandoff(token, browser(userId))).resolves.toEqual({
      userId,
      targetPath: '/app-shell/github-app',
      webSessionPepper: 'pepper-at-mint',
      utsSessionId: UTS_SESSION_ID,
    });
  });

  it('spends a bound hand-off with one statement', async () => {
    const { token, userId } = await mintHandoff('/app-shell/github-app');
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    process.env.DEBUG_QUERY_LOGGING = 'true';
    let statements: string[] = [];
    try {
      // The statement logger is fixed when the database module loads, so this
      // reads a fresh module graph with logging on: a test-only loading boundary.
      await jest.isolateModulesAsync(async () => {
        const { consumeAppShellHandoff: consume } = await import('./handoff-token');
        const { closeAllDrizzleConnections } = await import('@kilocode/web-shared/lib/drizzle');
        try {
          await expect(consume(token, browser(userId))).resolves.not.toBeNull();
        } finally {
          await closeAllDrizzleConnections();
        }
      });
      statements = log.mock.calls
        .map(args => args.map(String).join(' '))
        .filter(statement => statement.includes('app_shell_handoff_tokens'));
    } finally {
      delete process.env.DEBUG_QUERY_LOGGING;
      log.mockRestore();
    }
    expect(statements).toHaveLength(1);
  });

  it('records the UTS browser session a hand-off was minted from', async () => {
    const user = await insertTestUser({ web_session_pepper: 'pepper-at-mint' });
    createdUserIds.push(user.id);
    const utsSessionId = '1be016e1-bc7b-46a9-b54c-4ca712177c4a';
    const token = await createAppShellHandoff({
      userId: user.id,
      targetPath: '/app-shell/github-app',
      utsSessionId,
    });

    await expect(consumeAppShellHandoff(token, async () => null)).resolves.toBeNull();
    await expect(
      consumeAppShellHandoff(token, browser(user.id, 'wrong-session'))
    ).resolves.toBeNull();
    await expect(consumeAppShellHandoff(token, browser(user.id, utsSessionId))).resolves.toEqual({
      userId: user.id,
      targetPath: '/app-shell/github-app',
      webSessionPepper: 'pepper-at-mint',
      utsSessionId,
    });
  });

  it('refuses to spend a legacy row with no UTS browser session', async () => {
    const { token, userId } = await mintHandoff('/app-shell/github-app');
    await db
      .update(app_shell_handoff_tokens)
      .set({ uts_session_id: null })
      .where(eq(app_shell_handoff_tokens.kilo_user_id, userId));

    await expect(consumeAppShellHandoff(token, browser(userId))).resolves.toBeNull();
  });

  it('refuses a token minted before a web-session revocation', async () => {
    const { token, userId } = await mintHandoff('/app-shell/github-app', 'pepper-at-mint');

    // Browser sign-out, admin sign-out and Apple notifications rotate the
    // pepper without deleting the hand-off row.
    await revokeWebSessions(userId);

    await expect(consumeAppShellHandoff(token, browser(userId))).resolves.toBeNull();
    const [row] = await db
      .select({ consumedAt: app_shell_handoff_tokens.consumed_at })
      .from(app_shell_handoff_tokens)
      .where(eq(app_shell_handoff_tokens.kilo_user_id, userId));
    expect(row).toEqual({ consumedAt: null });
  });

  it('refuses a token minted under no pepper once the account has one', async () => {
    const { token, userId } = await mintHandoff('/app-shell/github-app');

    await revokeWebSessions(userId);

    await expect(consumeAppShellHandoff(token, browser(userId))).resolves.toBeNull();
  });

  it('does not spend a hand-off revoked by a browser sign-out', async () => {
    const { token, userId } = await mintHandoff('/app-shell/github-app', 'pepper-at-mint');
    await revokeWebSessions(userId);

    await expect(consumeAppShellHandoff(token, browser(userId))).resolves.toBeNull();
  });

  it('returns the bound hand-off when no revocation has touched it', async () => {
    const { token, userId } = await mintHandoff('/app-shell/github-app', 'pepper-at-mint');

    await expect(consumeAppShellHandoff(token, browser(userId))).resolves.toMatchObject({
      userId,
      targetPath: '/app-shell/github-app',
      utsSessionId: UTS_SESSION_ID,
    });
  });

  it('refuses a token whose expiry has passed', async () => {
    const { token, userId } = await mintHandoff('/app-shell/connected-accounts');

    await db
      .update(app_shell_handoff_tokens)
      .set({ expires_at: new Date(Date.now() - 1000).toISOString() })
      .where(
        and(
          eq(app_shell_handoff_tokens.kilo_user_id, userId),
          eq(app_shell_handoff_tokens.target_path, '/app-shell/connected-accounts')
        )
      );

    await expect(consumeAppShellHandoff(token, browser(userId))).resolves.toBeNull();
  });

  it('refuses an unknown token', async () => {
    await expect(
      consumeAppShellHandoff('not-a-minted-token', browser('user-1'))
    ).resolves.toBeNull();
    await expect(consumeAppShellHandoff('', browser('user-1'))).resolves.toBeNull();
  });

  it('sweeps expired and consumed rows and keeps a live token', async () => {
    const live = await mintHandoff('/app-shell/github-app');
    const expired = await mintHandoff('/app-shell/sign-in');
    const consumed = await mintHandoff('/app-shell/integrations/slack');

    await db
      .update(app_shell_handoff_tokens)
      .set({ expires_at: new Date(Date.now() - 1000).toISOString() })
      .where(eq(app_shell_handoff_tokens.kilo_user_id, expired.userId));
    await expect(
      consumeAppShellHandoff(consumed.token, browser(consumed.userId))
    ).resolves.not.toBeNull();

    await expect(cleanupExpiredAppShellHandoffTokens()).resolves.toBeGreaterThanOrEqual(2);

    const rowsOf = (userId: string) =>
      db
        .select()
        .from(app_shell_handoff_tokens)
        .where(eq(app_shell_handoff_tokens.kilo_user_id, userId));

    await expect(rowsOf(expired.userId)).resolves.toHaveLength(0);
    await expect(rowsOf(consumed.userId)).resolves.toHaveLength(0);
    await expect(rowsOf(live.userId)).resolves.toHaveLength(1);
  });

  it('stores only a digest of the token', async () => {
    const { token, userId } = await mintHandoff('/app-shell/integrations/slack');

    const rows = await db
      .select()
      .from(app_shell_handoff_tokens)
      .where(eq(app_shell_handoff_tokens.kilo_user_id, userId));

    expect(rows).toHaveLength(1);
    expect(rows[0]?.token_hash).not.toBe(token);
    expect(rows[0]?.token_hash).toHaveLength(64);
  });

  it('refuses to mint a token for a path outside the shell', async () => {
    const user = await insertTestUser();
    createdUserIds.push(user.id);

    await expect(
      createAppShellHandoff({
        userId: user.id,
        targetPath: '/credits',
        utsSessionId: UTS_SESSION_ID,
      })
    ).rejects.toThrow(/app-shell/);
  });

  it('refuses to mint an unbound token', async () => {
    const user = await insertTestUser();
    createdUserIds.push(user.id);

    await expect(
      createAppShellHandoff({
        userId: user.id,
        targetPath: '/app-shell/github-app',
        utsSessionId: '   ',
      })
    ).rejects.toThrow(/unbound/);
  });
});
