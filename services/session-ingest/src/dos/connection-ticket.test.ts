import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  createConnectionTicket,
  isConnectionTicketFormat,
  parseConnectionTicket,
  resolveConnectionTicket,
  signConnectionTicket,
  signConnectionTicketV2,
} from './connection-ticket';

const OBJECT_ID = 'a'.repeat(64);
const SIGNING_SECRET = 'ticket-signing-secret-for-tests';
const FUTURE = Date.now() + 60_000;
const UUID = '11111111-1111-4111-8111-111111111111';
const OTHER_UUID = '22222222-2222-4222-8222-222222222222';

function makeNamespace() {
  const stub = { consume: vi.fn(), mint: vi.fn() };
  return {
    stub,
    namespace: {
      idFromName: vi.fn<(name: string) => string>(() => OBJECT_ID),
      idFromString: vi.fn((id: string) => {
        if (!/^[0-9a-f]{64}$/.test(id)) throw new TypeError('Invalid Durable Object ID');
        return id;
      }),
      get: vi.fn(() => stub),
    },
  };
}

type Namespace = ReturnType<typeof makeNamespace>['namespace'];

async function sign(
  objectId = OBJECT_ID,
  expiresAt = FUTURE,
  subscriptionOnly = false,
  secret = SIGNING_SECRET
) {
  return signConnectionTicket(secret, objectId, expiresAt, subscriptionOnly);
}

function resolve(namespace: Namespace, ticket: string, now = Date.now()) {
  return resolveConnectionTicket(namespace as never, ticket, SIGNING_SECRET, now);
}

describe('createConnectionTicket', () => {
  it('builds a signed opaque ticket from a named shard and a secret, and keeps the id for the stub', async () => {
    const { namespace, stub } = makeNamespace();

    const created = await createConnectionTicket(namespace as never, SIGNING_SECRET, FUTURE, false);

    expect(namespace.idFromName).toHaveBeenCalledTimes(1);
    expect(namespace.idFromName.mock.calls[0]?.[0]).toMatch(/^ticket-shard-[0-7]$/);
    expect(created.ticket).toMatch(
      new RegExp(`^${OBJECT_ID}_[0-9a-f]+_[0-9a-f]{64}\\.[0-9a-f-]{36}$`)
    );
    expect(created.ticket.endsWith(`.${created.secret}`)).toBe(true);
    expect(created.secret).not.toBe('');
    expect(parseConnectionTicket(created.ticket)).toMatchObject({
      objectId: OBJECT_ID,
      expiresAt: FUTURE,
      subscriptionOnly: false,
    });
    created.getStub();
    expect(namespace.get).toHaveBeenCalledWith(OBJECT_ID);
    expect(stub).toBeDefined();
  });

  it('binds the subscription capability into the signed prefix', async () => {
    const { namespace } = makeNamespace();

    const created = await createConnectionTicket(namespace as never, SIGNING_SECRET, FUTURE, true);

    expect(created.secret).toMatch(/^subscription\./);
    expect(parseConnectionTicket(created.ticket)?.subscriptionOnly).toBe(true);
  });

  it('refuses to sign with an empty secret', async () => {
    const { namespace } = makeNamespace();

    await expect(createConnectionTicket(namespace as never, '', FUTURE, false)).rejects.toThrow();
    expect(namespace.idFromName).not.toHaveBeenCalled();
  });

  it('spreads minting across the warm shard names', async () => {
    const { namespace } = makeNamespace();

    for (let index = 0; index < 64; index++) {
      await createConnectionTicket(namespace as never, SIGNING_SECRET, FUTURE, false);
    }

    const shardNames = namespace.idFromName.mock.calls.map(call => call[0]);
    expect(shardNames).toHaveLength(64);
    expect(shardNames.every(name => /^ticket-shard-[0-7]$/.test(name))).toBe(true);
    expect(new Set(shardNames).size).toBeGreaterThan(1);
  });

  it('emits a v2 secret-bound MAC that rejects forged secrets without touching the namespace', async () => {
    const { namespace } = makeNamespace();
    const plain = await createConnectionTicket(namespace as never, SIGNING_SECRET, FUTURE, false);
    const sub = await createConnectionTicket(namespace as never, SIGNING_SECRET, FUTURE, true);
    const [plainPrefix] = plain.ticket.split('.');
    const [subPrefix] = sub.ticket.split('.');
    const forgedPlainSecret = plain.secret === OTHER_UUID ? UUID : OTHER_UUID;
    const forgedSubSecret =
      sub.secret === `subscription.${OTHER_UUID}`
        ? `subscription.${UUID}`
        : `subscription.${OTHER_UUID}`;

    await expect(resolve(namespace, `${plainPrefix}.${forgedPlainSecret}`)).resolves.toBeNull();
    await expect(resolve(namespace, `${subPrefix}.${forgedSubSecret}`)).resolves.toBeNull();
    expect(namespace.idFromString).not.toHaveBeenCalled();
    expect(namespace.get).not.toHaveBeenCalled();

    const resolvedPlain = await resolve(namespace, plain.ticket);
    expect(resolvedPlain).not.toBeNull();
    expect(resolvedPlain?.secret).toBe(plain.secret);
    expect(resolvedPlain?.subscriptionOnly).toBe(false);
    expect(namespace.idFromString).toHaveBeenCalledTimes(1);
    expect(namespace.idFromString).toHaveBeenCalledWith(OBJECT_ID);
    expect(namespace.get).toHaveBeenCalledTimes(1);
    expect(namespace.get).toHaveBeenCalledWith(OBJECT_ID);

    const resolvedSub = await resolve(namespace, sub.ticket);
    expect(resolvedSub).not.toBeNull();
    expect(resolvedSub?.secret).toBe(sub.secret);
    expect(resolvedSub?.subscriptionOnly).toBe(true);
    expect(namespace.idFromString).toHaveBeenCalledTimes(2);
    expect(namespace.get).toHaveBeenCalledTimes(2);
  });
});

