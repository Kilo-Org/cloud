import { beforeEach, describe, expect, it } from 'vitest';
import {
  BOT_KEY_LENGTH,
  BOT_KEY_LOOKUP_TIMEOUT_MS,
  BOT_KEY_LOOKUPS_PER_SECOND_PER_ADDRESS,
  BOT_KEY_PREFIX,
  clearBotKeyLookupAdmission,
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
  harness,
  type Harness,
} from './helpers';

beforeEach(() => clearBotKeyLookupAdmission());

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

async function verify(h: Harness, key: string, route: Partial<Route> = {}): Promise<VerifyResult> {
  return await h.verifier.verify(
    bearer(key),
    { issuer: 'uts', scope: SCOPE, ...route },
    { ...h.ctx, clientAddress: '203.0.113.7' }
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
    for (let i = 0; i < BOT_KEY_LOOKUPS_PER_SECOND_PER_ADDRESS; i++) {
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

  it(
    'answers unavailable when the lookup never settles by the deadline',
    { timeout: BOT_KEY_LOOKUP_TIMEOUT_MS + 10_000 },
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
