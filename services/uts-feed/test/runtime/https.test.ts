import { createExecutionContext, env as poolEnv, waitOnExecutionContext } from 'cloudflare:test';
import { STS_ISSUERS } from '@kilocode/sts-contracts';
import {
  encodeBase64Url,
  feedKid,
  feedListHash,
  UTS_FEED_HEAD_AGE_HEADER,
  UTS_FEED_HEAD_MAX_SERVED_AGE_MS,
  UTS_FEED_HTTPS_WORKLOADS,
  UTS_FEED_LISTS_PATH,
  UTS_JWKS_INCOMPLETE_SIGNERS_HEADER,
  UtsBootstrapWireSchema,
  type FeedReadsBinding,
} from '@kilocode/uts-contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readConfig, type Env } from '../../src/env';
import { handleRequest } from '../../src/http';
import { FEED_HTTPS_OFF_RETRY_SECONDS, resetFeedVerifier } from '../../src/https-auth';
import { resetIsolate } from '../../src/jwks';
import { FeedReader } from '../../src/reader';
import { feedCacheKey, resetFeedFailures } from '../../src/revocation';
import { TEST_STS_ISSUER, newStsSigner, serveStsKeySet, stsToken } from './sts';

/** The HTTPS feed's STS issuer, the caller check and the conditional answers. */

const LIST =
  '{"revoked_before":{},"revoked_sids":["g-1"],"revoked_kids":[],"revoked_pat_ids":[],"blocked_accounts":[]}';
const VERSION = { id: 'test-version-0002', tag: '', timestamp: '' };
const PATHS = ['/revocation/head', '/revocation/list/', '/revocation/bootstrap'] as const;
let listHash: string;
let issuedAt: number;
let head: string;

/** Feed objects that answer one head and its list, counting each call and each head's options. */
function feedReads() {
  const calls: string[] = [];
  const headOptions: Array<{ list?: boolean } | undefined> = [];
  const binding: FeedReadsBinding = {
    head: async (feed, options) => {
      calls.push(`head ${feed}`);
      headOptions.push(options);
      return { status: 'ok', head, listHash, issuedAt };
    },
    list: async (feed, hash) => {
      calls.push(`list ${feed}`);
      return hash === listHash ? { status: 'ok', list: LIST } : { status: 'not_found' };
    },
    lists: async (feed, hashes) => {
      calls.push(`lists ${feed}`);
      return {
        status: 'ok',
        lists: hashes.map(hash =>
          hash === listHash
            ? { status: 'ok' as const, list: LIST }
            : { status: 'not_found' as const }
        ),
      };
    },
  };
  return { binding, calls, headOptions };
}

const KID = `uts-token-00-${'A'.repeat(43)}`;
const KEYS = [
  { kty: 'OKP', crv: 'Ed25519', x: 'A'.repeat(43), kid: KID, alg: 'EdDSA', use: 'sig' },
];
/** Feed object 0's keys: a key set that verifies the feed head, without which it is no set. */
const FEED_KEYS = [0, 1].map(slot => {
  const x = `B${String(slot).padStart(2, '0')}${'C'.repeat(40)}`;
  return { kty: 'OKP', crv: 'Ed25519', x, kid: feedKid(0, x), alg: 'EdDSA', use: 'sig' };
});

/** The mint Worker's signer-keys answer: signer 0 and feed object 0 keyed, read now. */
function signerAnswer() {
  return {
    status: 'answered',
    answer: {
      signers: Array.from({ length: 16 }, (_, signer) =>
        signer === 0
          ? { signer, status: 'ok', readAt: Date.now(), keys: KEYS }
          : { signer, status: 'unavailable' }
      ),
      feeds: [
        { feed: 0, status: 'ok', readAt: Date.now(), keys: FEED_KEYS },
        { feed: 1, status: 'unavailable' },
      ],
    },
  };
}

function envOf(vars: Partial<Env>, reads: FeedReadsBinding): Env {
  return {
    UTS_ENVIRONMENT: 'development',
    UTS_MINT: { signerKeys: async () => signerAnswer() },
    UTS_FEED_READS: reads,
    CF_VERSION_METADATA: VERSION,
    STS_URL: TEST_STS_ISSUER,
    HTTPS_FEED_UPSTREAM_LIMITER: { limit: async () => ({ success: true }) },
    ...vars,
  };
}

async function get(
  path: string,
  env: Env,
  headers: Record<string, string> = {}
): Promise<Response> {
  const ctx = createExecutionContext();
  const response = await handleRequest(
    new Request(`http://localhost:8801${path}`, { headers }),
    env,
    ctx
  );
  await waitOnExecutionContext(ctx);
  return response;
}

class LimiterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LimiterError';
  }
}

const bearer = async (options: Parameters<typeof stsToken>[0] = {}) => ({
  Authorization: `Bearer ${await stsToken(options)}`,
});
const pathOf = (path: (typeof PATHS)[number]) =>
  path === '/revocation/list/' ? `${path}${listHash}` : path;

/** Reads a Wrangler rate-limit binding from the test pool, failing if the config omits it. */
function poolRateLimiter(name: 'HTTPS_FEED_LIMITER' | 'HTTPS_FEED_UPSTREAM_LIMITER'): RateLimit {
  const binding = (poolEnv as Partial<Record<typeof name, RateLimit>>)[name];
  if (binding === undefined) throw new Error(`missing ${name} rate-limit binding`);
  return binding;
}

