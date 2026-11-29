import { randomUUID } from 'node:crypto';
import { eq, inArray, sql } from 'drizzle-orm';
import {
  kilocode_users,
  web_browser_authorities,
  web_browser_continuations,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { revokeWebSessions } from '@kilocode/web-shared/lib/web-session-revocation';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  consumeOpenAiConnectIntent,
  createLegacyBrowserBinding,
  publishBrowserAuthority,
  readBrowserAuthority,
  readBrowserContinuation,
  readOpenAiConnectIntent,
  registerOpenAiConnectIntent,
  reserveBrowserAuthority,
  retireBrowserAuthority,
  storeBrowserContinuation,
} from './web-browser-authority';

const lifetimeSeconds = 900;

test('distinct OpenAI states compete for one intent and a partial claim rolls back', async () => {
  const { id: userId } = await insertTestUser();
  const intentId = randomUUID();
  const legacySession = { userId, webSessionId: randomUUID(), webSessionPepper: null };
  const before = Date.now();
  const binding = await registerOpenAiConnectIntent({
    intentId,
    userId,
    secure: true,
    cookieHeader: null,
    lifetimeSeconds,
    unboundSession: { ...legacySession, family: 'nextauth' },
  });
  if (binding === null) throw new Error('Expected binding bootstrap for the unscoped fixture');
  const cookie = `${binding.name}=${binding.value}`;
  const selected = await readBrowserAuthority(cookie, true);
  if (selected.kind !== 'initial') throw new Error('Expected a registered initial binding');
  const { authority } = selected;
  const sessionProof = { webSessionPepper: null, verifiedExpiresAt: authority.expires_at };
  try {
    const intent = await readOpenAiConnectIntent(intentId);
    expect(intent).toMatchObject({
      binding_hash: authority.binding_hash,
      generation: authority.generation,
      user_id: userId,
    });
    expect(Date.parse(intent?.expires_at ?? '')).toBeGreaterThanOrEqual(
      before + lifetimeSeconds * 1000
    );

    await expect(
      consumeOpenAiConnectIntent(randomUUID(), authority, intentId, userId, sessionProof)
    ).resolves.toBe(false);
    expect(await readOpenAiConnectIntent(intentId)).toEqual(intent);

    const states = [randomUUID(), randomUUID()];
    for (const state of states) {
      await storeBrowserContinuation(state, authority, {
        kind: 'oauth_start',
        user_id: userId,
        facts: { openAiLink: { intentId } },
      });
    }
    await expect(
      consumeOpenAiConnectIntent(
        states[0],
        { ...authority, generation: randomUUID() },
        intentId,
        userId,
        sessionProof
      )
    ).resolves.toBe(false);
    const otherIntentId = randomUUID();
    await expect(
      registerOpenAiConnectIntent({
        intentId: otherIntentId,
        userId,
        cookieHeader: cookie,
        secure: true,
        lifetimeSeconds,
      })
    ).resolves.toBeNull();
    await expect(
      consumeOpenAiConnectIntent(states[0], authority, otherIntentId, userId, sessionProof)
    ).resolves.toBe(false);
    expect(await readOpenAiConnectIntent(otherIntentId)).toBeDefined();
    const wins = await Promise.all(
      states.map(state =>
        consumeOpenAiConnectIntent(state, authority, intentId, userId, sessionProof)
      )
    );
    expect(wins.filter(Boolean)).toHaveLength(1);
    expect(await readOpenAiConnectIntent(intentId)).toBeUndefined();

    const won = states[wins.indexOf(true)];
    const lost = states[wins.indexOf(false)];
    expect(await readBrowserContinuation(won, 'oauth_start')).toBeUndefined();
    expect(await readBrowserContinuation(lost, 'oauth_start')).toMatchObject({ user_id: userId });
    await expect(
      consumeOpenAiConnectIntent(lost, authority, intentId, userId, sessionProof)
    ).resolves.toBe(false);
    expect(await readBrowserContinuation(lost, 'oauth_start')).toMatchObject({ user_id: userId });
  } finally {
    await db
      .delete(web_browser_authorities)
      .where(eq(web_browser_authorities.binding_hash, authority.binding_hash));
    await db.delete(kilocode_users).where(eq(kilocode_users.id, userId));
  }
});

async function removeLegacyBindingFixture(userId: string): Promise<void> {
  const bindings = await db
    .selectDistinct({ hash: web_browser_continuations.binding_hash })
    .from(web_browser_continuations)
    .where(eq(web_browser_continuations.user_id, userId));
  if (bindings.length !== 0) {
    await db.delete(web_browser_authorities).where(
      inArray(
        web_browser_authorities.binding_hash,
        bindings.map(binding => binding.hash)
      )
    );
  }
  await db.delete(kilocode_users).where(eq(kilocode_users.id, userId));
}

