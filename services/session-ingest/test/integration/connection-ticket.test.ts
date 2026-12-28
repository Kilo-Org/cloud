import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { app } from '../../src/app';
import {
  CONNECTION_TICKET_SHARD_COUNT,
  connectionTicketShardName,
  createConnectionTicket,
  parseConnectionTicket,
  resolveConnectionTicket,
  signConnectionTicket,
  signConnectionTicketV2,
} from '../../src/dos/connection-ticket';
import type { Env } from '../../src/env';
import { testSts } from '../../src/sts-test-fixture';

const TEST_SECRET = 'test-secret-that-is-long-enough-for-hs256';
const ticketEnv = Object.assign(Object.create(env), {
  STS: testSts({ NEXTAUTH_SECRET: TEST_SECRET }),
}) as Env;

async function mintTicket(userId: string, subscriptionOnly = false) {
  const expiresAt = Date.now() + 60_000;
  const { ticket, secret, getStub } = await createConnectionTicket(
    env.CONNECTION_TICKET_DO,
    TEST_SECRET,
    expiresAt,
    subscriptionOnly
  );
  await getStub().mint(
    { tenant: 'account', userId, expiresAt, secret },
    { mintId: crypto.randomUUID(), attempt: 1 }
  );
  return ticket;
}

async function consumeTicket(ticket: string) {
  const resolved = await resolveConnectionTicket(env.CONNECTION_TICKET_DO, ticket, TEST_SECRET);
  return resolved ? resolved.stub.consume(resolved.secret) : null;
}

function upgrade(query: string, requestEnv: Env = ticketEnv) {
  return app.fetch(
    new Request(`http://local/api/user/web?${query}`, { headers: { Upgrade: 'websocket' } }),
    requestEnv
  );
}

