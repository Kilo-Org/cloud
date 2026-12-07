import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { app } from '../../src/app';
import { createConnectionTicket, resolveConnectionTicket } from '../../src/dos/connection-ticket';

async function mintTicket(userId: string, subscriptionOnly = false) {
  const { ticket, secret, getStub } = createConnectionTicket(
    env.CONNECTION_TICKET_DO,
    subscriptionOnly
  );
  await getStub().mint(
    { tenant: 'account', userId, expiresAt: Date.now() + 60_000, secret },
    { mintId: crypto.randomUUID(), attempt: 1 }
  );
  return ticket;
}

async function consumeTicket(ticket: string) {
  const resolved = resolveConnectionTicket(env.CONNECTION_TICKET_DO, ticket);
  return resolved ? resolved.stub.consume(resolved.secret) : null;
}

function upgrade(query: string) {
  return app.fetch(
    new Request(`http://local/api/user/web?${query}`, { headers: { Upgrade: 'websocket' } }),
    env
  );
}

async function openSocket(query: string) {
  const response = await upgrade(query);
  const socket = response.webSocket;
  if (response.status !== 101 || !socket)
    throw new Error(`Expected upgrade, got ${response.status}`);
  socket.accept();
  return socket;
}

// `exit_cli` without a session is allowlisted but malformed: a full socket answers
// INVALID_COMMAND, a subscription socket refuses it before validation.
function invalidExitAnswer(socket: WebSocket, id: string) {
  const { promise, resolve } = Promise.withResolvers<unknown>();
  socket.addEventListener('message', event => {
    if (typeof event.data !== 'string') return;
    const frame = JSON.parse(event.data);
    if (frame.type === 'response' && frame.id === id) resolve(frame.error?.code);
  });
  socket.send(JSON.stringify({ type: 'command', id, command: 'exit_cli' }));
  return promise;
}