test('an initial connect claim requires a verified credential expiry strictly after database time', async () => {
  const { id: userId } = await insertTestUser();
  const legacySession = { userId, webSessionId: randomUUID(), webSessionPepper: null };
  try {
    const binding = (await createLegacyBrowserBinding(true, legacySession)).split(';')[0];
    const selected = await readBrowserAuthority(binding, true);
    if (selected.kind !== 'initial') throw new Error('Expected an initial authority');
    const { authority } = selected;
    const intentId = randomUUID();
    const state = randomUUID();
    await registerOpenAiConnectIntent({
      intentId,
      userId,
      cookieHeader: binding,
      secure: true,
      lifetimeSeconds,
    });
    await storeBrowserContinuation(state, authority, {
      kind: 'oauth_start',
      user_id: userId,
      facts: { openAiLink: { intentId } },
    });
    const { rows } = await db.execute<{ expired: string; future: string }>(sql`
      SELECT clock_timestamp()::text AS expired,
        (clock_timestamp() + interval '1 day')::text AS future
    `);
    const [deadlines] = rows;
    if (deadlines === undefined) throw new Error('Expected database clock');

    for (const verifiedExpiresAt of [undefined, deadlines.expired]) {
      await expect(
        consumeOpenAiConnectIntent(state, authority, intentId, userId, {
          webSessionPepper: null,
          verifiedExpiresAt,
        })
      ).resolves.toBe(false);
      expect(await readOpenAiConnectIntent(intentId)).toBeDefined();
      expect(await readBrowserContinuation(state, 'oauth_start')).toBeDefined();
    }
    await expect(
      consumeOpenAiConnectIntent(state, authority, intentId, userId, {
        webSessionPepper: null,
        verifiedExpiresAt: deadlines.future,
      })
    ).resolves.toBe(true);
    expect(await readOpenAiConnectIntent(intentId)).toBeUndefined();
    expect(await readBrowserContinuation(state, 'oauth_start')).toBeUndefined();
  } finally {
    await removeLegacyBindingFixture(userId);
  }
});

async function waitForBootstrapLockWaiters(holderPid: number, count: number): Promise<void> {
  for (let attempt = 0; attempt < 2_000; attempt++) {
    // The second waiter may be blocked by the first tuple-lock waiter instead of the holder.
    const { rows } = await db.execute<{ waiters: number }>(sql`
      WITH RECURSIVE waiting(pid) AS (
        SELECT ${holderPid}::int
        UNION
        SELECT activity.pid FROM pg_stat_activity activity, waiting
        WHERE activity.datname = current_database() AND activity.wait_event_type = 'Lock'
          AND waiting.pid = ANY(pg_blocking_pids(activity.pid))
      )
      SELECT count(*)::int - 1 AS waiters FROM waiting
    `);
    if (rows[0]?.waiters === count) return;
  }
  throw new Error('Expected the bootstraps to queue behind the fixture user lock');
}

