import { createHash } from 'node:crypto';
import type * as StsContracts from '@kilocode/sts-contracts';
import {
  FEED_HEAD_TYPE,
  feedKid,
  type RevocationListWire,
  type UtsPublicJwk,
} from '@kilocode/uts-contracts';
import { SignJWT, calculateJwkThumbprint, exportJWK, generateKeyPair } from 'jose';
import { describe, expect, it, vi } from 'vitest';
import { createFeedVerifier, openFeedList } from '../../scripts/feed-verify';

const FEED_URL = 'https://feed.example';
type FeedPrivateKey = Awaited<ReturnType<typeof generateKeyPair>>['privateKey'];

function listHash(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('base64url');
}

function listBytes(list: RevocationListWire = emptyList()): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(list));
}

function emptyList(): RevocationListWire {
  return {
    revoked_before: {},
    revoked_sids: [],
    revoked_kids: [],
    revoked_pat_ids: [],
    blocked_accounts: [],
  };
}

async function makeFeedKey(feed = 0): Promise<{
  kid: string;
  publicJwk: UtsPublicJwk;
  privateKey: FeedPrivateKey;
}> {
  const pair = await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true });
  const jwk = await exportJWK(pair.publicKey);
  const thumbprint = await calculateJwkThumbprint({
    kty: 'OKP',
    crv: 'Ed25519',
    x: String(jwk.x),
  });
  const kid = feedKid(feed, thumbprint);
  return {
    kid,
    publicJwk: {
      kty: 'OKP',
      crv: 'Ed25519',
      x: String(jwk.x),
      kid,
      alg: 'EdDSA',
      use: 'sig',
    },
    privateKey: pair.privateKey,
  };
}

async function signHead(
  privateKey: FeedPrivateKey,
  kid: string,
  listHashValue: string,
  header: { typ?: string; kid?: string } = {}
): Promise<string> {
  return await new SignJWT({ iat: 1_700_000_000, list_hash: listHashValue })
    .setProtectedHeader({
      alg: 'EdDSA',
      typ: header.typ ?? FEED_HEAD_TYPE,
      kid: header.kid ?? kid,
    })
    .sign(privateKey);
}

function jwksResponse(keys: UtsPublicJwk[]): Response {
  return new Response(JSON.stringify({ keys }), {
    headers: { 'content-type': 'application/json' },
  });
}

describe('openFeedList', () => {
  it('accepts a list matching its head hash and parses the wire shape', () => {
    const list = { ...emptyList(), revoked_sids: ['sid-1'] };
    const bytes = listBytes(list);
    expect(openFeedList(listHash(bytes), bytes)).toEqual(list);
  });

  it('rejects a list whose hash does not match the head hash', () => {
    const bytes = listBytes();
    expect(() => openFeedList(listHash(new TextEncoder().encode('other')), bytes)).toThrow(
      'list does not match the head hash'
    );
  });

  it('rejects a list that does not match the wire schema', () => {
    const bytes = new TextEncoder().encode(JSON.stringify({ revoked_sids: [] }));
    expect(() => openFeedList(listHash(bytes), bytes)).toThrow();
  });
});

describe('createFeedVerifier', () => {
  it('verifies a signed head and caches the key set and imported key', async () => {
    const key = await makeFeedKey();
    const bytes = listBytes();
    const head = await signHead(key.privateKey, key.kid, listHash(bytes));
    let fetches = 0;
    const verifier = createFeedVerifier(FEED_URL, async () => {
      fetches += 1;
      return jwksResponse([key.publicJwk]);
    });

    const first = await verifier.openHead(head);
    const second = await verifier.openHead(head);

    expect(first).toEqual({
      kid: key.kid,
      iat: 1_700_000_000,
      list_hash: listHash(bytes),
    });
    expect(second).toEqual(first);
    expect(fetches).toBe(1);
  });

  it('refreshes the key set once for an unknown kid and accepts a rotated key', async () => {
    const current = await makeFeedKey(0);
    const rotated = await makeFeedKey(1);
    const head = await signHead(rotated.privateKey, rotated.kid, listHash(listBytes()));
    let fetches = 0;
    const verifier = createFeedVerifier(FEED_URL, async () => {
      fetches += 1;
      return jwksResponse(
        fetches === 1 ? [current.publicJwk] : [current.publicJwk, rotated.publicJwk]
      );
    });

    const opened = await verifier.openHead(head);

    expect(opened.kid).toBe(rotated.kid);
    expect(fetches).toBe(2);
  });

  it('throws when the refreshed key set still lacks the kid', async () => {
    const current = await makeFeedKey(0);
    const absent = await makeFeedKey(1);
    const head = await signHead(absent.privateKey, absent.kid, listHash(listBytes()));
    let fetches = 0;
    const verifier = createFeedVerifier(FEED_URL, async () => {
      fetches += 1;
      return jwksResponse([current.publicJwk]);
    });

    await expect(verifier.openHead(head)).rejects.toThrow(
      `kid ${absent.kid} is not in the key set`
    );
    expect(fetches).toBe(2);
  });

  it('rejects a kid outside the feed prefix, a wrong typ, and an invalid signature', async () => {
    const key = await makeFeedKey();
    const other = await makeFeedKey(1);
    const hash = listHash(listBytes());
    let fetches = 0;
    const verifier = createFeedVerifier(FEED_URL, async () => {
      fetches += 1;
      return jwksResponse([key.publicJwk]);
    });

    const wrongPrefix = await signHead(key.privateKey, key.kid, hash, { kid: 'token-0' });
    await expect(verifier.openHead(wrongPrefix)).rejects.toThrow('not a feed kid token-0');
    expect(fetches).toBe(0);

    const wrongTyp = await signHead(key.privateKey, key.kid, hash, { typ: 'JWT' });
    await expect(verifier.openHead(wrongTyp)).rejects.toThrow();

    const wrongKey = await signHead(other.privateKey, key.kid, hash);
    await expect(verifier.openHead(wrongKey)).rejects.toThrow();
  });

  it('follows the canonical access-token algorithm list', async () => {
    const key = await makeFeedKey();
    const head = await signHead(key.privateKey, key.kid, listHash(listBytes()));

    vi.resetModules();
    vi.doMock('@kilocode/sts-contracts', async importOriginal => {
      const actual = await importOriginal<typeof StsContracts>();
      return { ...actual, ACCESS_TOKEN_ALGORITHMS: ['ML-DSA-87'] as const };
    });
    try {
      const { createFeedVerifier: createVerifier } = await import('../../scripts/feed-verify');
      const verifier = createVerifier(FEED_URL, async () => jwksResponse([key.publicJwk]));
      await expect(verifier.openHead(head)).rejects.toThrow();
    } finally {
      vi.doUnmock('@kilocode/sts-contracts');
      vi.resetModules();
    }
  });

  it('verifies a head and its list fetched by the head list hash', async () => {
    const key = await makeFeedKey();
    const list = { ...emptyList(), revoked_sids: ['sid-2'] };
    const bytes = listBytes(list);
    const hash = listHash(bytes);
    const head = await signHead(key.privateKey, key.kid, hash);
    const verifier = createFeedVerifier(FEED_URL, async () => jwksResponse([key.publicJwk]));
    let requested: string | undefined;

    const opened = await verifier.open(head, async expected => {
      requested = expected;
      return bytes;
    });

    expect(requested).toBe(hash);
    expect(opened).toEqual({ kid: key.kid, iat: 1_700_000_000, list });
  });
});
