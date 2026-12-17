import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import {
  FEED_HEAD_TYPE,
  FEED_SHARD_COUNT,
  feedKid,
  feedListHash,
  feedReaderSources,
  type FeedReaderBinding,
} from '@kilocode/uts-contracts';
import { createVerifier } from '@kilocode/verify';
import { calculateJwkThumbprint, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FeedReads } from '../../../uts/src/feed/reads';
import type { Env as MintEnv } from '../../../uts/src/env';
import { FeedReader } from '../../src/reader';
import { resetFeedFailures } from '../../src/revocation';

/**
 * The composed path: verifier refresh -> feedReaderSources -> FeedReader adapter -> serveLists ->
 * production FeedReads entrypoint -> Durable Object stub, counting list RPCs at that boundary.
 */

const VERSION = { id: 'composed-refresh-0001', tag: '', timestamp: '' };
const UTS_ISSUER = 'https://uts.test';
const AUDIENCE = 'session-ingest';
const SCOPE = 'session-ingest:events.write';
const FEED_RPC_KEY = '0123456789abcdef0123456789abcdef';

type Scenario = {
  head: string;
  issuedAt: number;
  wholeHash: string;
  wholeText: string;
  shardHashes: string[];
  shardTexts: string[];
  keySet: { keys: unknown[] };
  revokedToken: string;
  allowedToken: string;
};

/** A signed 16-shard head, its shard and whole lists, and two UTS access tokens. */
async function makeScenario(suffix: string): Promise<Scenario> {
  const tokenPair = await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true });
  const feedPair = await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true });
  const tokenJwk = await exportJWK(tokenPair.publicKey);
  const feedJwk = await exportJWK(feedPair.publicKey);
  const tokenKid = `uts-token-00-${await calculateJwkThumbprint(tokenJwk, 'sha256')}`;
  const feedK = feedKid(0, await calculateJwkThumbprint(feedJwk, 'sha256'));
  const keySet = {
    keys: [
      { ...tokenJwk, kid: tokenKid, alg: 'EdDSA', use: 'sig' },
      { ...feedJwk, kid: feedK, alg: 'EdDSA', use: 'sig' },
    ],
  };
  const revokedSid = `grant-${suffix}-revoked`;
  const allowedSid = `grant-${suffix}-allowed`;
  const sids = Array.from({ length: FEED_SHARD_COUNT }, (_, index) => `grant-${suffix}-${index}`);
  sids[3] = revokedSid;
  const shardTexts = sids.map(sid =>
    JSON.stringify({
      revoked_before: {},
      revoked_sids: [sid],
      revoked_kids: [],
      revoked_pat_ids: [],
      blocked_accounts: [],
    })
  );
  const shardHashes = await Promise.all(
    shardTexts.map(async text => await feedListHash(new Uint8Array(new TextEncoder().encode(text))))
  );
  const wholeText = JSON.stringify({
    revoked_before: {},
    revoked_sids: sids,
    revoked_kids: [],
    revoked_pat_ids: [],
    blocked_accounts: [],
  });
  const wholeHash = await feedListHash(new Uint8Array(new TextEncoder().encode(wholeText)));
  const issuedAt = Math.floor(Date.now() / 1000);
  const head = await new SignJWT({ iat: issuedAt, list_hash: wholeHash, shards: shardHashes })
    .setProtectedHeader({ alg: 'EdDSA', typ: FEED_HEAD_TYPE, kid: feedK })
    .sign(feedPair.privateKey);
  const token = async (sid: string) =>
    await new SignJWT({
      iss: UTS_ISSUER,
      exp: issuedAt + 600,
      aud: AUDIENCE,
      sub: 'user-1',
      client_id: 'kilo-cli',
      iat: issuedAt,
      jti: crypto.randomUUID(),
      scope: SCOPE,
      sid,
      env: 'production',
    })
      .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt', kid: tokenKid })
      .sign(tokenPair.privateKey);
  return {
    head,
    issuedAt,
    wholeHash,
    wholeText,
    shardHashes,
    shardTexts,
    keySet,
    revokedToken: await token(revokedSid),
    allowedToken: await token(allowedSid),
  };
}

