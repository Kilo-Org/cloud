import { WorkerEntrypoint } from 'cloudflare:workers';
import type {
  FeedReaderBootstrap,
  FeedReaderHead,
  FeedReadsBinding,
} from '@kilocode/uts-contracts';
import { FeedReader } from '../../../../uts-feed/src/reader.js';
import type { Env as FeedReaderEnv } from '../../../../uts-feed/src/env.js';
import type { Env as CloudAgentEnv } from '../../../src/types.js';

/**
 * The feed Worker's readiness inputs for the integration suite. The tests bind the feed Worker's
 * own `FeedReader` entrypoint locally, over a real service binding, and satisfy its two upstream
 * reads with the probes below, which sign a fresh revocation feed with WebCrypto at call time.
 * The feed Worker verifies neither the head nor the keys: the verifier under test does, so the
 * key set and the head must agree with each other, as they do here.
 */

const encoder = new TextEncoder();

function base64url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function base64urlText(text: string): string {
  return base64url(encoder.encode(text));
}

type SigningKey = {
  kid: string;
  publicJwk: { kty: 'OKP'; crv: 'Ed25519'; x: string; kid: string; alg: 'EdDSA'; use: 'sig' };
  privateKey: CryptoKey;
};

async function signingKey(kind: 'token' | 'feed', index: number): Promise<SigningKey> {
  const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, [
    'sign',
    'verify',
  ])) as unknown as CryptoKeyPair;
  const exported = await crypto.subtle.exportKey('jwk', pair.publicKey);
  if (!('x' in exported) || typeof exported.x !== 'string') {
    throw new Error('Ed25519 public key exported without x');
  }
  const x = exported.x;
  const kid =
    kind === 'token'
      ? `uts-token-${String(index).padStart(2, '0')}-${x}`
      : `uts-feed-${String(index)}-${x}`;
  return {
    kid,
    publicJwk: { kty: 'OKP', crv: 'Ed25519', x, kid, alg: 'EdDSA', use: 'sig' },
    privateKey: pair.privateKey,
  };
}

const tokenKey = await signingKey('token', 0);
/** The two head-signing keys one feed object publishes; the first signs every head here. */
const headKey = await signingKey('feed', 0);
const nextHeadKey = await signingKey('feed', 0);
const feedKeys: SigningKey[] = [headKey, nextHeadKey];

/** The revocation list every head covers: a UTF-8 JSON document, as the wire schema requires. */
const LIST_TEXT = JSON.stringify({
  revoked_before: {},
  revoked_sids: [],
  revoked_kids: [],
  revoked_pat_ids: [],
  blocked_accounts: [],
});
const LIST_BYTES = encoder.encode(LIST_TEXT);
const LIST_HASH = base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', LIST_BYTES)));

/** A head signed now, so a verifier never rejects a probe answer as stale. */
async function signedHead(): Promise<{ head: string; issuedAt: number }> {
  const issuedAt = Math.floor(Date.now() / 1000);
  const header = { alg: 'EdDSA', typ: 'kilo-feed-head+jwt', kid: headKey.kid };
  const payload = { iat: issuedAt, list_hash: LIST_HASH };
  const input = `${base64urlText(JSON.stringify(header))}.${base64urlText(JSON.stringify(payload))}`;
  const signature = await crypto.subtle.sign('Ed25519', headKey.privateKey, encoder.encode(input));
  return { head: `${input}.${base64url(new Uint8Array(signature))}`, issuedAt };
}

/**
 * The mint Worker's `SignerKeys` read: one signer publishes a token key, feed object 0 publishes
 * the head keys, and everything else answers unavailable, as a healthy set with one signer looks.
 */
export class SignerKeysProbe extends WorkerEntrypoint {
  async signerKeys(): Promise<unknown> {
    const readAt = Date.now();
    return {
      status: 'answered',
      answer: {
        signers: Array.from({ length: 16 }, (_, signer) =>
          signer === 0
            ? { signer, status: 'ok', keys: [tokenKey.publicJwk], readAt }
            : { signer, status: 'unavailable' }
        ),
        feeds: [
          { feed: 0, status: 'ok', keys: feedKeys.map(key => key.publicJwk), readAt },
          { feed: 1, status: 'unavailable' },
        ],
      },
    };
  }
}