/**
 * Models one allowance per key. The first call for each key still reaches `binding`, confirming
 * the Wrangler binding accepts the keys the Worker produces; later calls use the local count so a
 * request crossing the binding's wall-clock-aligned window boundary stays deterministic.
 */
function onePerKey(binding?: RateLimit) {
  const charged = new Map<string, number>();
  return vi.fn(async ({ key }: { key: string }) => {
    const count = (charged.get(key) ?? 0) + 1;
    charged.set(key, count);
    if (count === 1 && binding !== undefined) return await binding.limit({ key });
    return { success: count <= 1 };
  });
}

/**
 * Confirms a configured test binding admits one call for a fresh key and refuses the next within
 * the same aligned period. A pair that straddles a period boundary retries with a fresh key, so
 * the check does not depend on when the suite starts.
 */
async function expectBindingLimits(binding: RateLimit, prefix: string): Promise<void> {
  const periodMs = 10_000;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const key = `${prefix}:probe:${attempt}`;
    const before = Math.floor(Date.now() / periodMs);
    const first = await binding.limit({ key });
    const second = await binding.limit({ key });
    if (Math.floor(Date.now() / periodMs) !== before) continue;
    expect(first.success).toBe(true);
    expect(second.success).toBe(false);
    return;
  }
  throw new Error(`rate-limit period rolled over during ${prefix} probe`);
}

function makeHead(issuedAt: number, listHash: string): string {
  const encoder = new TextEncoder();
  return [
    encodeBase64Url(encoder.encode('{"alg":"EdDSA"}')),
    encodeBase64Url(encoder.encode(JSON.stringify({ iat: issuedAt, list_hash: listHash }))),
    'signature',
  ].join('.');
}

beforeEach(async () => {
  listHash = await feedListHash(new Uint8Array(new TextEncoder().encode(LIST)));
  issuedAt = Math.floor(Date.now() / 1000) - 3;
  head = makeHead(issuedAt, listHash);
  vi.spyOn(crypto, 'getRandomValues').mockImplementation(array => {
    if (array instanceof Uint8Array) array.fill(2);
    return array;
  });
  resetFeedFailures();
  resetFeedVerifier();
  resetIsolate();
  for (const environment of ['development', 'production'] as const) {
    const config = readConfig(envOf({ UTS_ENVIRONMENT: environment }, feedReads().binding));
    await caches.default.delete(feedCacheKey(config, 'head'));
    await caches.default.delete(feedCacheKey(config, `list/${listHash}`));
  }
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('the HTTPS feed without an STS issuer', () => {
  it.each(['production'])(
    'answers 503 with Retry-After in %s, before any token check or read',
    async environment => {
      const { fetched } = await serveStsKeySet();
      const reads = feedReads();
      const env = envOf({ UTS_ENVIRONMENT: environment, STS_URL: undefined }, reads.binding);
      for (const path of PATHS) {
        const response = await get(pathOf(path), env, await bearer());
        expect(response.status).toBe(503);
        expect(response.headers.get('Retry-After')).toBe(String(FEED_HTTPS_OFF_RETRY_SECONDS));
        expect(await response.json()).toEqual({ error: 'temporarily_unavailable' });
      }
      expect(reads.calls).toEqual([]);
      expect(fetched).toEqual([]);
    }
  );

  it('answers 503, never 500, without an STS issuer of its environment', async () => {
    const { fetched } = await serveStsKeySet();
    const reads = feedReads();
    const cases: Array<[string, string | undefined]> = [
      ['development', undefined],
      ['development', 'https://sts.example.com'],
      ['development', `${TEST_STS_ISSUER}/`],
      ['development', `${TEST_STS_ISSUER}/path`],
      ['development', 'not a url'],
      ['production', STS_ISSUERS.development],
      ['production', 'https://sts.example.test'],
      ['production', 'http://sts.example.com'],
    ];
    for (const [environment, stsUrl] of cases) {
      const response = await get(
        '/revocation/head',
        envOf({ UTS_ENVIRONMENT: environment, STS_URL: stsUrl }, reads.binding),
        await bearer()
      );
      expect(response.status, `${environment} ${String(stsUrl)}`).toBe(503);
      expect(response.headers.get('Retry-After')).toBe(String(FEED_HTTPS_OFF_RETRY_SECONDS));
    }
    expect(reads.calls).toEqual([]);
    expect(fetched).toEqual([]);
  });

  it('keeps the key set public', async () => {
    const env = envOf({ UTS_ENVIRONMENT: 'production' }, feedReads().binding);
    const response = await get('/.well-known/jwks.json', env);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ keys: [...KEYS, ...FEED_KEYS] });
  });
});