describe('isConnectionTicketFormat', () => {
  it('accepts the signed plain and subscription-only formats', async () => {
    expect(isConnectionTicketFormat(`${await sign()}.${UUID}`)).toBe(true);
    expect(
      isConnectionTicketFormat(`${await sign(OBJECT_ID, FUTURE, true)}.subscription.${UUID}`)
    ).toBe(true);
  });

  const malformedTickets: Array<[string, () => string | Promise<string>]> = [
    ['unsigned legacy', () => `${OBJECT_ID}.${UUID}`],
    ['empty secret', async () => `${await sign()}.`],
    ['non-uuid secret', async () => `${await sign()}.secret`],
    [
      'uppercase uuid',
      async () => `${await sign()}.${'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'.toUpperCase()}`,
    ],
    [
      'empty subscription secret',
      async () => `${await sign(OBJECT_ID, FUTURE, true)}.subscription.`,
    ],
    ['extra segment', async () => `${await sign()}.${UUID}.extra`],
    ['short object id', () => `${'a'.repeat(63)}_${FUTURE.toString(16)}_${'a'.repeat(64)}.${UUID}`],
    ['short mac', () => `${OBJECT_ID}_${FUTURE.toString(16)}_${'a'.repeat(63)}.${UUID}`],
    [
      'non-canonical expiry',
      () => `${OBJECT_ID}_0${FUTURE.toString(16)}_${'a'.repeat(64)}.${UUID}`,
    ],
    ['zero expiry', () => `${OBJECT_ID}_0_${'a'.repeat(64)}.${UUID}`],
    ['overflow expiry', () => `${OBJECT_ID}_${'f'.repeat(20)}_${'a'.repeat(64)}.${UUID}`],
    ['over maximum length', async () => `${await sign()}.${UUID}${'0'.repeat(256)}`],
  ];

  it.each(malformedTickets)('rejects malformed ticket %s', async (_name, build) => {
    const ticket = await build();
    expect(isConnectionTicketFormat(ticket)).toBe(false);
    expect(parseConnectionTicket(ticket)).toBeNull();
  });
});