/** The admitted reads so far, so a test can tell a refresh from a held answer. */
const READS = { head: 0, list: 0 };

/** The mint Worker's `FeedReads` read: feed object 0 signs a fresh head and its list. */
export class FeedReadsProbe extends WorkerEntrypoint {
  /** The reads so far, which the feed Worker's head refresh increments. */
  async calls(): Promise<{ head: number; list: number }> {
    return { ...READS };
  }

  async head(feed: unknown, options?: { list?: boolean }): Promise<unknown> {
    if (feed !== 0) return { status: 'unavailable' };
    READS.head += 1;
    const { head, issuedAt } = await signedHead();
    return options?.list === true
      ? { status: 'ok', head, listHash: LIST_HASH, issuedAt, list: LIST_TEXT }
      : { status: 'ok', head, listHash: LIST_HASH, issuedAt };
  }

  async list(feed: unknown, listHash: unknown): Promise<unknown> {
    if (feed !== 0) return { status: 'unavailable' };
    READS.list += 1;
    return listHash === LIST_HASH ? { status: 'ok', list: LIST_TEXT } : { status: 'not_found' };
  }
}

/** The same reads while the feed's objects are down: every answer is the outage answer. */
export class FeedReadsDownProbe extends WorkerEntrypoint {
  async head(): Promise<unknown> {
    return { status: 'unavailable' };
  }

  async list(): Promise<unknown> {
    return { status: 'unavailable' };
  }
}

/**
 * The reader's own admitted `head` and `bootstrap` reads, so a test can see a verifier read reach
 * it. A refused answer counts nothing, which keeps a malformed-auth refusal from reading as one.
 */
const READER_CALLS = { head: 0, bootstrap: 0 };

/** The deployed gate methods, typed explicitly for the counting wrapper to call. */
const baseReader = FeedReader.prototype as unknown as {
  head(this: FeedReader, options?: unknown, auth?: unknown): Promise<FeedReaderHead>;
  bootstrap(this: FeedReader, options?: unknown, auth?: unknown): Promise<FeedReaderBootstrap>;
};

/**
 * The feed Worker's own `FeedReader` entrypoint, bound locally with this Worker's
 * `props.caller`, so the suite exercises the deployed reader's gate rather than a copy of it.
 */
export class ProductionFeedReader extends FeedReader {
  /** The head and bootstrap reads so far, beside the feed the entrypoint serves. */
  async reads(): Promise<{ head: number; bootstrap: number }> {
    return { ...READER_CALLS };
  }

  async head(options?: unknown, auth?: unknown): Promise<FeedReaderHead> {
    const answer = await baseReader.head.call(this, options, auth);
    if (answer.status !== 'refused') READER_CALLS.head += 1;
    return answer;
  }

  async bootstrap(options?: unknown, auth?: unknown): Promise<FeedReaderBootstrap> {
    const answer = await baseReader.bootstrap.call(this, options, auth);
    if (answer.status !== 'refused') READER_CALLS.bootstrap += 1;
    return answer;
  }
}

/** The same entrypoint over feed objects that answer unavailable, for the outage path. */
export class ProductionFeedReaderDown extends FeedReader {
  constructor(
    ctx: ExecutionContext,
    env: CloudAgentEnv & { UTS_FEED_READS_DOWN: FeedReadsBinding }
  ) {
    super(ctx, {
      ...env,
      // A distinct cache segment separates the segment-keyed state only: the head and list caches.
      // Failure timestamps, the held key set and the content-addressed list key stay shared with
      // the live reader when both run in one isolate; the head fails first in these flows, so a
      // shared list entry is never served past it.
      CF_VERSION_METADATA: { ...env.CF_VERSION_METADATA, id: 'feed-reader-down-probe' },
      UTS_FEED_READS: env.UTS_FEED_READS_DOWN,
    } as unknown as FeedReaderEnv);
  }
}