describe('the caller check', () => {
  it('answers 401 with a Bearer challenge without a token, and reads nothing', async () => {
    await serveStsKeySet();
    const reads = feedReads();
    for (const path of PATHS) {
      const response = await get(pathOf(path), envOf({}, reads.binding));
      expect(response.status).toBe(401);
      const challenge = response.headers.get('WWW-Authenticate');
      expect(challenge).toMatch(/^Bearer/);
      expect(challenge).not.toContain('resource_metadata');
    }
    expect(reads.calls).toEqual([]);
  });

  it.each([
    ['a token of another audience', { audience: 'uts' }, 403],
    ['a token of another scope', { scope: 'uts-feed:revocation.write' }, 403],
    ['a token of another environment', { environment: 'production' }, 401],
    ['a token of another issuer', { issuer: 'http://127.0.0.1:9408' }, 401],
    ['an expired token', { expired: true }, 401],
    ['a token under a key the STS key set does not hold', { foreignKey: true }, 401],
  ] as const)('refuses %s and reads nothing', async (_name, options, status) => {
    await serveStsKeySet();
    const reads = feedReads();
    const response = await get('/revocation/head', envOf({}, reads.binding), await bearer(options));
    expect(response.status).toBe(status);
    expect(reads.calls).toEqual([]);
  });

  it('refuses a token naming a foreign issuer', async () => {
    await serveStsKeySet();
    const reads = feedReads();
    const env = envOf({}, reads.binding);
    const response = await get(
      '/revocation/head',
      env,
      await bearer({ issuer: 'http://127.0.0.1:9410' })
    );
    expect(response.status).toBe(401);
    expect(reads.calls).toEqual([]);
  });

  it('refuses a valid token of a workload this environment does not admit with 403', async () => {
    await serveStsKeySet();
    const reads = feedReads();
    const response = await get(
      '/revocation/head',
      envOf({}, reads.binding),
      await bearer({ workload: 'o11y' })
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'access_denied' });
    expect(reads.calls).toEqual([]);
  });

  it('admits only web and ai-gateway in each environment', () => {
    expect(UTS_FEED_HTTPS_WORKLOADS).toEqual({
      production: ['web', 'ai-gateway'],
      development: ['web', 'ai-gateway'],
    });
    expect(readConfig(envOf({}, feedReads().binding)).https).toEqual({
      status: 'on',
      stsIssuer: TEST_STS_ISSUER,
      workloads: ['web', 'ai-gateway'],
    });
    expect(
      readConfig(
        envOf(
          { UTS_ENVIRONMENT: 'production', STS_URL: STS_ISSUERS.production },
          feedReads().binding
        )
      ).https
    ).toEqual({
      status: 'on',
      stsIssuer: STS_ISSUERS.production,
      workloads: ['web', 'ai-gateway'],
    });
  });

  it('accepts the STS issuer of its own environment, and a loopback stand-in outside production', () => {
    const reads = feedReads().binding;
    expect(
      readConfig(envOf({ UTS_ENVIRONMENT: 'development', STS_URL: STS_ISSUERS.development }, reads))
        .https
    ).toEqual({
      status: 'on',
      stsIssuer: STS_ISSUERS.development,
      workloads: ['web', 'ai-gateway'],
    });
    expect(
      readConfig(envOf({ UTS_ENVIRONMENT: 'development', STS_URL: TEST_STS_ISSUER }, reads)).https
    ).toEqual({
      status: 'on',
      stsIssuer: TEST_STS_ISSUER,
      workloads: ['web', 'ai-gateway'],
    });
    expect(
      readConfig(envOf({ UTS_ENVIRONMENT: 'production', STS_URL: TEST_STS_ISSUER }, reads)).https
    ).toEqual({ status: 'unconfigured' });
  });

  it('answers 503 with Retry-After when the STS key set cannot be fetched', async () => {
    await serveStsKeySet({ available: false });
    const reads = feedReads();
    const response = await get('/revocation/head', envOf({}, reads.binding), await bearer());
    expect(response.status).toBe(503);
    expect(Number(response.headers.get('Retry-After'))).toBeGreaterThan(0);
    expect(reads.calls).toEqual([]);
  });

  it.each(['web', 'ai-gateway'])(
    'serves %s the head, the list and the bootstrap, fetching the STS key set once',
    async workload => {
      const { fetched } = await serveStsKeySet();
      const env = envOf({}, feedReads().binding);
      const headers = await bearer({ workload });
      const headResponse = await get('/revocation/head', env, headers);
      expect(headResponse.status).toBe(200);
      expect(await headResponse.text()).toBe(head);
      const listResponse = await get(`/revocation/list/${listHash}`, env, headers);
      expect(listResponse.status).toBe(200);
      expect(await listResponse.text()).toBe(LIST);
      const bootstrap = await get('/revocation/bootstrap', env, headers);
      expect(bootstrap.status).toBe(200);
      expect(bootstrap.headers.get('Cache-Control')).toBe('no-store');
      expect(Number(bootstrap.headers.get(UTS_FEED_HEAD_AGE_HEADER))).toBeGreaterThanOrEqual(3);
      const body: unknown = await bootstrap.json();
      // The body keeps the strict shape every reader release parses; the incomplete signers
      // travel only in the response header.
      expect(UtsBootstrapWireSchema.safeParse(body).success).toBe(true);
      expect(body).not.toHaveProperty('incomplete_signers');
      expect(UtsBootstrapWireSchema.parse(body)).toMatchObject({
        head,
        jwks: { keys: [...KEYS, ...FEED_KEYS] },
      });
      // Signers 1–15 answered no keys, so that header names them all.
      expect(bootstrap.headers.get(UTS_JWKS_INCOMPLETE_SIGNERS_HEADER)).toBe(
        Array.from({ length: 15 }, (_, signer) => signer + 1).join(',')
      );
      expect(fetched).toEqual([`${TEST_STS_ISSUER}/.well-known/jwks.json`]);
    }
  );

  it('answers a warm bootstrap head-only after a list read primes the isolate, with no combined list request', async () => {
    await serveStsKeySet();
    const reads = feedReads();
    const env = envOf({}, reads.binding);
    const headers = await bearer();
    // A list read primes the isolate list cache; the head cache is still cold.
    const listResponse = await get(`/revocation/list/${listHash}`, env, headers);
    expect(listResponse.status).toBe(200);
    expect(await listResponse.text()).toBe(LIST);
    const bootstrap = await get('/revocation/bootstrap', env, headers);
    expect(bootstrap.status).toBe(200);
    const body: unknown = await bootstrap.json();
    expect(UtsBootstrapWireSchema.parse(body)).toMatchObject({
      head,
      jwks: { keys: [...KEYS, ...FEED_KEYS] },
    });
    // Warm: the bootstrap head asked for no list, and the held list answered with no list call.
    expect(reads.headOptions).toEqual([undefined]);
    expect(reads.calls).toEqual(['list 0', 'head 0']);
  });
});