async function refreshThroughFeed(
  scenario: Scenario,
  failingFeedLists: readonly number[],
  senderKey = FEED_RPC_KEY
): Promise<{
  revoked: unknown;
  allowed: unknown;
  listRpcCalls: Array<{ method: 'list' | 'lists'; feed: number; hashes: string[] }>;
}> {
  resetFeedFailures();
  const listRpcCalls: Array<{ method: 'list' | 'lists'; feed: number; hashes: string[] }> = [];
  const served = new Map<string, string>([
    [scenario.wholeHash, scenario.wholeText],
    ...scenario.shardTexts.map((text, index) => [scenario.shardHashes[index]!, text] as const),
  ]);
  const failing = new Set(failingFeedLists);
  const stubFor = (feed: number) => ({
    head: async () => ({
      status: 'ok',
      head: scenario.head,
      listHash: scenario.wholeHash,
      issuedAt: scenario.issuedAt,
    }),
    list: async (hash: unknown) => {
      listRpcCalls.push({ method: 'list', feed, hashes: [String(hash)] });
      if (failing.has(feed)) throw new Error('feed object unavailable');
      const text = served.get(String(hash));
      return text === undefined ? { status: 'not_found' } : { status: 'ok', list: text };
    },
    lists: async (listHashes: unknown) => {
      const hashes = Array.isArray(listHashes) ? listHashes.map(String) : [];
      listRpcCalls.push({ method: 'lists', feed, hashes });
      if (failing.has(feed)) throw new Error('feed object unavailable');
      return {
        status: 'ok',
        lists: hashes.map(hash => {
          const text = served.get(hash);
          return text === undefined
            ? { status: 'not_found' as const }
            : { status: 'ok' as const, list: text };
        }),
      };
    },
  });
  const objectNamespace = {
    getByName(name: string) {
      return stubFor(Number(name.split(':').at(-1)));
    },
  } as unknown as DurableObjectNamespace;
  const mintEnv = {
    UTS_ENVIRONMENT: 'development',
    DO_JURISDICTION: 'none',
    WEBAUTHN_RP_ID: 'localhost',
    WEBAUTHN_ORIGINS: 'http://localhost:8801',
    UTS_DO_RPC_HMAC_KEY: 'do-rpc-hmac-primary-fixture-key-0001',
    UTS_FEED_RPC_HMAC_KEY: FEED_RPC_KEY,
    UTS_FEED_RPC_AUTH_MODE: 'enforce',
    UTS_FEED_DO: objectNamespace,
  } as unknown as MintEnv;
  const feedReadsCtx = Object.assign(createExecutionContext(), {
    props: { caller: 'uts-feed-local' },
  });
  const feedReads = new FeedReads(feedReadsCtx, mintEnv);
  const feedCtx = Object.assign(createExecutionContext(), {
    props: { caller: 'session-ingest' },
  });
  const reader = new FeedReader(feedCtx, {
    UTS_ENVIRONMENT: 'development',
    UTS_MINT: { signerKeys: async () => null },
    UTS_FEED_READS: feedReads,
    UTS_FEED_RPC_HMAC_KEY: senderKey,
    CF_VERSION_METADATA: VERSION,
  });
  const binding: FeedReaderBinding = {
    head: (options, auth) => reader.head(options, auth),
    list: (hash, auth) => reader.list(hash, auth),
    lists: (hashes, auth) => reader.lists(hashes, auth),
    bootstrap: (options, auth) => reader.bootstrap(options, auth),
    jwks: (options, auth) => reader.jwks(options, auth),
  };
  const sources = feedReaderSources(binding);
  const verifier = createVerifier({
    audience: AUDIENCE,
    environment: 'production',
    uts: {
      issuer: UTS_ISSUER,
      jwks: async () => ({ body: scenario.keySet, age: 0, oldestAge: 0 }),
      scopeRegistry: (audience, scope) =>
        audience === AUDIENCE && scope === SCOPE
          ? { requiresSession: false, patEligible: false }
          : null,
      revocation: sources.feed,
    },
  });
  const background: Array<Promise<unknown>> = [];
  const context = {
    waitUntil: (promise: Promise<unknown>) => {
      background.push(promise);
    },
    clientAddress: '203.0.113.7',
  };
  const revoked = await verifier.verify(
    `Bearer ${scenario.revokedToken}`,
    { issuer: 'uts', scope: SCOPE },
    context
  );
  const allowed = await verifier.verify(
    `Bearer ${scenario.allowedToken}`,
    { issuer: 'uts', scope: SCOPE },
    context
  );
  await Promise.allSettled(background);
  await waitOnExecutionContext(feedCtx);
  await waitOnExecutionContext(feedReadsCtx);
  return { revoked, allowed, listRpcCalls };
}

beforeEach(() => {
  vi.spyOn(crypto, 'getRandomValues').mockImplementation(array => {
    if (array instanceof Uint8Array) array.fill(2);
    return array;
  });
  resetFeedFailures();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('a sharded revocation refresh through the feed Worker', () => {
  it('reads every changed shard in one feed-object list RPC and applies the revocations', async () => {
    const scenario = await makeScenario('primary');
    const { revoked, allowed, listRpcCalls } = await refreshThroughFeed(scenario, []);
    expect(revoked).toMatchObject({ ok: false, status: 401, reason: 'revoked_session' });
    expect(allowed).toMatchObject({ ok: true });
    expect(listRpcCalls).toEqual([{ method: 'lists', feed: 0, hashes: scenario.shardHashes }]);
  });

  it('falls over to the second feed object with two list RPCs when the first fails', async () => {
    const scenario = await makeScenario('failover');
    const { revoked, allowed, listRpcCalls } = await refreshThroughFeed(scenario, [0]);
    expect(revoked).toMatchObject({ ok: false, status: 401, reason: 'revoked_session' });
    expect(allowed).toMatchObject({ ok: true });
    expect(listRpcCalls).toEqual([
      { method: 'lists', feed: 0, hashes: scenario.shardHashes },
      { method: 'lists', feed: 1, hashes: scenario.shardHashes },
    ]);
  });

  it('rejects feed calls when the sender key does not match the receiver', async () => {
    const scenario = await makeScenario('mismatch');
    const { revoked, allowed, listRpcCalls } = await refreshThroughFeed(
      scenario,
      [],
      'fedcba9876543210fedcba9876543210'
    );
    expect(listRpcCalls).toEqual([]);
    expect(revoked).toMatchObject({ ok: false });
    expect(allowed).toMatchObject({ ok: false });
  });
});
