import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { kilocode_users, web_browser_authorities } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  consumeOpenAiConnectIntent,
  readBrowserAuthority,
  readBrowserContinuation,
  readOpenAiConnectIntent,
  registerOpenAiConnectIntent,
  storeBrowserContinuation,
} from './web-browser-authority';

const lifetimeSeconds = 900;

test('distinct OpenAI states compete for one intent and a partial claim rolls back', async () => {
  const { id: userId } = await insertTestUser();
  const intentId = randomUUID();
  const before = Date.now();
  const binding = await registerOpenAiConnectIntent({
    intentId,
    userId,
    secure: true,
    cookieHeader: null,
    lifetimeSeconds,
  });
  if (binding === null) throw new Error('Expected binding bootstrap for the unscoped fixture');
  const cookie = `${binding.name}=${binding.value}`;
  const selected = await readBrowserAuthority(cookie, true);
  if (selected.kind !== 'initial') throw new Error('Expected a registered initial binding');
  const { authority } = selected;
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

    expect(await consumeOpenAiConnectIntent(randomUUID(), authority, intentId, userId)).toBe(false);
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
        userId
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
      consumeOpenAiConnectIntent(states[0], authority, otherIntentId, userId)
    ).resolves.toBe(false);
    expect(await readOpenAiConnectIntent(otherIntentId)).toBeDefined();
    const wins = await Promise.all(
      states.map(state => consumeOpenAiConnectIntent(state, authority, intentId, userId))
    );
    expect(wins.filter(Boolean)).toHaveLength(1);
    expect(await readOpenAiConnectIntent(intentId)).toBeUndefined();

    const won = states[wins.indexOf(true)];
    const lost = states[wins.indexOf(false)];
    expect(await readBrowserContinuation(won, 'oauth_start')).toBeUndefined();
    expect(await readBrowserContinuation(lost, 'oauth_start')).toMatchObject({ user_id: userId });
    expect(await consumeOpenAiConnectIntent(lost, authority, intentId, userId)).toBe(false);
    expect(await readBrowserContinuation(lost, 'oauth_start')).toMatchObject({ user_id: userId });
  } finally {
    await db
      .delete(web_browser_authorities)
      .where(eq(web_browser_authorities.binding_hash, authority.binding_hash));
    await db.delete(kilocode_users).where(eq(kilocode_users.id, userId));
  }
});