describe('resolveConnectionTicket', () => {
  it('returns the secret and the stub for a signed unexpired ticket', async () => {
    const { namespace } = makeNamespace();
    const ticket = `${await sign()}.${UUID}`;

    const resolved = await resolve(namespace, ticket);

    expect(resolved).not.toBeNull();
    expect(resolved?.secret).toBe(UUID);
    expect(resolved?.subscriptionOnly).toBe(false);
    expect(resolved?.stub).toBeDefined();
    expect(namespace.idFromString).toHaveBeenCalledWith(OBJECT_ID);
    expect(namespace.get).toHaveBeenCalledWith(OBJECT_ID);
  });

  it('still resolves in-flight v1 subscription tickets signed by signConnectionTicket', async () => {
    const { namespace } = makeNamespace();
    const ticket = `${await sign(OBJECT_ID, FUTURE, true)}.subscription.${UUID}`;

    const resolved = await resolve(namespace, ticket);

    expect(resolved).not.toBeNull();
    expect(resolved?.secret).toBe(`subscription.${UUID}`);
    expect(resolved?.subscriptionOnly).toBe(true);
    expect(namespace.idFromString).toHaveBeenCalledWith(OBJECT_ID);
    expect(namespace.get).toHaveBeenCalledWith(OBJECT_ID);
  });

  it('rejects a forged MAC without touching the namespace', async () => {
    const { namespace } = makeNamespace();
    const ticket = `${await sign(OBJECT_ID, FUTURE, false, 'other-signing-secret')}.${UUID}`;

    await expect(resolve(namespace, ticket)).resolves.toBeNull();
    expect(namespace.idFromString).not.toHaveBeenCalled();
    expect(namespace.get).not.toHaveBeenCalled();
  });

  it('rejects a capability-stripped subscription ticket without touching the namespace', async () => {
    const { namespace } = makeNamespace();
    const prefix = await sign(OBJECT_ID, FUTURE, true);
    const ticket = `${prefix}.${UUID}`;

    await expect(resolve(namespace, ticket)).resolves.toBeNull();
    expect(namespace.idFromString).not.toHaveBeenCalled();
    expect(namespace.get).not.toHaveBeenCalled();
  });

  it('rejects a tampered expiry without touching the namespace', async () => {
    const { namespace } = makeNamespace();
    const [, , macHex] = (await sign(OBJECT_ID, FUTURE, false)).split('_');
    const ticket = `${OBJECT_ID}_${(FUTURE + 1_000).toString(16)}_${macHex}.${UUID}`;

    await expect(resolve(namespace, ticket)).resolves.toBeNull();
    expect(namespace.idFromString).not.toHaveBeenCalled();
    expect(namespace.get).not.toHaveBeenCalled();
  });

  it('rejects a cross-service ticket signed with the same secret without touching the namespace', async () => {
    const { namespace } = makeNamespace();
    const eventServiceMac = createHmac('sha256', SIGNING_SECRET)
      .update(`event-service:connection-ticket:v1\0${OBJECT_ID}\0${FUTURE.toString(16)}`)
      .digest('hex');
    const ticket = `${OBJECT_ID}_${FUTURE.toString(16)}_${eventServiceMac}.${UUID}`;

    await expect(resolve(namespace, ticket)).resolves.toBeNull();
    expect(namespace.idFromString).not.toHaveBeenCalled();
    expect(namespace.get).not.toHaveBeenCalled();
  });

  it('rejects an expired ticket without touching the namespace', async () => {
    const { namespace } = makeNamespace();
    const ticket = `${await sign(OBJECT_ID, FUTURE, false)}.${UUID}`;

    await expect(resolve(namespace, ticket, FUTURE + 1)).resolves.toBeNull();
    expect(namespace.idFromString).not.toHaveBeenCalled();
    expect(namespace.get).not.toHaveBeenCalled();
  });

  it('rejects an empty signing secret without touching the namespace', async () => {
    const { namespace } = makeNamespace();
    const ticket = `${await sign()}.${UUID}`;

    await expect(
      resolveConnectionTicket(namespace as never, ticket, '', Date.now())
    ).resolves.toBeNull();
    expect(namespace.idFromString).not.toHaveBeenCalled();
    expect(namespace.get).not.toHaveBeenCalled();
  });

  it('rejects a ticket without a dot (missing secret)', async () => {
    const { namespace } = makeNamespace();

    await expect(resolve(namespace, crypto.randomUUID())).resolves.toBeNull();
    expect(namespace.idFromString).not.toHaveBeenCalled();
  });

  it('rejects a ticket with extra segments', async () => {
    const { namespace } = makeNamespace();

    await expect(resolve(namespace, `${await sign()}.${UUID}.extra`)).resolves.toBeNull();
    expect(namespace.idFromString).not.toHaveBeenCalled();
  });

  it('rejects an object id the namespace does not accept after verifying the MAC', async () => {
    const { namespace } = makeNamespace();
    const objectId = 'b'.repeat(64);
    const ticket = `${await sign(objectId)}.${UUID}`;
    namespace.idFromString.mockImplementation(() => {
      throw new TypeError('Invalid Durable Object ID');
    });

    await expect(resolve(namespace, ticket)).resolves.toBeNull();
    expect(namespace.idFromString).toHaveBeenCalledWith(objectId);
    expect(namespace.get).not.toHaveBeenCalled();
  });

  it('resolves v2 tickets minted by createConnectionTicket', async () => {
    const { namespace } = makeNamespace();
    const created = await createConnectionTicket(namespace as never, SIGNING_SECRET, FUTURE, false);

    const resolved = await resolve(namespace, created.ticket);

    expect(resolved).not.toBeNull();
    expect(resolved?.secret).toBe(created.secret);
    expect(resolved?.subscriptionOnly).toBe(false);
    expect(namespace.idFromString).toHaveBeenCalledTimes(1);
    expect(namespace.idFromString).toHaveBeenCalledWith(OBJECT_ID);
    expect(namespace.get).toHaveBeenCalledTimes(1);
    expect(namespace.get).toHaveBeenCalledWith(OBJECT_ID);
  });
});

