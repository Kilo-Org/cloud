import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';

import type { UserSessionDO } from '../do/user-session-do';

function getStub(userId: string) {
  const id = env.USER_SESSION_DO.idFromName(userId);
  return env.USER_SESSION_DO.get(id);
}

async function attachContexts(
  stub: ReturnType<typeof getStub>,
  contexts: string[]
): Promise<WebSocket> {
  const res = await stub.fetch('https://do/connect', {
    headers: { Upgrade: 'websocket' },
  });
  const ws = res.webSocket!;
  ws.accept();
  ws.send(JSON.stringify({ type: 'context.subscribe', contexts }));
  await new Promise(r => setTimeout(r, 50));
  return ws;
}

describe('UserSessionDO.hasContext', () => {
  it('returns false when no sockets are open', async () => {
    const stub = getStub('has-context-user-no-sockets');
    await runInDurableObject(stub, async (instance: UserSessionDO) => {
      expect(await instance.hasContext('/presence/web')).toBe(false);
    });
  });

  it('returns true when at least one socket has subscribed to the context', async () => {
    const stub = getStub('user-one-sub');
    await attachContexts(stub, ['/presence/web']);
    await runInDurableObject(stub, async (instance: UserSessionDO) => {
      expect(await instance.hasContext('/presence/web')).toBe(true);
    });
  });

  it('returns false for contexts no socket has subscribed to', async () => {
    const stub = getStub('has-context-user-other-sub');
    await attachContexts(stub, ['/presence/web']);
    await runInDurableObject(stub, async (instance: UserSessionDO) => {
      expect(await instance.hasContext('/presence/app')).toBe(false);
    });
  });

  it('returns true if any socket among many has the context', async () => {
    const stub = getStub('user-many-subs');
    await attachContexts(stub, ['/presence/web']);
    await attachContexts(stub, ['/presence/app']);
    await runInDurableObject(stub, async (instance: UserSessionDO) => {
      expect(await instance.hasContext('/presence/app')).toBe(true);
    });
  });

  it('returns the same answer on repeated calls with a subscription, changing no state', async () => {
    const stub = getStub('has-context-user-repeat-sub');
    await attachContexts(stub, ['/presence/web']);
    const observed = await runInDurableObject(stub, async (instance: UserSessionDO, state) => {
      const attachmentsBefore = state.getWebSockets().map(ws => ws.deserializeAttachment());
      const results = await Promise.all([
        instance.hasContext('/presence/web'),
        instance.hasContext('/presence/web'),
        instance.hasContext('/presence/app'),
      ]);
      return {
        results,
        attachmentsBefore,
        attachmentsAfter: state.getWebSockets().map(ws => ws.deserializeAttachment()),
      };
    });

    expect(observed.results).toEqual([true, true, false]);
    expect(observed.attachmentsBefore).toEqual([
      { contexts: ['/presence/web'], seq: 0, acked: 0, ackReceived: false },
    ]);
    expect(observed.attachmentsAfter).toEqual(observed.attachmentsBefore);
  });

  it('ignores UTS sockets past their authorization or freshness deadline without mutating them', async () => {
    const userId = 'has-context-uts-deadlines';
    const stub = getStub(userId);
    const ws = await attachContexts(stub, ['/presence/web']);
    const now = Date.now();
    const session = {
      sub: userId,
      sid: 'f15358d0-b1a0-4db6-bbef-4dc7c3acfe91',
      issuedAt: Math.floor(now / 1000) - 60,
      expiresAt: Math.floor(now / 1000) + 600,
      kid: 'uts-token-00-test',
    };

    const observed = await runInDurableObject(stub, async (instance: UserSessionDO, state) => {
      const socket = state.getWebSockets()[0]!;
      const raw = socket.deserializeAttachment() as Record<string, unknown>;

      socket.serializeAttachment({
        ...raw,
        utsSession: session,
        utsAuthorizedAt: now - 13 * 60 * 60 * 1000,
        utsCheckBy: now + 30_000,
      });
      const hardDeadlineAttachment = socket.deserializeAttachment();
      const liveBeforeDeadline = await instance.hasContext('/presence/web');
      const hardDeadlineAfter = socket.deserializeAttachment();

      socket.serializeAttachment({
        ...raw,
        utsSession: session,
        utsAuthorizedAt: now,
        utsCheckBy: now + 30_000,
      });
      const live = await instance.hasContext('/presence/web');

      socket.serializeAttachment({
        ...raw,
        utsSession: session,
        utsAuthorizedAt: now,
        utsCheckBy: now - 1,
      });
      const staleBefore = socket.deserializeAttachment();
      const stale = await instance.hasContext('/presence/web');
      return {
        liveBeforeDeadline,
        live,
        stale,
        hardDeadlineAfter,
        hardDeadlineAttachment,
        staleAfter: socket.deserializeAttachment(),
        staleBefore,
      };
    });

    expect(observed.liveBeforeDeadline).toBe(false);
    expect(observed.live).toBe(true);
    expect(observed.stale).toBe(false);
    expect(observed.hardDeadlineAfter).toEqual(observed.hardDeadlineAttachment);
    expect(observed.staleAfter).toEqual(observed.staleBefore);
    ws.close();
  });
});