describe('verifier cache isolation', () => {
  it('keeps unknown-kid HTTPS traffic from blocking FeedReader RPC auth after an STS key rotation', async () => {
    const sts = await serveStsKeySet();
    const reads = feedReads();
    const env = envOf({}, reads.binding);
    const webHeaders = await bearer({ workload: 'web' });
    expect((await get('/revocation/head', env, webHeaders)).status).toBe(200);

    const readerCall = async (token: string) => {
      const ctx = Object.assign(createExecutionContext(), { props: { caller: 'session-sync' } });
      const reader = new FeedReader(ctx, env);
      const result = await reader.head(undefined, token);
      await waitOnExecutionContext(ctx);
      return result;
    };
    const initialReaderToken = await stsToken({ workload: 'session-sync' });
    expect(await readerCall(initialReaderToken)).toEqual({ status: 'ok', head });

    // Unauthenticated HTTPS traffic with an unknown kid refreshes the STS set while STS is
    // healthy, spending that surface's 5-minute unknown-kid cooldown.
    const bogus = await newStsSigner();
    const attack = await get('/revocation/head', env, {
      Authorization: `Bearer ${await stsToken({ workload: 'web', signer: bogus })}`,
    });
    expect(attack.status).toBe(401);
    const fetchedAfterAttack = sts.fetched.length;
    expect(fetchedAfterAttack).toBeGreaterThanOrEqual(3);

    // STS rotates keys while the HTTPS verifier is still in its unknown-kid cooldown: HTTPS
    // traffic with the rotated key is refused without another STS fetch, while internal
    // FeedReader RPC auth has its own cache and fetches the rotated set.
    const rotated = await newStsSigner();
    sts.setKeys([rotated.jwk]);
    const blocked = await get('/revocation/head', env, {
      Authorization: `Bearer ${await stsToken({ workload: 'web', signer: rotated })}`,
    });
    expect(blocked.status).toBe(401);
    expect(sts.fetched).toHaveLength(fetchedAfterAttack);

    const rotatedReaderToken = await stsToken({ workload: 'session-sync', signer: rotated });
    expect(await readerCall(rotatedReaderToken)).toEqual({ status: 'ok', head });
    expect(sts.fetched).toHaveLength(fetchedAfterAttack + 1);
  });
});

