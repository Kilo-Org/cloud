import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { createConnectionTicket, resolveConnectionTicket } from '../../src/dos/connection-ticket';

async function mintTicket(userId: string) {
  const { ticket, secret, getStub } = createConnectionTicket(env.CONNECTION_TICKET_DO);
  await getStub().mint({ tenant: 'account', userId, expiresAt: Date.now() + 60_000, secret });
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
    await expect(consumeTicket(ticket)).resolves.toEqual({
      tenant: 'account',
      userId: 'usr_ticket_once',
    });
    await expect(consumeTicket(ticket)).resolves.toBeNull();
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
      leaseExpiresAt: Date.now() + 30_000,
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