test.each(['connect', 'csrf'] as const)(
  'overlapping legacy bootstraps share one binding without shortening publication when %s arrives first',
  async first => {
    if (first !== 'connect' && first !== 'csrf') throw new Error('Unexpected first operation');
    const { id: userId } = await insertTestUser();
    const legacySession = { userId, webSessionId: randomUUID(), webSessionPepper: null };
    const intentId = randomUUID();
    const operations = {
      connect: async () => {
        const cookie = await registerOpenAiConnectIntent({
          intentId,
          userId,
          secure: true,
          cookieHeader: null,
          lifetimeSeconds,
          unboundSession: { ...legacySession, family: 'nextauth' },
        });
        if (cookie === null) throw new Error('Expected a binding cookie from connect');
        return `${cookie.name}=${cookie.value}; Path=/; Expires=${cookie.expires.toUTCString()}; HttpOnly; SameSite=Lax; Secure`;
      },
      csrf: () => createLegacyBrowserBinding(true, legacySession),
    };
    const second = first === 'connect' ? 'csrf' : 'connect';
    const operationsToRun = [first, second] as const;
    const inFlight: Promise<string>[] = [];
    try {
      await db.transaction(async tx => {
        await tx
          .select({ id: kilocode_users.id })
          .from(kilocode_users)
          .where(eq(kilocode_users.id, userId))
          .for('no key update');
        const { rows } = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
        if (rows[0] === undefined) throw new Error('Expected a fixture lock holder');
        for (const operation of operationsToRun) {
          const result = operations[operation]();
          void result.catch(() => undefined);
          inFlight.push(result);
          await waitForBootstrapLockWaiters(rows[0].pid, inFlight.length);
        }
      });
      const [firstCookie, secondCookie] = await Promise.all(inFlight);
      expect(firstCookie === secondCookie).toBe(true);
      const cookie = firstCookie.split(';')[0];
      expect(cookie.includes(legacySession.webSessionId)).toBe(false);
      const selected = await readBrowserAuthority(cookie, true);
      if (selected.kind !== 'initial') throw new Error('Expected one initial authority');
      expect(await readOpenAiConnectIntent(intentId)).toMatchObject({
        binding_hash: selected.authority.binding_hash,
        generation: selected.authority.generation,
      });
      const later = Date.now() + 10_000;
      const clock = jest.spyOn(Date, 'now').mockReturnValue(later);
      try {
        expect((await createLegacyBrowserBinding(true, legacySession)) === firstCookie).toBe(true);
      } finally {
        clock.mockRestore();
      }
      const anotherCookie = await createLegacyBrowserBinding(true, {
        ...legacySession,
        webSessionId: randomUUID(),
      });
      expect(anotherCookie.split(';')[0] === cookie).toBe(false);

      const operation = randomUUID();
      expect(
        await reserveBrowserAuthority(
          selected.authority.binding_hash,
          selected.authority.generation,
          operation,
          'issue'
        )
      ).toBe(true);
      const generation = randomUUID();
      const publishedAt = Date.now();
      const published = await publishBrowserAuthority(
        selected.authority,
        operation,
        {
          generation,
          family: 'nextauth',
          userId,
          credential: 'published-session-fixture',
          expiresAt: new Date(publishedAt + 3_600_000).toISOString(),
        },
        true,
        cookie
      );
      if (published === null) throw new Error('Expected the scoped publication to succeed');

      const afterBootstrapExpiry = Date.parse(selected.authority.binding_expires_at) + 1000;
      for (const delayedAt of [publishedAt, afterBootstrapExpiry]) {
        const jar = new Map<string, { pair: string; expiresAt: number }>();
        const deliveries = [
          { at: publishedAt, cookies: [firstCookie, ...published] },
          { at: delayedAt, cookies: [secondCookie] },
        ];
        for (const { at, cookies } of deliveries) {
          for (const setCookie of cookies) {
            const [pair] = setCookie.split(';');
            const name = pair.slice(0, pair.indexOf('='));
            const expires = /; Expires=([^;]+)/.exec(setCookie)?.[1];
            const expiresAt =
              expires === undefined
                ? at + Number(/; Max-Age=(\d+)/.exec(setCookie)?.[1]) * 1000
                : Date.parse(expires);
            if (expiresAt > at) jar.set(name, { pair, expiresAt });
            else jar.delete(name);
          }
        }
        // Before the short deadline both cookie names may coexist; afterwards only the
        // publication may keep the binding alive, even if the delayed reply was already expired.
        const checkpoints =
          delayedAt === publishedAt ? [publishedAt, afterBootstrapExpiry] : [delayedAt];
        for (const at of checkpoints) {
          const header = [...jar.values()]
            .filter(value => value.expiresAt > at)
            .map(value => value.pair)
            .join('; ');
          const responseClock = jest.spyOn(Date, 'now').mockReturnValue(at);
          try {
            expect(await readBrowserAuthority(header, true)).toMatchObject({
              kind: 'current',
              authority: { generation, user_id: userId },
            });
          } finally {
            responseClock.mockRestore();
          }
        }
      }
    } finally {
      await Promise.allSettled(inFlight);
      await removeLegacyBindingFixture(userId);
    }
  }
);

