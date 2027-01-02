import { BotKeyRecordSchema as CanonicalBotKeyRecordSchema } from '@kilocode/sts-contracts';
import { describe, expect, it, vi } from 'vitest';
import {
  BOT_KEY_LENGTH,
  BOT_KEY_PREFIX,
  BotKeyRecordSchema,
  MAX_PENDING_LOOKUPS,
  PAT_LOOKUPS_PER_SECOND_PER_ADDRESS,
  PAT_LOOKUP_TIMEOUT_MS,
  createBotKeyString,
  hashSecret,
  parseBotKey,
  type BotKeyLookupResult,
  type BotKeyRecord,
  type Route,
  type VerifyResult,
} from '../src/index';
import type { BotKeyConfig } from '../src/bot-key';
import {
  AUDIENCE,
  NO_PAT_SCOPE,
  SCOPE,
  SESSION_SCOPE,
  bearer,
  gate,
  harness,
  type Harness,
} from './helpers';

const ORG = '11111111-1111-4111-8111-111111111111';
const KEY_ID = '22222222-2222-4222-8222-222222222222';

function record(overrides: Partial<BotKeyRecord> = {}): BotKeyRecord {
  return {
    botKeyId: KEY_ID,
    org: ORG,
    audience: AUDIENCE,
    scope: SCOPE,
    validUntil: Math.floor(Date.now() / 1000) + 3_600,
    ...overrides,
  };
}

function fakeBotKeys(
  answer: (hash: string) => BotKeyLookupResult = () => ({ status: 'not_found' })
) {
  const fake = {
    hashes: [] as string[],
    answer: answer as (hash: string) => BotKeyLookupResult,
    lookup: (async (hash: string) => {
      fake.hashes.push(hash);
      return fake.answer(hash);
    }) as BotKeyConfig['lookup'],
  };
  return fake;
}

async function instance(botKeys: BotKeyConfig | null): Promise<Harness> {
  return await harness(botKeys === null ? {} : { botKeys });
}

async function verify(
  h: Harness,
  key: string,
  route: Partial<Route> = {},
  clientAddress = '203.0.113.7'
): Promise<VerifyResult> {
  return await h.verifier.verify(
    bearer(key),
    { issuer: 'uts', scope: SCOPE, ...route },
    { ...h.ctx, clientAddress }
  );
}