describe('the production feed as deployed', () => {
  it('serves the signed bootstrap to web and the gateway, and refuses other workloads before reading the feed', async () => {
    const issuer = STS_ISSUERS.production;
    const { fetched } = await serveStsKeySet({ issuer });
    const reads = feedReads();
    const env = envOf(
      {
        UTS_ENVIRONMENT: 'production',
        STS_URL: issuer,
        HTTPS_FEED_LIMITER: { limit: async () => ({ success: true }) },
      },
      reads.binding
    );
    const headersFor = (workload: string) =>
      bearer({ workload, issuer, environment: 'production' });

    const denied = await get('/revocation/bootstrap', env, await headersFor('o11y'));
    expect(denied.status).toBe(403);
    expect(reads.calls).toEqual([]);

    for (const workload of ['web', 'ai-gateway']) {
      const admitted = await get('/revocation/bootstrap', env, await headersFor(workload));
      expect(admitted.status).toBe(200);
      expect(await admitted.json()).toMatchObject({
        head,
        jwks: { keys: [...KEYS, ...FEED_KEYS] },
      });
    }
    expect(fetched).toEqual([`${issuer}/.well-known/jwks.json`]);
  });

  it('coalesces a cold HTTPS bootstrap burst while Session Sync RPC reads independently', async () => {
    const issuer = STS_ISSUERS.production;
    await serveStsKeySet({ issuer });
    const reads = feedReads();
    const headGate = Promise.withResolvers<void>();
    const listGate = Promise.withResolvers<void>();
    const limit = vi.fn(async (_input: { key: string }) => ({ success: true }));
    const env = envOf(
      { UTS_ENVIRONMENT: 'production', STS_URL: issuer, HTTPS_FEED_LIMITER: { limit } },
      {
        head: async feed => {
          const answer = reads.binding.head(feed);
          await headGate.promise;
          return await answer;
        },
        list: async (feed, hash) => {
          const answer = reads.binding.list(feed, hash);
          await listGate.promise;
          return await answer;
        },
        lists: async (feed, hashes) => {
          const answer = reads.binding.lists(feed, hashes);
          await listGate.promise;
          return await answer;
        },
      }
    );
    const headers = await bearer({ issuer, environment: 'production', workload: 'ai-gateway' });
    const burst = Promise.all(
      Array.from({ length: 64 }, () => get('/revocation/bootstrap', env, headers))
    );
    const ctx = Object.assign(createExecutionContext(), { props: { caller: 'session-sync' } });
    const reader = new FeedReader(ctx, { ...env, UTS_FEED_READS: reads.binding });
    const readerToken = await stsToken({
      workload: 'session-sync',
      issuer,
      environment: 'production',
    });
    try {
      await vi.waitFor(() => {
        // 64 pre-auth ingress checks + 64 post-auth per-workload checks.
        expect(limit).toHaveBeenCalledTimes(128);
        expect(limit.mock.calls.filter(([arg]) => arg.key === 'ai-gateway')).toHaveLength(64);
        expect(reads.calls).toContain('head 0');
      });
      expect(await reader.head(undefined, readerToken)).toEqual({ status: 'ok', head });
      await waitOnExecutionContext(ctx);
      headGate.resolve();
      await vi.waitFor(() => expect(reads.calls).toContain('list 0'));
    } finally {
      headGate.resolve();
      listGate.resolve();
      await burst;
    }
    const responses = await burst;
    expect(responses.map(response => response.status)).toEqual(Array(64).fill(200));
    for (const response of responses) {
      expect(await response.json()).toMatchObject({
        head,
        jwks: { keys: [...KEYS, ...FEED_KEYS] },
      });
    }
    expect(reads.calls).toEqual(['head 0', 'head 0', 'list 0']);
  });

  it.each([
    ['list', 404],
    ['bootstrap', 503],
  ] as const)(
    'refills a %s immediately after a missing list appears',
    async (route, missingStatus) => {
      vi.spyOn(Date, 'now').mockReturnValue(Date.now());
      await serveStsKeySet();
      const reads = feedReads();
      let available = false;
      const env = envOf(
        {},
        {
          head: reads.binding.head,
          list: (feed, hash) => reads.binding.list(feed, available ? hash : 'A'.repeat(43)),
          lists: (feed, hashes) =>
            reads.binding.lists(feed, available ? hashes : hashes.map(() => 'A'.repeat(43))),
        }
      );
      const headers = await bearer();
      const path = route === 'list' ? `/revocation/list/${listHash}` : '/revocation/bootstrap';
      expect((await get(path, env, headers)).status).toBe(missingStatus);
      expect(reads.calls.filter(call => call.startsWith('list'))).toEqual(['list 0', 'list 1']);

      available = true;
      const recovered = await get(path, env, headers);
      expect(recovered.status).toBe(200);
      expect(reads.calls.filter(call => call.startsWith('list'))).toEqual([
        'list 0',
        'list 1',
        'list 0',
      ]);
    }
  );

  it('refills a retained HTTPS head when it crosses the freshness limit', async () => {
    await serveStsKeySet();
    const lastFreshMs = issuedAt * 1000 + UTS_FEED_HEAD_MAX_SERVED_AGE_MS;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(lastFreshMs);
    const reads = feedReads();
    const env = envOf({}, reads.binding);
    const headers = await bearer();
    const cold = await get('/revocation/head', env, headers);
    expect(cold.status).toBe(200);
    expect(await cold.text()).toBe(head);
    expect(reads.calls).toEqual(['head 0']);

    clock.mockReturnValue(lastFreshMs + 1);
    issuedAt = Math.floor(Date.now() / 1000);
    head = makeHead(issuedAt, listHash);
    const fresh = await get('/revocation/head', env, headers);
    expect(fresh.status).toBe(200);
    expect(await fresh.text()).toBe(head);
    expect(reads.calls).toEqual(['head 0', 'head 0']);
  });

  it('enforces both configured rate-limit bindings on a second call for the same key', async () => {
    await expectBindingLimits(poolRateLimiter('HTTPS_FEED_LIMITER'), 'feed');
    await expectBindingLimits(poolRateLimiter('HTTPS_FEED_UPSTREAM_LIMITER'), 'upstream');
  });

  it('shares one HTTPS allowance across routes without limiting the Session Sync RPC reader', async () => {
    const issuer = STS_ISSUERS.production;
    await serveStsKeySet({ issuer });
    const reads = feedReads();
    const limit = onePerKey(poolRateLimiter('HTTPS_FEED_LIMITER'));
    const env = envOf(
      { UTS_ENVIRONMENT: 'production', STS_URL: issuer, HTTPS_FEED_LIMITER: { limit } },
      reads.binding
    );
    const options = { issuer, environment: 'production' } as const;
    const denied = await get('/revocation/head', env, {
      ...(await bearer({ ...options, workload: 'o11y' })),
      'cf-connecting-ip': '198.51.100.1',
    });
    expect(denied.status).toBe(403);
    // Denied caller hit only the pre-auth ingress limiter, never the post-auth workload limiter.
    expect(limit.mock.calls).toEqual([[{ key: 'preauth:198.51.100.1' }]]);

    const headers = await bearer({ ...options, workload: 'ai-gateway' });
    const missingList = '/revocation/list/' + 'A'.repeat(43);
    expect(
      (await get(missingList, env, { ...headers, 'cf-connecting-ip': '198.51.100.2' })).status
    ).toBe(404);
    expect(reads.calls).toEqual(['list 0', 'list 1']);
    for (const [index, path] of [
      '/revocation/head',
      '/revocation/bootstrap',
      missingList,
    ].entries()) {
      const shed = await get(path, env, {
        ...headers,
        'cf-connecting-ip': `198.51.100.${index + 3}`,
      });
      expect(shed.status).toBe(429);
      expect(shed.headers.get('Retry-After')).toBe('10');
      expect(shed.headers.get('Cache-Control')).toBe('no-store');
    }
    const workloadCalls = limit.mock.calls.filter(([arg]) => !arg.key.startsWith('preauth:'));
    expect(workloadCalls).toEqual(Array.from({ length: 4 }, () => [{ key: 'ai-gateway' }]));
    expect(reads.calls).toEqual(['list 0', 'list 1']);

    const ctx = Object.assign(createExecutionContext(), { props: { caller: 'session-sync' } });
    const reader = new FeedReader(ctx, env);
    const readerToken = await stsToken({ ...options, workload: 'session-sync' });
    expect(await reader.head(undefined, readerToken)).toEqual({ status: 'ok', head });
    await waitOnExecutionContext(ctx);
    expect(reads.calls).toEqual(['list 0', 'list 1', 'head 0']);
    expect(limit.mock.calls.filter(([arg]) => !arg.key.startsWith('preauth:'))).toHaveLength(4);
  });

  it('limits production cache fills per workload and route, leaving cache hits and Session Sync RPC available', async () => {
    const issuer = STS_ISSUERS.production;
    await serveStsKeySet({ issuer });
    const reads = feedReads();
    const limit = onePerKey(poolRateLimiter('HTTPS_FEED_UPSTREAM_LIMITER'));
    const env = envOf(
      {
        UTS_ENVIRONMENT: 'production',
        STS_URL: issuer,
        HTTPS_FEED_LIMITER: { limit: async () => ({ success: true }) },
        HTTPS_FEED_UPSTREAM_LIMITER: { limit },
      },
      reads.binding
    );
    const headers = await bearer({ issuer, environment: 'production', workload: 'ai-gateway' });
    expect((await get('/revocation/head', env, headers)).status).toBe(200);
    expect((await get('/revocation/head', env, headers)).status).toBe(200);
    expect(limit.mock.calls).toEqual([[{ key: 'ai-gateway:head' }]]);

    // The list route has its own bucket: one miss fills, the next is refused.
    expect((await get(`/revocation/list/${'A'.repeat(43)}`, env, headers)).status).toBe(404);
    const refused = await get(`/revocation/list/${'B'.repeat(43)}`, env, headers);
    expect(refused.status).toBe(503);
    expect(refused.headers.get('Retry-After')).toBe('10');
    expect(limit.mock.calls).toEqual([
      [{ key: 'ai-gateway:head' }],
      [{ key: 'ai-gateway:list' }],
      [{ key: 'ai-gateway:list' }],
    ]);
    expect(reads.calls).toEqual(['head 0', 'list 0', 'list 1']);

    const ctx = Object.assign(createExecutionContext(), { props: { caller: 'session-sync' } });
    const readerToken = await stsToken({
      issuer,
      environment: 'production',
      workload: 'session-sync',
    });
    expect(await new FeedReader(ctx, env).list(listHash, readerToken)).toEqual({
      status: 'ok',
      list: new TextEncoder().encode(LIST),
    });
    await waitOnExecutionContext(ctx);
    expect(reads.calls).toEqual(['head 0', 'list 0', 'list 1', 'list 0']);
    expect(limit).toHaveBeenCalledTimes(3);
  });

  it("never lets one workload's list misses spend another workload's head fills", async () => {
    const issuer = STS_ISSUERS.production;
    await serveStsKeySet({ issuer });
    const reads = feedReads();
    // Model one fill per key; production's 40-fill allowance is lowered to one here so a second
    // miss in a bucket is refused.
    const limit = onePerKey();
    const env = envOf(
      {
        UTS_ENVIRONMENT: 'production',
        STS_URL: issuer,
        HTTPS_FEED_LIMITER: { limit: async () => ({ success: true }) },
        HTTPS_FEED_UPSTREAM_LIMITER: { limit },
      },
      reads.binding
    );
    const options = { issuer, environment: 'production' } as const;
    const web = await bearer({ ...options, workload: 'web' });
    for (const filler of ['C', 'D', 'E']) {
      await get(`/revocation/list/${filler.repeat(43)}`, env, web);
    }
    const gateway = await bearer({ ...options, workload: 'ai-gateway' });
    expect((await get('/revocation/head', env, gateway)).status).toBe(200);
    expect(limit.mock.calls).toEqual([
      [{ key: 'web:list' }],
      [{ key: 'web:list' }],
      [{ key: 'web:list' }],
      [{ key: 'ai-gateway:head' }],
    ]);
  });

  it('fails closed on missing or failed production cache-fill admission', async () => {
    const issuer = STS_ISSUERS.production;
    await serveStsKeySet({ issuer });
    const reads = feedReads();
    const headers = await bearer({ issuer, environment: 'production', workload: 'ai-gateway' });
    const unavailable = {
      limit: vi.fn(async () => {
        throw new Error('limiter unavailable');
      }),
    };
    for (const HTTPS_FEED_UPSTREAM_LIMITER of [undefined, unavailable]) {
      resetFeedFailures();
      const env = envOf(
        {
          UTS_ENVIRONMENT: 'production',
          STS_URL: issuer,
          HTTPS_FEED_LIMITER: { limit: async () => ({ success: true }) },
          HTTPS_FEED_UPSTREAM_LIMITER,
        },
        reads.binding
      );
      const response = await get('/revocation/head', env, headers);
      expect(response.status).toBe(503);
      expect(response.headers.get('Retry-After')).toBe('10');
    }
    expect(unavailable.limit).toHaveBeenCalledTimes(1);
    expect(reads.calls).toEqual([]);
  });

  it('fails closed before the feed on a missing or failed production limiter', async () => {
    const issuer = STS_ISSUERS.production;
    await serveStsKeySet({ issuer });
    const reads = feedReads();
    const headers = await bearer({ issuer, environment: 'production', workload: 'ai-gateway' });
    const unavailable = {
      limit: async () => {
        throw new Error('limiter unavailable');
      },
    };
    for (const HTTPS_FEED_LIMITER of [undefined, unavailable]) {
      const env = envOf(
        { UTS_ENVIRONMENT: 'production', STS_URL: issuer, HTTPS_FEED_LIMITER },
        reads.binding
      );
      const response = await get('/revocation/bootstrap', env, headers);
      expect(response.status).toBe(503);
      expect(response.headers.get('Retry-After')).toBe('10');
    }
    expect(reads.calls).toEqual([]);
  });

  it('refuses before bearer verification when the production limiter binding is absent', async () => {
    const issuer = STS_ISSUERS.production;
    const { fetched } = await serveStsKeySet({ issuer });
    const reads = feedReads();
    const env = envOf({ UTS_ENVIRONMENT: 'production', STS_URL: issuer }, reads.binding);
    const response = await get('/revocation/head', env, { Authorization: 'Bearer not-a-token' });
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('10');
    // No STS key fetch and no feed read: the refusal happens pre-verification.
    expect(fetched).toEqual([]);
    expect(reads.calls).toEqual([]);
  });

  it('logs bounded attribution when the post-auth limiter rejects a lists request', async () => {
    const issuer = STS_ISSUERS.production;
    await serveStsKeySet({ issuer });
    const reads = feedReads();
    const rawMessage = 'secret-limiter-detail';
    const limit = vi.fn(async ({ key }: { key: string }) => {
      if (key.startsWith('preauth:')) return { success: true };
      throw new LimiterError(rawMessage);
    });
    const env = envOf(
      { UTS_ENVIRONMENT: 'production', STS_URL: issuer, HTTPS_FEED_LIMITER: { limit } },
      reads.binding
    );
    const token = await stsToken({
      issuer,
      environment: 'production',
      workload: 'ai-gateway',
    });
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const ip = '198.51.100.77';
    const response = await get(`${UTS_FEED_LISTS_PATH}?hashes=${listHash}`, env, {
      Authorization: `Bearer ${token}`,
      'cf-connecting-ip': ip,
    });
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('10');
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await response.json()).toEqual({ error: 'temporarily_unavailable' });
    expect(errorLog).toHaveBeenCalledTimes(1);
    const line = errorLog.mock.calls[0]?.[0] as string;
    expect(JSON.parse(line)).toEqual({
      event: 'uts_feed.https.limiter_unavailable',
      route: 'list',
      workload: 'ai-gateway',
      status_code: 503,
      error_category: 'limiter_error',
      error: 'LimiterError',
    });
    expect(line).not.toContain(rawMessage);
    expect(line).not.toContain(ip);
    expect(line).not.toContain(token);
    expect(line).not.toContain('preauth:');
    expect(limit.mock.calls).toEqual([[{ key: `preauth:${ip}` }], [{ key: 'ai-gateway' }]]);
    expect(reads.calls).toEqual([]);
  });

  it('attributes a pre-auth limiter failure without logging the client identity', async () => {
    const issuer = STS_ISSUERS.production;
    const reads = feedReads();
    const rawMessage = 'secret-preauth-detail';
    const token = 'not-a-real-token';
    const env = envOf(
      {
        UTS_ENVIRONMENT: 'production',
        STS_URL: issuer,
        HTTPS_FEED_LIMITER: {
          limit: vi.fn(async () => {
            throw new LimiterError(rawMessage);
          }),
        },
      },
      reads.binding
    );
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const ip = '198.51.100.78';
    const response = await get('/revocation/bootstrap', env, {
      Authorization: `Bearer ${token}`,
      'cf-connecting-ip': ip,
    });
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('10');
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(errorLog).toHaveBeenCalledTimes(1);
    const line = errorLog.mock.calls[0]?.[0] as string;
    expect(JSON.parse(line)).toEqual({
      event: 'uts_feed.https.preauth_limiter_unavailable',
      route: 'bootstrap',
      workload: 'preauth',
      status_code: 503,
      error_category: 'limiter_error',
      error: 'LimiterError',
    });
    expect(line).not.toContain(rawMessage);
    expect(line).not.toContain(ip);
    expect(line).not.toContain(token);
    expect(reads.calls).toEqual([]);
  });

  it('attributes a missing production limiter binding as a pre-auth failure', async () => {
    const issuer = STS_ISSUERS.production;
    const reads = feedReads();
    const env = envOf({ UTS_ENVIRONMENT: 'production', STS_URL: issuer }, reads.binding);
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const ip = '198.51.100.79';
    const response = await get(`${UTS_FEED_LISTS_PATH}?hashes=${listHash}`, env, {
      'cf-connecting-ip': ip,
    });
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('10');
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(errorLog).toHaveBeenCalledTimes(1);
    const line = errorLog.mock.calls[0]?.[0] as string;
    expect(JSON.parse(line)).toEqual({
      event: 'uts_feed.https.preauth_limiter_unavailable',
      route: 'list',
      workload: 'preauth',
      status_code: 503,
      error_category: 'missing_limiter',
      error: 'Error',
    });
    expect(line).not.toContain(ip);
    expect(reads.calls).toEqual([]);
  });
});