function countingNamespace() {
  const calls = { idFromString: 0, get: 0 };
  const namespace = {
    idFromName: (name: string) => env.CONNECTION_TICKET_DO.idFromName(name),
    idFromString: (id: string) => {
      calls.idFromString++;
      return env.CONNECTION_TICKET_DO.idFromString(id);
    },
    get: (id: DurableObjectId, options?: DurableObjectNamespaceGetDurableObjectOptions) => {
      calls.get++;
      return env.CONNECTION_TICKET_DO.get(id, options);
    },
  } as unknown as Env['CONNECTION_TICKET_DO'];
  const ticketEnvWithNamespace = Object.create(ticketEnv) as Env;
  // Own property, not assignment: assigning through the inherited env proxy mutates the test env.
  Object.defineProperty(ticketEnvWithNamespace, 'CONNECTION_TICKET_DO', {
    value: namespace,
    enumerable: true,
    configurable: true,
    writable: true,
  });
  return { namespace, calls, ticketEnvWithNamespace };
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
  it('consumes a shard ticket exactly once', async () => {
    const ticket = await mintTicket('usr_ticket_once');

    expect(ticket).toMatch(/^[0-9a-f]{64}_[0-9a-f]+_[0-9a-f]{64}\.[0-9a-f-]{36}$/);
    await expect(consumeTicket(ticket)).resolves.toEqual({
      tenant: 'account',
      userId: 'usr_ticket_once',
    });
    await expect(consumeTicket(ticket)).resolves.toBeNull();
  });

  it('retains verified device context during one-use redemption', async () => {
    const expiresAt = Date.now() + 30_000;
    const { secret, getStub } = await createConnectionTicket(
      env.CONNECTION_TICKET_DO,
      TEST_SECRET,
      expiresAt
    );
    const deviceSessionId = crypto.randomUUID();
    const stub = getStub();
    await stub.mint({
      tenant: 'account',
      userId: 'user-1',
      deviceSessionId,
      expiresAt,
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
    const now = Math.floor(Date.now() / 1000);
    const expiresAt = (now + 30) * 1000;
    const { ticket, secret, getStub } = await createConnectionTicket(
      env.CONNECTION_TICKET_DO,
      TEST_SECRET,
      expiresAt
    );
    const session = {
      sub: 'usr_ticket_grant',
      sid: crypto.randomUUID(),
      issuedAt: now,
      expiresAt: now + 90,
    };
    await getStub().mint({
      tenant: 'account',
      userId: session.sub,
      expiresAt,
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
    const [prefix, , secret] = ticket.split('.');
    await expect(consumeTicket(`${prefix}.${secret}`)).resolves.toBeNull();
    const fresh = await mintTicket('usr_subscription', true);
    expect(
      (await resolveConnectionTicket(env.CONNECTION_TICKET_DO, fresh, TEST_SECRET))
        ?.subscriptionOnly
    ).toBe(true);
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
    const expiresAt = Date.now() + 5_000;
    const { ticket, secret, getStub } = await createConnectionTicket(
      env.CONNECTION_TICKET_DO,
      TEST_SECRET,
      expiresAt
    );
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
    const state = { grant, target, secret, expiresAt };
    const stub = getStub();
    await stub.mintInterrupt(state);
    await expect(consumeTicket(ticket)).resolves.toBeNull();
    const attempts = await Promise.all([
      stub.consumeInterrupt(secret),
      stub.consumeInterrupt(secret),
    ]);
    expect(attempts).toEqual(expect.arrayContaining([state, null]));
  });

  it('rejects a forged secret for a real object id without touching the Durable Object', async () => {
    const ticket = await mintTicket('usr_ticket_forged');
    const [prefix] = ticket.split('.');
    const forgedTicket = `${prefix}.${crypto.randomUUID()}`;
    const { namespace, calls, ticketEnvWithNamespace } = countingNamespace();

    await expect(resolveConnectionTicket(namespace, forgedTicket, TEST_SECRET)).resolves.toBeNull();
    expect(calls).toEqual({ idFromString: 0, get: 0 });

    const forgedUpgrade = await upgrade(`ticket=${forgedTicket}`, ticketEnvWithNamespace);
    expect(forgedUpgrade.status).toBe(401);
    expect(calls).toEqual({ idFromString: 0, get: 0 });

    const resolved = await resolveConnectionTicket(namespace, ticket, TEST_SECRET);
    expect(resolved).not.toBeNull();
    expect(resolved?.subscriptionOnly).toBe(false);
    expect(calls).toEqual({ idFromString: 1, get: 1 });
    await expect(resolved?.stub.consume(resolved.secret)).resolves.toEqual({
      tenant: 'account',
      userId: 'usr_ticket_forged',
    });
    await expect(consumeTicket(ticket)).resolves.toBeNull();
  });

  it('redeems two tickets minted on the same object independently', async () => {
    const expiresAt = Date.now() + 60_000;
    const { secret: firstSecret, getStub } = await createConnectionTicket(
      env.CONNECTION_TICKET_DO,
      TEST_SECRET,
      expiresAt
    );
    const stub = getStub();
    const secondSecret = crypto.randomUUID();
    await stub.mint({ tenant: 'account', userId: 'usr_shard_one', expiresAt, secret: firstSecret });
    await stub.mint({
      tenant: 'account',
      userId: 'usr_shard_two',
      expiresAt,
      secret: secondSecret,
    });

    expect(await stub.consume(crypto.randomUUID())).toBeNull();
    expect(await stub.consume(firstSecret)).toEqual({
      tenant: 'account',
      userId: 'usr_shard_one',
    });
    expect(await stub.consume(secondSecret)).toEqual({
      tenant: 'account',
      userId: 'usr_shard_two',
    });
    expect(await stub.consume(firstSecret)).toBeNull();
    expect(await stub.consume(secondSecret)).toBeNull();
  });

  it('rejects a forged MAC and an unsigned ticket without touching the Durable Object', async () => {
    const objectId = 'f'.repeat(64);
    const future = Date.now() + 60_000;
    const expiredPrefix = await signConnectionTicket(TEST_SECRET, objectId, Date.now() - 1);
    const forgedPrefix = await signConnectionTicket('other-signing-secret', objectId, future);
    const validPrefix = await signConnectionTicket(TEST_SECRET, objectId, future);
    const [, , validMac] = validPrefix.split('_');
    const tamperedExpiryPrefix = `${objectId}_${(future + 1_000).toString(16)}_${validMac}`;
    const subscriptionPrefix = await signConnectionTicket(TEST_SECRET, objectId, future, true);
    const { namespace, calls, ticketEnvWithNamespace } = countingNamespace();

    await expect(
      resolveConnectionTicket(namespace, `${forgedPrefix}.${crypto.randomUUID()}`, TEST_SECRET)
    ).resolves.toBeNull();
    await expect(
      resolveConnectionTicket(namespace, `${expiredPrefix}.${crypto.randomUUID()}`, TEST_SECRET)
    ).resolves.toBeNull();
    await expect(
      resolveConnectionTicket(
        namespace,
        `${tamperedExpiryPrefix}.${crypto.randomUUID()}`,
        TEST_SECRET
      )
    ).resolves.toBeNull();
    await expect(
      resolveConnectionTicket(
        namespace,
        `${subscriptionPrefix}.${crypto.randomUUID()}`,
        TEST_SECRET
      )
    ).resolves.toBeNull();
    await expect(
      resolveConnectionTicket(namespace, `${objectId}.${crypto.randomUUID()}`, TEST_SECRET)
    ).resolves.toBeNull();
    expect(calls).toEqual({ idFromString: 0, get: 0 });

    const response = await upgrade(
      `ticket=${forgedPrefix}.${crypto.randomUUID()}`,
      ticketEnvWithNamespace
    );
    expect(response.status).toBe(401);
    expect(calls).toEqual({ idFromString: 0, get: 0 });
  });

  it('rejects a legacy UUID ticket and an id from no namespace', async () => {
    await expect(consumeTicket(crypto.randomUUID())).resolves.toBeNull();
    await expect(consumeTicket(`${'0'.repeat(64)}.${crypto.randomUUID()}`)).resolves.toBeNull();
  });

  it('routes many tickets across the warm named shards and redeems each once', async () => {
    const tickets: string[] = [];
    for (let index = 0; index < 20; index++) {
      tickets.push(await mintTicket(`usr_shard_${index}`));
    }
    const objectIds = tickets.map(ticket => {
      const parsed = parseConnectionTicket(ticket);
      if (!parsed) throw new Error(`Unparseable ticket: ${ticket}`);
      return parsed.objectId;
    });
    const distinct = new Set(objectIds);
    const shardIds = new Set(
      Array.from({ length: CONNECTION_TICKET_SHARD_COUNT }, (_, index) =>
        env.CONNECTION_TICKET_DO.idFromName(connectionTicketShardName(index)).toString()
      )
    );
    expect(distinct.size).toBeLessThanOrEqual(CONNECTION_TICKET_SHARD_COUNT);
    expect(distinct.size).toBeGreaterThan(1);
    expect(objectIds.length).toBeGreaterThan(distinct.size);
    for (const objectId of objectIds) expect(shardIds.has(objectId)).toBe(true);

    const redeemed = await Promise.all(
      tickets.map((ticket, index) => consumeTicket(ticket).then(result => ({ index, result })))
    );
    for (const { index, result } of redeemed) {
      expect(result).toEqual({ tenant: 'account', userId: `usr_shard_${index}` });
    }
    await expect(Promise.all(tickets.map(ticket => consumeTicket(ticket)))).resolves.toEqual(
      tickets.map(() => null)
    );
  });

  it('keeps a drained warm shard marked and usable across alarm', async () => {
    const shardId = env.CONNECTION_TICKET_DO.idFromName(connectionTicketShardName(0));
    const stub = env.CONNECTION_TICKET_DO.get(shardId);
    const expiresAt = Date.now() + 60_000;
    const prefix = await signConnectionTicket(TEST_SECRET, shardId.toString(), expiresAt);
    const secret = crypto.randomUUID();
    const ticket = `${prefix}.${secret}`;
    const secretHash = new Uint8Array(
      await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret))
    );
    const secretHex = Array.from(secretHash, byte => byte.toString(16).padStart(2, '0')).join('');
    const ticketKey = `ticket:${secretHex}`;
    await stub.mint({ tenant: 'account', userId: 'usr_warm_shard', expiresAt, secret });
    await expect(consumeTicket(ticket)).resolves.toEqual({
      tenant: 'account',
      userId: 'usr_warm_shard',
    });
    await expect(consumeTicket(ticket)).resolves.toBeNull();

    const afterDrain = await runInDurableObject(stub, async (_instance, state) => [
      ...(await state.storage.list()).keys(),
    ]);
    expect(afterDrain).toContain('_shard');
    expect(afterDrain).not.toContain(ticketKey);
    await runInDurableObject(stub, async (instance, state) => {
      await instance.alarm();
      const keys = [...(await state.storage.list()).keys()];
      expect(keys).toContain('_shard');
      expect(keys).not.toContain(ticketKey);
    });

    const secondSecret = crypto.randomUUID();
    const secondTicket = `${prefix}.${secondSecret}`;
    await stub.mint({
      tenant: 'account',
      userId: 'usr_warm_shard_again',
      expiresAt,
      secret: secondSecret,
    });
    await expect(consumeTicket(secondTicket)).resolves.toEqual({
      tenant: 'account',
      userId: 'usr_warm_shard_again',
    });
  });

  it('redeems a v2 secret-bound shard ticket once and blocks forged secrets with zero DO touches', async () => {
    const shardId = env.CONNECTION_TICKET_DO.idFromName(connectionTicketShardName(0));
    const stub = env.CONNECTION_TICKET_DO.get(shardId);
    const expiresAt = Date.now() + 60_000;
    const secret = crypto.randomUUID();
    const v2Prefix = await signConnectionTicketV2(
      TEST_SECRET,
      shardId.toString(),
      expiresAt,
      secret
    );
    const v2Ticket = `${v2Prefix}.${secret}`;
    await stub.mint({ tenant: 'account', userId: 'usr_v2_ticket', expiresAt, secret });

    const { namespace, calls, ticketEnvWithNamespace } = countingNamespace();
    const forgedTicket = `${v2Prefix}.${crypto.randomUUID()}`;

    await expect(resolveConnectionTicket(namespace, forgedTicket, TEST_SECRET)).resolves.toBeNull();
    expect(calls).toEqual({ idFromString: 0, get: 0 });

    const forgedUpgrade = await upgrade(`ticket=${forgedTicket}`, ticketEnvWithNamespace);
    expect(forgedUpgrade.status).toBe(401);
    expect(calls).toEqual({ idFromString: 0, get: 0 });

    const resolved = await resolveConnectionTicket(namespace, v2Ticket, TEST_SECRET);
    expect(resolved).not.toBeNull();
    expect(resolved?.subscriptionOnly).toBe(false);
    expect(calls).toEqual({ idFromString: 1, get: 1 });
    await expect(resolved?.stub.consume(resolved.secret)).resolves.toEqual({
      tenant: 'account',
      userId: 'usr_v2_ticket',
    });
    await expect(resolved?.stub.consume(resolved.secret)).resolves.toBeNull();
  });
});