describe('org bot key format', () => {
  it('creates keys that pass the offline check', () => {
    for (let i = 0; i < 20; i++) {
      const key = createBotKeyString();
      expect(key).toHaveLength(BOT_KEY_LENGTH);
      expect(key.startsWith(BOT_KEY_PREFIX)).toBe(true);
      expect(parseBotKey(key)).toEqual({ ok: true, botKey: key });
    }
  });

  const valid = createBotKeyString();
  const flip = (value: string, index: number) =>
    value.slice(0, index) + (value[index] === 'A' ? 'B' : 'A') + value.slice(index + 1);

  it.each([
    ['a PAT prefix', valid.replace(BOT_KEY_PREFIX, 'kilo_pat_')],
    ['a changed body character', flip(valid, BOT_KEY_PREFIX.length + 3)],
    ['a changed checksum character', flip(valid, BOT_KEY_LENGTH - 1)],
    ['one character short', valid.slice(0, -1)],
    ['one character long', `${valid}A`],
    [
      'a character outside base64url',
      `${valid.slice(0, BOT_KEY_PREFIX.length)}+${valid.slice(BOT_KEY_PREFIX.length + 1)}`,
    ],
    ['the prefix alone', BOT_KEY_PREFIX],
  ])('refuses %s', (_name, value) => {
    expect(parseBotKey(value)).toEqual({ ok: false });
  });

  it('hashes the whole key with SHA-256 as lowercase hex', async () => {
    expect(await hashSecret('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
    );
  });
});

describe('org bot key verification', () => {
  it('shares the canonical lookup record schema with sts-contracts', () => {
    expect(BotKeyRecordSchema).toBe(CanonicalBotKeyRecordSchema);
  });

  it('refuses a lookup record whose audience or scope is malformed', async () => {
    for (const bad of [{ audience: 'Bad Audience' }, { scope: 'kilo-gateway' }] as const) {
      const h = await instance(
        fakeBotKeys(() => ({ status: 'found', record: record(bad as Partial<BotKeyRecord>) }))
      );
      expect(await verify(h, createBotKeyString())).toMatchObject({
        ok: false,
        status: 503,
        reason: 'bot_key_lookup_unavailable',
      });
    }
  });

  it('accepts a known key and names its organization', async () => {
    const botKeys = fakeBotKeys(() => ({ status: 'found', record: record() }));
    const h = await instance(botKeys);
    const key = createBotKeyString();
    expect(await verify(h, key)).toMatchObject({
      ok: true,
      credential: 'bot_key',
      issuerKind: 'uts',
      caller: { kind: 'bot_key', botKeyId: KEY_ID, org: ORG },
    });
    expect(botKeys.hashes).toEqual([await hashSecret(key)]);
  });

  it('refuses a malformed checksum with 401 and no lookup', async () => {
    const botKeys = fakeBotKeys(() => ({ status: 'found', record: record() }));
    const h = await instance(botKeys);
    const key = createBotKeyString();
    const other = key.at(-1) === 'A' ? 'B' : 'A';
    expect(await verify(h, `${key.slice(0, -1)}${other}`)).toMatchObject({
      ok: false,
      status: 401,
      error: 'invalid_token',
      reason: 'bot_key_malformed',
    });
    expect(botKeys.hashes).toEqual([]);
  });

  it('refuses an unknown key', async () => {
    const h = await instance(fakeBotKeys());
    expect(await verify(h, createBotKeyString())).toMatchObject({
      ok: false,
      status: 401,
      reason: 'bot_key_not_found',
    });
  });

  it('refuses a revoked key from the feed', async () => {
    const h = await instance(fakeBotKeys(() => ({ status: 'found', record: record() })));
    h.feed.list = { ...h.feed.list, revokedPatIds: new Set([KEY_ID]) };
    expect(await verify(h, createBotKeyString())).toMatchObject({
      ok: false,
      status: 401,
      reason: 'bot_key_revoked',
    });
  });

  it('finds a revocation on a refresh route while the held list is still warm', async () => {
    const h = await instance(fakeBotKeys(() => ({ status: 'found', record: record() })));
    const key = createBotKeyString();
    h.feed.headIssuedAt = Date.now() - 2_000;
    expect(await verify(h, key)).toMatchObject({ ok: true, credential: 'bot_key' });
    h.feed.headIssuedAt = Date.now();
    h.feed.list = { ...h.feed.list, revokedPatIds: new Set([KEY_ID]) };
    expect(await verify(h, key, { feed: 'refresh' })).toMatchObject({
      ok: false,
      status: 401,
      reason: 'bot_key_revoked',
    });
  });

  it.each(['legacy-bot-1', 'service:cloud-agent-next'])(
    'refuses a cached bot key bound to blocked account %s without waiting for revalidation',
    async botUserId => {
      const botKeys = fakeBotKeys(() => ({
        status: 'found',
        record: record({ botUserId }),
      }));
      const h = await instance(botKeys);
      const key = createBotKeyString();
      h.feed.headIssuedAt = Date.now() - 2_000;
      expect(await verify(h, key)).toMatchObject({ ok: true, credential: 'bot_key' });
      expect(botKeys.hashes).toHaveLength(1);

      h.feed.headIssuedAt = Date.now();
      h.feed.list = { ...h.feed.list, blockedAccounts: new Set([botUserId]) };
      expect(await verify(h, key, { feed: 'refresh' })).toMatchObject({
        ok: false,
        status: 401,
        error: 'invalid_token',
        reason: 'blocked_account',
      });
      expect(botKeys.hashes).toHaveLength(1);
    }
  );

  it('accepts an unbound bot key when unrelated accounts are blocked', async () => {
    for (const botUserId of [undefined, null]) {
      const h = await instance(
        fakeBotKeys(() => ({ status: 'found', record: record({ botUserId }) }))
      );
      h.feed.list = { ...h.feed.list, blockedAccounts: new Set(['some-other-account']) };
      expect(await verify(h, createBotKeyString())).toMatchObject({
        ok: true,
        credential: 'bot_key',
      });
    }
  });

  it('refuses an expired key', async () => {
    const h = await instance(
      fakeBotKeys(() => ({
        status: 'found',
        record: record({ validUntil: Math.floor(Date.now() / 1000) - 1 }),
      }))
    );
    expect(await verify(h, createBotKeyString())).toMatchObject({
      ok: false,
      status: 401,
      reason: 'bot_key_expired',
    });
  });

  it('refuses a key bound to another organization on an org-scoped route', async () => {
    const h = await instance(fakeBotKeys(() => ({ status: 'found', record: record() })));
    expect(
      await verify(h, createBotKeyString(), {
        org: '33333333-3333-4333-8333-333333333333',
      })
    ).toMatchObject({ ok: false, status: 403, error: 'org_mismatch' });
  });

  it.each([
    ['another audience', { audience: 'kilo-api' }, {}, 'insufficient_scope'],
    ['an unregistered scope', { scope: 'session-ingest:nope' }, {}, 'insufficient_scope'],
    [
      'a scope no long-lived credential may carry',
      { scope: NO_PAT_SCOPE },
      {},
      'insufficient_scope',
    ],
    ['a session-bound scope', { scope: SESSION_SCOPE }, { scope: SESSION_SCOPE }, 'invalid_token'],
  ] as const)('refuses %s', async (_name, overrides, route, error) => {
    const h = await instance(fakeBotKeys(() => ({ status: 'found', record: record(overrides) })));
    expect(await verify(h, createBotKeyString(), route)).toMatchObject({ ok: false, error });
  });

  it('refuses a bot key on a verifier that accepts none', async () => {
    const h = await instance(null);
    expect(await verify(h, createBotKeyString())).toMatchObject({
      ok: false,
      status: 401,
      reason: 'bot_key_not_accepted',
    });
  });

  it('refuses a bot key on an STS route as a UTS credential', async () => {
    const h = await instance(fakeBotKeys(() => ({ status: 'found', record: record() })));
    expect(
      await h.verifier.verify(
        bearer(createBotKeyString()),
        { issuer: 'sts', scope: SCOPE },
        { ...h.ctx, clientAddress: '203.0.113.7' }
      )
    ).toMatchObject({ ok: false, status: 401, reason: 'issuer_per_route' });
  });

  it('answers unavailable when the lookup fails', async () => {
    const h = await instance({
      lookup: async () => {
        throw new Error('UTS unreachable');
      },
    });
    expect(await verify(h, createBotKeyString())).toMatchObject({
      ok: false,
      status: 503,
      reason: 'bot_key_lookup_unavailable',
    });
  });

  it('passes the revocation feed head age rule of a long-lived credential', async () => {
    const h = await instance(fakeBotKeys(() => ({ status: 'found', record: record() })));
    h.feed.headAgeMs = 61_000;
    expect(await verify(h, createBotKeyString())).toMatchObject({
      ok: false,
      status: 503,
      error: 'temporarily_unavailable',
    });
  });

  it('bounds uncached lookups per client address before any lookup', async () => {
    const botKeys = fakeBotKeys(() => ({ status: 'not_found' }));
    const h = await instance(botKeys);
    for (let i = 0; i < PAT_LOOKUPS_PER_SECOND_PER_ADDRESS; i++) {
      expect((await verify(h, createBotKeyString())).ok).toBe(false);
    }
    const lookupsBefore = botKeys.hashes.length;
    const limited = await verify(h, createBotKeyString());
    expect(limited).toMatchObject({
      ok: false,
      status: 429,
      reason: 'bot_key_rate_limited',
    });
    expect(botKeys.hashes.length).toBe(lookupsBefore);
  });

  it('counts the IPv6 clients of one /64 against one per-address window', async () => {
    const h = await instance(fakeBotKeys());
    for (let i = 1; i <= PAT_LOOKUPS_PER_SECOND_PER_ADDRESS; i++) {
      expect(
        await verify(h, createBotKeyString(), {}, `2001:db8:1:2::${i.toString(16)}`)
      ).toMatchObject({ reason: 'bot_key_not_found' });
    }
    expect(await verify(h, createBotKeyString(), {}, '2001:0DB8:0001:0002:ffff::9')).toMatchObject({
      status: 429,
      reason: 'bot_key_rate_limited',
    });
    for (const other of ['2001:db8:1:3::1', '203.0.113.8']) {
      expect(await verify(h, createBotKeyString(), {}, other)).toMatchObject({
        reason: 'bot_key_not_found',
      });
    }
  });

  it('looks an unknown key up once, and waits out a failed lookup before the next', async () => {
    const botKeys = fakeBotKeys();
    const h = await instance(botKeys);
    const unknown = createBotKeyString();
    for (let i = 0; i < 3; i++) {
      expect(await verify(h, unknown)).toMatchObject({ status: 401, reason: 'bot_key_not_found' });
    }
    expect(botKeys.hashes).toHaveLength(1);

    let failed = 0;
    const down = await instance({
      lookup: async () => {
        failed++;
        throw new Error('UTS unreachable');
      },
    });
    const key = createBotKeyString();
    for (let i = 0; i < 2; i++) {
      expect(await verify(down, key)).toMatchObject({
        status: 503,
        reason: 'bot_key_lookup_unavailable',
      });
    }
    expect(failed).toBe(1);
  });

  it('caches a found key across requests and refuses immediately when revoked via the feed', async () => {
    const botKeys = fakeBotKeys(() => ({ status: 'found', record: record() }));
    const h = await instance(botKeys);
    const key = createBotKeyString();
    h.feed.headIssuedAt = Date.now() - 2_000;
    for (let i = 0; i < PAT_LOOKUPS_PER_SECOND_PER_ADDRESS + 5; i++) {
      expect(await verify(h, key)).toMatchObject({ ok: true, credential: 'bot_key' });
    }
    expect(botKeys.hashes).toHaveLength(1);

    // Revocation feed overrides and evicts the positive cache immediately.
    h.feed.headIssuedAt = Date.now();
    h.feed.list = { ...h.feed.list, revokedPatIds: new Set([KEY_ID]) };
    expect(await verify(h, key, { feed: 'refresh' })).toMatchObject({
      status: 401,
      reason: 'bot_key_revoked',
    });

    // Once evicted, a subsequent lookup re-queries UTS instead of serving the stale cached record.
    h.feed.headIssuedAt = Date.now() + 1_000;
    h.feed.list = { ...h.feed.list, revokedPatIds: new Set() };
    botKeys.answer = () => ({ status: 'not_found' });
    expect(await verify(h, key, { feed: 'refresh' })).toMatchObject({
      status: 401,
      reason: 'bot_key_not_found',
    });
    expect(botKeys.hashes).toHaveLength(2);
  });

  it(
    `keeps at most ${MAX_PENDING_LOOKUPS} lookups pending, whatever their addresses`,
    { timeout: 15_000 },
    async () => {
      const held = gate();
      let started = 0;
      const h = await instance({
        lookup: async () => {
          started++;
          await held.promise;
          return { status: 'not_found' };
        },
      });
      // Warm issuer JWKS and revocation feed so the burst exercises MAX_PENDING_LOOKUPS rather
      // than the cold-dependency WaiterGate (`warm()` only prefetches JWKS without bootstrap).
      h.verifier.warm({
        waitUntil: p => {
          h.background.push(p);
        },
      });
      await Promise.all(h.background.splice(0));
      await h.verifier.checkUtsPatRecord(
        { sub: 'warm-user', patId: 'warm-pat' },
        { waitUntil: p => h.background.push(p) }
      );
      await Promise.all(h.background.splice(0));
      const settled: VerifyResult[] = [];
      const requests = Array.from({ length: MAX_PENDING_LOOKUPS + 1 }, (_, i) =>
        verify(h, createBotKeyString(), {}, `10.0.${i >> 8}.${i & 255}`).then(result => {
          settled.push(result);
        })
      );
      // Every lookup is held, so only the request over the bound can answer.
      await vi.waitFor(() => expect(settled).toHaveLength(1), { timeout: 4_000 });
      expect(settled[0]).toMatchObject({ status: 503, reason: 'bot_key_lookup_unavailable' });
      expect(started).toBe(MAX_PENDING_LOOKUPS);
      held.release();
      await Promise.all(requests);
    }
  );

  it(
    'answers unavailable when the lookup never settles by the deadline',
    { timeout: PAT_LOOKUP_TIMEOUT_MS + 10_000 },
    async () => {
      const h = await instance({ lookup: () => new Promise<never>(() => undefined) });
      expect(await verify(h, createBotKeyString())).toMatchObject({
        ok: false,
        status: 503,
        reason: 'bot_key_lookup_unavailable',
      });
    }
  );
});