describe('conditional answers', () => {
  it('sends the head with a weak ETag, its age and a private no-cache policy, and 304 on a match', async () => {
    await serveStsKeySet();
    const env = envOf({}, feedReads().binding);
    const headers = await bearer();
    const first = await get('/revocation/head', env, headers);
    const etag = `W/"${issuedAt}-${listHash}"`;
    expect(first.headers.get('ETag')).toBe(etag);
    expect(first.headers.get('Cache-Control')).toBe('private, no-cache');
    expect(first.headers.get('Content-Type')).toBe('application/jwt');
    expect(Number(first.headers.get(UTS_FEED_HEAD_AGE_HEADER))).toBeGreaterThanOrEqual(3);
    for (const condition of [etag, `"${issuedAt}-${listHash}"`, `"other", ${etag}`, '*']) {
      const again = await get('/revocation/head', env, { ...headers, 'If-None-Match': condition });
      expect(again.status, condition).toBe(304);
      expect(await again.text()).toBe('');
      expect(again.headers.get('ETag')).toBe(etag);
    }
    const changed = await get('/revocation/head', env, {
      ...headers,
      'If-None-Match': `W/"${issuedAt - 5}-${listHash}"`,
    });
    expect(changed.status).toBe(200);
    expect(await changed.text()).toBe(head);
  });

  it('sends the list as immutable under its hash, and 304 only once the list exists', async () => {
    await serveStsKeySet();
    const reads = feedReads();
    const env = envOf({}, reads.binding);
    const headers = await bearer();
    const first = await get(`/revocation/list/${listHash}`, env, headers);
    expect(first.headers.get('ETag')).toBe(`"${listHash}"`);
    expect(first.headers.get('Cache-Control')).toBe('private, max-age=600, immutable');
    const again = await get(`/revocation/list/${listHash}`, env, {
      ...headers,
      'If-None-Match': `"${listHash}"`,
    });
    expect(again.status).toBe(304);
    expect(again.headers.get('ETag')).toBe(`"${listHash}"`);
    // A well-formed hash that names no stored list answers 404 even when If-None-Match matches it.
    const absentHash = await feedListHash(new Uint8Array(new TextEncoder().encode('absent-list')));
    const absent = await get(`/revocation/list/${absentHash}`, env, {
      ...headers,
      'If-None-Match': `"${absentHash}"`,
    });
    expect(absent.status).toBe(404);
    // A malformed hash never gets a 304, so a bad name still answers 404.
    const bad = await get('/revocation/list/x', env, { ...headers, 'If-None-Match': '"x"' });
    expect(bad.status).toBe(404);
  });

  it('sends a batched list as immutable only when every hash resolves', async () => {
    await serveStsKeySet();
    const env = envOf({}, feedReads().binding);
    const headers = await bearer();
    const all = await get(`/revocation/lists?hashes=${listHash}`, env, headers);
    expect(all.status).toBe(200);
    expect(all.headers.get('Cache-Control')).toBe('private, max-age=600, immutable');
    const missing = 'A'.repeat(43);
    const partial = await get(`/revocation/lists?hashes=${listHash},${missing}`, env, headers);
    expect(partial.status).toBe(200);
    expect(await partial.text()).toBe(`${LIST}\nnull`);
    expect(partial.headers.get('Cache-Control')).toBe('private, no-cache');
  });

  it('answers 304 only to an admitted caller', async () => {
    await serveStsKeySet();
    const env = envOf({}, feedReads().binding);
    const response = await get('/revocation/head', env, {
      'If-None-Match': `W/"${issuedAt}-${listHash}"`,
    });
    expect(response.status).toBe(401);
  });
});
