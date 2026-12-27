import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { FEED_HEAD_TYPE, feedKid, type RevocationListWire } from '@kilocode/uts-contracts';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import type { CryptoKey as JoseKey, JWTPayload } from 'jose';
import { afterEach, describe, expect, it } from 'vitest';
import { openFeed, verifyFeedHead, verifyFeedList } from '../../scripts/feed-verify';

const KID = feedKid(0, 'A'.repeat(43));
const OTHER_KID = feedKid(1, 'B'.repeat(43));
const EMPTY_LIST: RevocationListWire = {
  revoked_before: {},
  revoked_sids: [],
  revoked_kids: [],
  revoked_pat_ids: [],
  blocked_accounts: [],
};

type FeedFixture = {
  feedUrl: string;
  close(): Promise<void>;
};

const running: FeedFixture[] = [];

afterEach(async () => {
  await Promise.all(running.splice(0).map(feed => feed.close()));
});

async function keyPair(kid: string) {
  const { publicKey, privateKey } = await generateKeyPair('EdDSA', {
    crv: 'Ed25519',
    extractable: true,
  });
  const jwk = { ...(await exportJWK(publicKey)), kid, alg: 'EdDSA', use: 'sig' };
  return { privateKey, jwk };
}

async function startFeed(keys: readonly unknown[]): Promise<FeedFixture> {
  const server = createServer((request, response) => {
    if (request.url === '/.well-known/jwks.json') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ keys }));
      return;
    }
    response.writeHead(404).end();
  });
  const listening = Promise.withResolvers<void>();
  server.once('error', listening.reject);
  server.listen(0, '127.0.0.1', listening.resolve);
  await listening.promise;
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no listening port');
  const feed: FeedFixture = {
    feedUrl: `http://127.0.0.1:${address.port}`,
    close: () => {
      const closed = Promise.withResolvers<void>();
      server.close(() => closed.resolve());
      return closed.promise;
    },
  };
  running.push(feed);
  return feed;
}

async function signHead(
  privateKey: JoseKey,
  payload: JWTPayload,
  header: { typ?: string; kid?: string } = {}
): Promise<string> {
  return await new SignJWT(payload)
    .setProtectedHeader({
      alg: 'EdDSA',
      typ: header.typ ?? FEED_HEAD_TYPE,
      kid: header.kid ?? KID,
    })
    .sign(privateKey);
}

function listBytes(list: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(list));
}

function listHash(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('base64url');
}

describe('verifyFeedHead', () => {
  it('verifies an EdDSA head under the published feed key and returns its claims', async () => {
    const key = await keyPair(KID);
    const feed = await startFeed([key.jwk]);
    const head = await signHead(key.privateKey, {
      iat: 1_700_000_000,
      list_hash: listHash(listBytes(EMPTY_LIST)),
    });

    const opened = await verifyFeedHead(head, feed.feedUrl);

    expect(opened).toMatchObject({
      kid: KID,
      iat: 1_700_000_000,
      list_hash: listHash(listBytes(EMPTY_LIST)),
    });
  });

  it('rejects a head whose kid is not a feed kid even when the key set holds it', async () => {
    const tokenKid = `uts-token-00-${'C'.repeat(43)}`;
    const key = await keyPair(tokenKid);
    const feed = await startFeed([key.jwk]);
    const head = await signHead(
      key.privateKey,
      { iat: 1_700_000_000, list_hash: listHash(listBytes(EMPTY_LIST)) },
      { kid: tokenKid }
    );

    await expect(verifyFeedHead(head, feed.feedUrl)).rejects.toThrow(`not a feed kid ${tokenKid}`);
  });

  it('rejects a feed kid absent from the published key set', async () => {
    const key = await keyPair(KID);
    const other = await keyPair(OTHER_KID);
    const feed = await startFeed([other.jwk]);
    const head = await signHead(key.privateKey, {
      iat: 1_700_000_000,
      list_hash: listHash(listBytes(EMPTY_LIST)),
    });

    await expect(verifyFeedHead(head, feed.feedUrl)).rejects.toThrow(
      `kid ${KID} is not in the key set`
    );
  });

  it('rejects a head with a typ other than the feed head type', async () => {
    const key = await keyPair(KID);
    const feed = await startFeed([key.jwk]);
    const head = await signHead(
      key.privateKey,
      { iat: 1_700_000_000, list_hash: listHash(listBytes(EMPTY_LIST)) },
      { typ: 'JWT' }
    );

    await expect(verifyFeedHead(head, feed.feedUrl)).rejects.toThrow();
  });

  it('rejects a head signed by a key other than the published one', async () => {
    const key = await keyPair(KID);
    const foreign = await generateKeyPair('EdDSA', { crv: 'Ed25519' });
    const feed = await startFeed([key.jwk]);
    const head = await signHead(foreign.privateKey, {
      iat: 1_700_000_000,
      list_hash: listHash(listBytes(EMPTY_LIST)),
    });

    await expect(verifyFeedHead(head, feed.feedUrl)).rejects.toThrow();
  });
});

describe('verifyFeedList', () => {
  it('returns the parsed list when its bytes match the head hash', () => {
    const bytes = listBytes(EMPTY_LIST);

    expect(verifyFeedList(bytes, listHash(bytes))).toEqual(EMPTY_LIST);
  });

  it('rejects list bytes that do not match the head hash', () => {
    const bytes = listBytes(EMPTY_LIST);
    const otherHash = listHash(listBytes({ ...EMPTY_LIST, revoked_sids: ['x'] }));

    expect(() => verifyFeedList(bytes, otherHash)).toThrow('list does not match the head hash');
  });

  it('rejects bytes whose hash matches but that are not a revocation list', () => {
    const bytes = listBytes({ not: 'a list' });

    expect(() => verifyFeedList(bytes, listHash(bytes))).toThrow();
  });
});

describe('openFeed', () => {
  it('verifies the head and returns it with the matching list', async () => {
    const key = await keyPair(KID);
    const feed = await startFeed([key.jwk]);
    const bytes = listBytes(EMPTY_LIST);
    const hash = listHash(bytes);
    const head = await signHead(key.privateKey, { iat: 1_700_000_000, list_hash: hash });
    const seen: string[] = [];

    const opened = await openFeed(head, feed.feedUrl, async requestedHash => {
      seen.push(requestedHash);
      return bytes;
    });

    expect(seen).toEqual([hash]);
    expect(opened).toEqual({ kid: KID, iat: 1_700_000_000, list: EMPTY_LIST });
  });

  it('rejects a list that does not match the signed head hash', async () => {
    const key = await keyPair(KID);
    const feed = await startFeed([key.jwk]);
    const head = await signHead(key.privateKey, {
      iat: 1_700_000_000,
      list_hash: listHash(listBytes(EMPTY_LIST)),
    });

    await expect(
      openFeed(head, feed.feedUrl, async () =>
        listBytes({ ...EMPTY_LIST, revoked_sids: ['tampered'] })
      )
    ).rejects.toThrow('list does not match the head hash');
  });
});