test('an expired inert legacy bootstrap is replaced without waiting for cleanup', async () => {
  const { id: userId } = await insertTestUser();
  const legacySession = { userId, webSessionId: randomUUID(), webSessionPepper: null };
  try {
    const oldIntentId = randomUUID();
    const issued = await registerOpenAiConnectIntent({
      intentId: oldIntentId,
      userId,
      cookieHeader: null,
      secure: true,
      lifetimeSeconds,
      unboundSession: { ...legacySession, family: 'nextauth' },
    });
    if (issued === null) throw new Error('Expected an initial binding');
    const oldCookie = `${issued.name}=${issued.value}`;
    const old = await readBrowserAuthority(oldCookie, true);
    if (old.kind !== 'initial') throw new Error('Expected an initial authority');
    const expiredAt = new Date(0).toISOString();
    const [expired] = await db
      .update(web_browser_authorities)
      .set({ expires_at: expiredAt, binding_expires_at: expiredAt })
      .where(eq(web_browser_authorities.binding_hash, old.authority.binding_hash))
      .returning({ hash: web_browser_authorities.binding_hash });
    expect(expired).toBeDefined();
    expect(await readOpenAiConnectIntent(oldIntentId)).toBeDefined();

    const replacementCookie = await createLegacyBrowserBinding(true, legacySession);
    const replacement = await readBrowserAuthority(replacementCookie.split(';')[0], true);
    if (replacement.kind !== 'initial') throw new Error('Expected a replacement initial authority');
    expect(replacement.authority.generation).not.toBe(old.authority.generation);
    expect(replacement.authority.binding_hash).not.toBe(old.authority.binding_hash);
    expect(await readBrowserAuthority(oldCookie, true)).toEqual({ kind: 'unavailable' });
    expect(await readOpenAiConnectIntent(oldIntentId)).toBeUndefined();
    expect((await createLegacyBrowserBinding(true, legacySession)) === replacementCookie).toBe(
      true
    );
  } finally {
    await removeLegacyBindingFixture(userId);
  }
});

test.each(['fenced end', 'live expiry', 'legacy revocation'] as const)(
  'a snapshot taken before %s cannot claim either stored proof',
  async retirement => {
    const { id: userId } = await insertTestUser();
    const legacySession = { userId, webSessionId: randomUUID(), webSessionPepper: null };
    try {
      let cookie = (await createLegacyBrowserBinding(true, legacySession)).split(';')[0];
      const initial = await readBrowserAuthority(cookie, true);
      if (initial.kind !== 'initial') throw new Error('Expected initial authority');
      let expected = initial.authority;
      if (retirement !== 'legacy revocation') {
        const operation = randomUUID();
        expect(
          await reserveBrowserAuthority(
            expected.binding_hash,
            expected.generation,
            operation,
            'issue'
          )
        ).toBe(true);
        const published = await publishBrowserAuthority(
          expected,
          operation,
          {
            generation: randomUUID(),
            family: 'nextauth',
            userId,
            credential: 'fixture-scoped-credential',
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          },
          true,
          cookie
        );
        if (published === null) throw new Error('Expected established browser authority');
        cookie = published.map(value => value.split(';')[0]).join('; ');
        const live = await readBrowserAuthority(cookie, true);
        if (live.kind !== 'current') throw new Error('Expected a current scoped session');
        expected = live.authority;
      }

      const intentId = randomUUID();
      const state = randomUUID();
      await expect(
        registerOpenAiConnectIntent({
          intentId,
          userId,
          secure: true,
          cookieHeader: cookie,
          lifetimeSeconds,
        })
      ).resolves.toBeNull();
      await storeBrowserContinuation(state, expected, {
        kind: 'oauth_start',
        user_id: userId,
        facts: { openAiLink: { intentId } },
      });

      if (retirement === 'fenced end') {
        await expect(createLegacyBrowserBinding(true, legacySession)).rejects.toThrow(
          'Legacy browser binding is no longer initial'
        );
        const end = randomUUID();
        expect(
          await reserveBrowserAuthority(expected.binding_hash, expected.generation, end, 'end')
        ).toBe(true);
        await expect(
          retireBrowserAuthority(expected, end, true, cookie, 'confirmed')
        ).resolves.not.toBeNull();
        expect(await readBrowserAuthority(cookie, true)).toMatchObject({ kind: 'ended' });
        await expect(createLegacyBrowserBinding(true, legacySession)).rejects.toThrow(
          'Legacy browser binding is no longer initial'
        );
      } else if (retirement === 'legacy revocation') {
        await expect(revokeWebSessions(userId)).resolves.not.toBeNull();
        expect(await readBrowserAuthority(cookie, true)).toMatchObject({ kind: 'initial' });
      } else {
        await db
          .update(web_browser_authorities)
          .set({ expires_at: new Date(0).toISOString() })
          .where(eq(web_browser_authorities.binding_hash, expected.binding_hash));
        expect(await readBrowserAuthority(cookie, true)).toMatchObject({ kind: 'recoverable' });
      }

      await expect(
        consumeOpenAiConnectIntent(state, expected, intentId, userId, {
          webSessionPepper: null,
          verifiedExpiresAt: retirement === 'legacy revocation' ? expected.expires_at : undefined,
        })
      ).resolves.toBe(false);
      expect(await readOpenAiConnectIntent(intentId)).toBeDefined();
      expect(await readBrowserContinuation(state, 'oauth_start')).toBeDefined();
    } finally {
      await removeLegacyBindingFixture(userId);
    }
  }
);