describe('signConnectionTicketV2', () => {
  it('accepts a v2-signed plain ticket and touches the namespace once', async () => {
    const { namespace } = makeNamespace();
    const prefix = await signConnectionTicketV2(SIGNING_SECRET, OBJECT_ID, FUTURE, UUID, false);

    const resolved = await resolve(namespace, `${prefix}.${UUID}`);

    expect(resolved).not.toBeNull();
    expect(resolved?.secret).toBe(UUID);
    expect(resolved?.subscriptionOnly).toBe(false);
    expect(namespace.idFromString).toHaveBeenCalledTimes(1);
    expect(namespace.idFromString).toHaveBeenCalledWith(OBJECT_ID);
    expect(namespace.get).toHaveBeenCalledTimes(1);
    expect(namespace.get).toHaveBeenCalledWith(OBJECT_ID);
  });

  it('accepts a v2-signed subscription ticket and touches the namespace once', async () => {
    const { namespace } = makeNamespace();
    const secret = `subscription.${UUID}`;
    const prefix = await signConnectionTicketV2(SIGNING_SECRET, OBJECT_ID, FUTURE, secret, true);

    const resolved = await resolve(namespace, `${prefix}.${secret}`);

    expect(resolved).not.toBeNull();
    expect(resolved?.secret).toBe(secret);
    expect(resolved?.subscriptionOnly).toBe(true);
    expect(namespace.idFromString).toHaveBeenCalledTimes(1);
    expect(namespace.idFromString).toHaveBeenCalledWith(OBJECT_ID);
    expect(namespace.get).toHaveBeenCalledTimes(1);
    expect(namespace.get).toHaveBeenCalledWith(OBJECT_ID);
  });

  it('rejects a v2 prefix paired with a forged secret without touching the namespace', async () => {
    const { namespace } = makeNamespace();
    const plainPrefix = await signConnectionTicketV2(
      SIGNING_SECRET,
      OBJECT_ID,
      FUTURE,
      UUID,
      false
    );
    const subPrefix = await signConnectionTicketV2(
      SIGNING_SECRET,
      OBJECT_ID,
      FUTURE,
      `subscription.${UUID}`,
      true
    );

    await expect(resolve(namespace, `${plainPrefix}.${OTHER_UUID}`)).resolves.toBeNull();
    await expect(resolve(namespace, `${subPrefix}.subscription.${OTHER_UUID}`)).resolves.toBeNull();
    expect(namespace.idFromString).not.toHaveBeenCalled();
    expect(namespace.get).not.toHaveBeenCalled();
  });

  it('rejects stripping subscription. from a v2 subscription ticket without touching the namespace', async () => {
    const { namespace } = makeNamespace();
    const prefix = await signConnectionTicketV2(
      SIGNING_SECRET,
      OBJECT_ID,
      FUTURE,
      `subscription.${UUID}`,
      true
    );

    await expect(resolve(namespace, `${prefix}.${UUID}`)).resolves.toBeNull();
    expect(namespace.idFromString).not.toHaveBeenCalled();
    expect(namespace.get).not.toHaveBeenCalled();
  });

  it('rejects v1/v2 domain confusion MACs without touching the namespace', async () => {
    const { namespace } = makeNamespace();
    const v2WithoutSecret = createHmac('sha256', SIGNING_SECRET)
      .update(`session-ingest:connection-ticket:v2\0${OBJECT_ID}\0${FUTURE.toString(16)}\0full`)
      .digest('hex');
    const v1WithSecret = createHmac('sha256', SIGNING_SECRET)
      .update(
        `session-ingest:connection-ticket:v1\0${OBJECT_ID}\0${FUTURE.toString(16)}\0full\0${UUID}`
      )
      .digest('hex');

    await expect(
      resolve(namespace, `${OBJECT_ID}_${FUTURE.toString(16)}_${v2WithoutSecret}.${UUID}`)
    ).resolves.toBeNull();
    await expect(
      resolve(namespace, `${OBJECT_ID}_${FUTURE.toString(16)}_${v1WithSecret}.${UUID}`)
    ).resolves.toBeNull();
    expect(namespace.idFromString).not.toHaveBeenCalled();
    expect(namespace.get).not.toHaveBeenCalled();
  });

  it('rejects invalid inputs and secret/mode mismatches when signing v2 prefixes', async () => {
    await expect(
      signConnectionTicketV2(SIGNING_SECRET, OBJECT_ID, FUTURE, '', false)
    ).rejects.toThrow(TypeError);
    await expect(
      signConnectionTicketV2(SIGNING_SECRET, OBJECT_ID, FUTURE, '', true)
    ).rejects.toThrow(TypeError);
    await expect(
      signConnectionTicketV2(SIGNING_SECRET, OBJECT_ID, FUTURE, `subscription.${UUID}`, false)
    ).rejects.toThrow(TypeError);
    await expect(
      signConnectionTicketV2(SIGNING_SECRET, OBJECT_ID, FUTURE, UUID, true)
    ).rejects.toThrow(TypeError);
    await expect(
      signConnectionTicketV2(SIGNING_SECRET, OBJECT_ID, FUTURE, 'not-a-uuid', false)
    ).rejects.toThrow(TypeError);
    await expect(
      signConnectionTicketV2(SIGNING_SECRET, OBJECT_ID, FUTURE, 'subscription.not-a-uuid', true)
    ).rejects.toThrow(TypeError);
    await expect(
      signConnectionTicketV2(SIGNING_SECRET, 'short', FUTURE, UUID, false)
    ).rejects.toThrow(TypeError);
    await expect(signConnectionTicketV2(SIGNING_SECRET, OBJECT_ID, 0, UUID, false)).rejects.toThrow(
      TypeError
    );
    await expect(signConnectionTicketV2('', OBJECT_ID, FUTURE, UUID, false)).rejects.toThrow(
      'Connection ticket signing secret is empty'
    );
  });
});