describe('connection ticket integration', () => {
  it('consumes a unique-id ticket exactly once', async () => {
    const ticket = await mintTicket('usr_ticket_once');

    expect(ticket).toMatch(/^[0-9a-f]{64}\.[0-9a-f-]{36}$/);
    await expect(consumeTicket(ticket)).resolves.toEqual({
      tenant: 'account',
      userId: 'usr_ticket_once',
    });
    await expect(consumeTicket(ticket)).resolves.toBeNull();
  });

  it('retains verified device context during one-use redemption', async () => {
    const { secret, getStub } = createConnectionTicket(env.CONNECTION_TICKET_DO);
    const deviceSessionId = crypto.randomUUID();
    const stub = getStub();
    await stub.mint({
      tenant: 'account',
      userId: 'user-1',
      deviceSessionId,
      expiresAt: Date.now() + 30_000,
      secret,
    });
    expect(await stub.consume(secret)).toEqual({
      tenant: 'account',
      userId: 'user-1',
      deviceSessionId,
    });
    expect(await stub.consume(secret)).toBeNull();
  });

  it('carries the same account and grant through a one-use ticket', async () => {
    const { ticket, secret, getStub } = createConnectionTicket(env.CONNECTION_TICKET_DO);
    const now = Math.floor(Date.now() / 1000);
    const session = {
      sub: 'usr_ticket_grant',
      sid: crypto.randomUUID(),
      issuedAt: now,
      expiresAt: now + 90,
    };
    await getStub().mint({
      tenant: 'account',
      userId: session.sub,
      expiresAt: (now + 30) * 1000,
      secret,
      session,
    });
    const redeemed = await Promise.all([consumeTicket(ticket), consumeTicket(ticket)]);
    expect(redeemed).toEqual(
      expect.arrayContaining([{ tenant: 'account', userId: session.sub, session }, null])
    );
    await expect(consumeTicket(ticket)).resolves.toBeNull();
  });

  it('cannot consume a subscription ticket after stripping its capability marker', async () => {
    const ticket = await mintTicket('usr_subscription', true);
    const [objectId, , secret] = ticket.split('.');
    await expect(consumeTicket(`${objectId}.${secret}`)).resolves.toBeNull();
    const fresh = await mintTicket('usr_subscription', true);
    expect(resolveConnectionTicket(env.CONNECTION_TICKET_DO, fresh)?.subscriptionOnly).toBe(true);
    await expect(consumeTicket(fresh)).resolves.toEqual({
      tenant: 'account',
      userId: 'usr_subscription',
    });
    await expect(consumeTicket(fresh)).resolves.toBeNull();
  });

  it('carries the subscription restriction from the one-use ticket to a live relay socket', async () => {
    const ticket = await mintTicket('usr_subscription_socket', true);
    // A client query cannot lift the restriction the consumed ticket carries.
    const socket = await openSocket(`ticket=${ticket}&subscriptionOnly=false`);
    try {
      await expect(invalidExitAnswer(socket, 'fixture-command')).resolves.toBe(
        'COMMAND_NOT_ALLOWED'
      );
    } finally {
      socket.close();
    }
    expect((await upgrade(`ticket=${ticket}`)).status).toBe(401);
  });

  it('opens a subscription lane beside a full lane without displacing it', async () => {
    const userId = 'usr_subscription_lane';
    const full = await openSocket(`ticket=${await mintTicket(userId)}&connectionId=lane`);
    const closed = Promise.withResolvers<number>();
    full.addEventListener('close', event => closed.resolve(event.code));
    const subscription = await openSocket(
      `ticket=${await mintTicket(userId, true)}&connectionId=lane`
    );
    try {
      await expect(invalidExitAnswer(subscription, 'subscription-command')).resolves.toBe(
        'COMMAND_NOT_ALLOWED'
      );
      await expect(invalidExitAnswer(full, 'full-command')).resolves.toBe('INVALID_COMMAND');
      // Only a full ticket replaces the full lane.
      const replacement = await openSocket(`ticket=${await mintTicket(userId)}&connectionId=lane`);
      await expect(closed.promise).resolves.toBe(1000);
      replacement.close();
    } finally {
      subscription.close();
      full.close();
    }
  });

  it('redeems a tenant interrupt exactly once without converting it to an account relay ticket', async () => {
    const { ticket, secret, getStub } = createConnectionTicket(env.CONNECTION_TICKET_DO);
    const now = Math.floor(Date.now() / 1000);
    const org = crypto.randomUUID();
    const grant = {
      sub: 'usr_ticket_interrupt',
      sid: crypto.randomUUID(),
      organizationId: org,
      issuedAt: now,
      expiresAt: now + 60,
    };
    const target = {
      organizationId: org,
      sessionId: `ses_${'a'.repeat(26)}`,
      worktreeId: null,
      command: 'interrupt' as const,
      connectionId: crypto.randomUUID(),
      instanceId: crypto.randomUUID(),
      fence: crypto.randomUUID(),
    };
    const state = { grant, target, secret, expiresAt: Date.now() + 5_000 };
    const stub = getStub();
    await stub.mintInterrupt(state);
    await expect(consumeTicket(ticket)).resolves.toBeNull();
    const attempts = await Promise.all([
      stub.consumeInterrupt(secret),
      stub.consumeInterrupt(secret),
    ]);
    expect(attempts).toEqual(expect.arrayContaining([state, null]));
  });

  it('rejects a forged secret for a real object id', async () => {
    const ticket = await mintTicket('usr_ticket_forged');
    const [objectId] = ticket.split('.');

    await expect(consumeTicket(`${objectId}.${crypto.randomUUID()}`)).resolves.toBeNull();
    await expect(consumeTicket(ticket)).resolves.toBeNull();
  });

  it('rejects a legacy UUID ticket and an id from no namespace', async () => {
    await expect(consumeTicket(crypto.randomUUID())).resolves.toBeNull();
    await expect(consumeTicket(`${'0'.repeat(64)}.${crypto.randomUUID()}`)).resolves.toBeNull();
  });
});
