import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { app } from '../../src/app';
import { createConnectionTicket, resolveConnectionTicket } from '../../src/dos/connection-ticket';

async function mintTicket(userId: string, subscriptionOnly = false) {
  const { ticket, secret, getStub } = createConnectionTicket(
    env.CONNECTION_TICKET_DO,
    subscriptionOnly
  );
  await getStub().mint({ userId, expiresAt: Date.now() + 60_000, secret });
  return ticket;
}

async function consumeTicket(ticket: string) {
  const resolved = resolveConnectionTicket(env.CONNECTION_TICKET_DO, ticket);
  return resolved ? resolved.stub.consume(resolved.secret) : null;
}

describe('connection ticket integration', () => {
  it('consumes a unique-id ticket exactly once', async () => {
    const ticket = await mintTicket('usr_ticket_once');

    expect(ticket).toMatch(/^[0-9a-f]{64}\.[0-9a-f-]{36}$/);
    await expect(consumeTicket(ticket)).resolves.toEqual({ userId: 'usr_ticket_once' });
    await expect(consumeTicket(ticket)).resolves.toBeNull();
  });

  it('cannot consume a subscription ticket after stripping its capability marker', async () => {
    const ticket = await mintTicket('usr_subscription', true);
    const [objectId, , secret] = ticket.split('.');
    await expect(consumeTicket(`${objectId}.${secret}`)).resolves.toBeNull();
    const fresh = await mintTicket('usr_subscription', true);
    expect(resolveConnectionTicket(env.CONNECTION_TICKET_DO, fresh)?.subscriptionOnly).toBe(true);
    await expect(consumeTicket(fresh)).resolves.toEqual({ userId: 'usr_subscription' });
    await expect(consumeTicket(fresh)).resolves.toBeNull();
  });

  it('carries the subscription restriction from the one-use ticket to a live relay socket', async () => {
    const ticket = await mintTicket('usr_subscription_socket', true);
    const response = await app.fetch(
      new Request(`http://local/api/user/web?ticket=${ticket}`, {
        headers: { Upgrade: 'websocket' },
      }),
      env
    );
    const socket = response.webSocket;
    if (response.status !== 101 || !socket)
      throw new Error(`Expected upgrade, got ${response.status}`);
    const { promise, resolve } = Promise.withResolvers<unknown>();
    socket.accept();
    socket.addEventListener('message', event => {
      if (typeof event.data !== 'string') return;
      const frame = JSON.parse(event.data);
      if (frame.type === 'response' && frame.id === 'fixture-command') resolve(frame);
    });
    try {
      socket.send(
        JSON.stringify({ type: 'command', id: 'fixture-command', command: 'list_models' })
      );
      await expect(promise).resolves.toMatchObject({ error: { code: 'COMMAND_NOT_ALLOWED' } });
    } finally {
      socket.close();
    }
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
