import { exportJWK, generateKeyPair, SignJWT, type GenerateKeyPairResult, type JWK } from 'jose';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  UTS_CHALLENGE_PATH,
  UTS_CLIENT_ATTESTATION_CHALLENGE_HEADER,
  UTS_CLIENT_ATTESTATION_HEADERS,
  UTS_SCOPE_REGISTRY,
} from '@kilocode/uts-contracts';
import {
  ATTESTATION_CHALLENGE_BUCKET_SECONDS,
  attestationChallengeIsValid,
  handleAttestationChallenge,
  issueAttestationChallenge,
} from '../../src/attest/challenge';
import {
  type ClientAttesters,
  clientAttesters,
  verifyClientAttestation,
} from '../../src/attest/client-attestation';
import { authorizationServerMetadata } from '../../src/metadata/authorization-server';
import { issueDpopNonce } from '../../src/oauth/dpop-nonce';
import { paramsOf } from '../../src/oauth/params';
import { clientAttestationRefusal, mixedClientAttestation } from '../../src/oauth/token-endpoint';
import { handleDeviceAuthorization } from '../../src/signin/device/authorization';

const ISSUER = 'https://uts.example.test';
const ATTESTER = 'https://attester.example.test';
const CLIENT_ID = 'kilo-mobile';
const NOW = new Date('2026-12-18T12:00:00Z');
const NOW_S = Math.floor(NOW.getTime() / 1000);

type Pair = GenerateKeyPairResult;
let attester: Pair;
let instance: Pair;
let other: Pair;
let instanceJwk: JWK;
let attesters: ClientAttesters;

beforeAll(async () => {
  attester = await generateKeyPair('ES256', { extractable: true });
  instance = await generateKeyPair('ES256', { extractable: true });
  other = await generateKeyPair('ES256', { extractable: true });
  instanceJwk = await exportJWK(instance.publicKey);
  attesters = clientAttesters({
    UTS_CLIENT_ATTESTERS: JSON.stringify({
      [ATTESTER]: {
        keys: [{ ...(await exportJWK(attester.publicKey)), alg: 'ES256', kid: 'attester-1' }],
      },
    }),
  });
});

function keyOf(iss: string) {
  return attesters.status === 'ready' ? attesters.keyOf(iss) : null;
}

function attestation(
  overrides: { iss?: string; sub?: string; exp?: number; typ?: string; jwk?: JWK } = {}
): Promise<string> {
  return new SignJWT({ cnf: { jwk: overrides.jwk ?? instanceJwk } })
    .setProtectedHeader({ alg: 'ES256', typ: overrides.typ ?? 'oauth-client-attestation+jwt' })
    .setIssuer(overrides.iss ?? ATTESTER)
    .setSubject(overrides.sub ?? CLIENT_ID)
    .setIssuedAt(NOW_S - 60)
    .setExpirationTime(overrides.exp ?? NOW_S + 3600)
    .sign(attester.privateKey);
}

function pop(
  overrides: {
    /** null leaves `iss` out, as draft-11 section 5.1 does. */
    iss?: string | null;
    aud?: string | string[];
    typ?: string;
    iat?: number;
    jti?: string;
    challenge?: string;
    key?: Pair['privateKey'];
  } = {}
): Promise<string> {
  const jwt = new SignJWT({
    jti: overrides.jti ?? crypto.randomUUID(),
    iat: overrides.iat ?? NOW_S,
    ...(overrides.challenge !== undefined ? { challenge: overrides.challenge } : {}),
  })
    .setProtectedHeader({ alg: 'ES256', typ: overrides.typ ?? 'oauth-client-attestation-pop+jwt' })
    .setAudience(overrides.aud ?? ISSUER);
  if (overrides.iss !== null) jwt.setIssuer(overrides.iss ?? CLIENT_ID);
  return jwt.sign(overrides.key ?? instance.privateKey);
}

async function verify(
  att: string,
  popJwt: string,
  clientId = CLIENT_ID,
  attesterKey: Parameters<typeof verifyClientAttestation>[0]['attesterKey'] = keyOf
) {
  return verifyClientAttestation({
    headers: new Headers({
      'OAuth-Client-Attestation': att,
      'OAuth-Client-Attestation-PoP': popJwt,
    }),
    clientId,
    issuer: ISSUER,
    attesterKey,
    now: NOW,
  });
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return hex(new Uint8Array(digest));
}

describe('verifyClientAttestation', () => {
  it('accepts a valid header pair and returns a single-use jtiUse marker', async () => {
    const res = await verify(await attestation(), await pop());
    expect(res).toMatchObject({
      status: 'valid',
      clientId: CLIENT_ID,
      attester: ATTESTER,
    });
    if (res.status === 'valid') {
      expect(res.jtiUse.jkt).toBeInstanceOf(Uint8Array);
      expect(res.jtiUse.jti).toMatch(/^[0-9a-f]{64}$/);
      expect(res.jtiUse.expiresAt.getTime()).toBeGreaterThan(NOW.getTime());
    }
  });

  it('accepts a draft-11 PoP that carries no iss', async () => {
    expect(await verify(await attestation(), await pop({ iss: null }))).toMatchObject({
      status: 'valid',
      clientId: CLIENT_ID,
      attester: ATTESTER,
    });
  });

  it('accepts a PoP that omits the challenge claim without invoking verifyChallenge', async () => {
    const seen: string[] = [];
    const outcome = await verifyClientAttestation({
      headers: new Headers({
        'OAuth-Client-Attestation': await attestation(),
        'OAuth-Client-Attestation-PoP': await pop(),
      }),
      clientId: CLIENT_ID,
      issuer: ISSUER,
      attesterKey: keyOf,
      now: NOW,
      verifyChallenge: async challenge => {
        seen.push(challenge);
        return false;
      },
    });
    expect(outcome).toMatchObject({ status: 'valid', clientId: CLIENT_ID, attester: ATTESTER });
    expect(seen).toEqual([]);
  });

  it('treats an empty-string challenge claim as presented and fails closed', async () => {
    const att = await attestation();
    const popJwt = await pop({ challenge: '' });
    const seen: string[] = [];
    const rejected = await verifyClientAttestation({
      headers: new Headers({
        'OAuth-Client-Attestation': att,
        'OAuth-Client-Attestation-PoP': popJwt,
      }),
      clientId: CLIENT_ID,
      issuer: ISSUER,
      attesterKey: keyOf,
      now: NOW,
      verifyChallenge: async challenge => {
        seen.push(challenge);
        return false;
      },
    });
    expect(seen).toEqual(['']);
    expect(rejected).toEqual({ status: 'invalid', reason: 'client attestation PoP challenge' });

    expect(await verify(att, popJwt)).toEqual({
      status: 'invalid',
      reason: 'client attestation PoP challenge',
    });

    const accepted = await verifyClientAttestation({
      headers: new Headers({
        'OAuth-Client-Attestation': att,
        'OAuth-Client-Attestation-PoP': popJwt,
      }),
      clientId: CLIENT_ID,
      issuer: ISSUER,
      attesterKey: keyOf,
      now: NOW,
      verifyChallenge: async challenge => challenge === '',
    });
    expect(accepted).toMatchObject({ status: 'valid', clientId: CLIENT_ID, attester: ATTESTER });
  });

  it('reports absent when neither header is sent, keeping the form-parameter path', async () => {
    const outcome = await verifyClientAttestation({
      headers: new Headers(),
      clientId: CLIENT_ID,
      issuer: ISSUER,
      attesterKey: keyOf,
      now: NOW,
    });
    expect(outcome).toEqual({ status: 'absent' });
  });

  it('rejects a client_id mismatch in the attestation sub or the PoP iss', async () => {
    expect((await verify(await attestation({ sub: 'other' }), await pop())).status).toBe('invalid');
    expect((await verify(await attestation(), await pop({ iss: 'other' }))).status).toBe('invalid');
  });

  it('rejects a wrong typ on either JWT', async () => {
    expect((await verify(await attestation({ typ: 'JWT' }), await pop())).status).toBe('invalid');
    expect((await verify(await attestation(), await pop({ typ: 'dpop+jwt' }))).status).toBe(
      'invalid'
    );
  });

  it('rejects a PoP for another audience, or for UTS beside another', async () => {
    const outcome = await verify(await attestation(), await pop({ aud: 'https://evil.test' }));
    expect(outcome.status).toBe('invalid');
    const shared = await verify(
      await attestation(),
      await pop({ aud: [ISSUER, 'https://evil.test'] })
    );
    expect(shared.status).toBe('invalid');
    expect((await verify(await attestation(), await pop({ aud: [ISSUER] }))).status).toBe('valid');
  });

  it('rejects an attestation whose signature was tampered with', async () => {
    const [header, payload, signature] = (await attestation()).split('.');
    const flipped = `${signature?.startsWith('A') ? 'B' : 'A'}${signature?.slice(1)}`;
    const outcome = await verify(`${header}.${payload}.${flipped}`, await pop());
    expect(outcome).toEqual({
      status: 'invalid',
      reason: 'client attestation signature or claims',
    });
  });

  it('accepts an EdDSA attestation and PoP under an Ed25519 attester key', async () => {
    const edAttester = await generateKeyPair('EdDSA', { extractable: true });
    const edInstance = await generateKeyPair('EdDSA', { extractable: true });
    const edAttesters = clientAttesters({
      UTS_CLIENT_ATTESTERS: JSON.stringify({
        [ATTESTER]: {
          keys: [{ ...(await exportJWK(edAttester.publicKey)), alg: 'EdDSA', kid: 'ed-1' }],
        },
      }),
    });
    const att = await new SignJWT({ cnf: { jwk: await exportJWK(edInstance.publicKey) } })
      .setProtectedHeader({ alg: 'EdDSA', typ: 'oauth-client-attestation+jwt', kid: 'ed-1' })
      .setIssuer(ATTESTER)
      .setSubject(CLIENT_ID)
      .setExpirationTime(NOW_S + 3600)
      .sign(edAttester.privateKey);
    const popJwt = await new SignJWT({ jti: crypto.randomUUID() })
      .setProtectedHeader({ alg: 'EdDSA', typ: 'oauth-client-attestation-pop+jwt' })
      .setAudience(ISSUER)
      .setIssuedAt(NOW_S)
      .sign(edInstance.privateKey);
    const outcome = await verifyClientAttestation({
      headers: new Headers({
        'OAuth-Client-Attestation': att,
        'OAuth-Client-Attestation-PoP': popJwt,
      }),
      clientId: CLIENT_ID,
      issuer: ISSUER,
      attesterKey: iss => (edAttesters.status === 'ready' ? edAttesters.keyOf(iss) : null),
      now: NOW,
    });
    expect(outcome).toMatchObject({ status: 'valid', clientId: CLIENT_ID, attester: ATTESTER });
  });

  it('rejects an expired attestation and a stale PoP', async () => {
    expect((await verify(await attestation({ exp: NOW_S - 120 }), await pop())).status).toBe(
      'invalid'
    );
    expect((await verify(await attestation(), await pop({ iat: NOW_S - 3600 }))).status).toBe(
      'invalid'
    );
  });

  it('retains replay entries through max-age, clock tolerance, and the full replay margin', async () => {
    const res = await verify(await attestation(), await pop({ iat: NOW_S }));
    expect(res.status).toBe('valid');
    if (res.status !== 'valid') return;
    expect(res.jtiUse.expiresAt.getTime()).toBe((NOW_S + 300 + 30 + 60) * 1000);
  });

  it('accepts clock-skew boundaries and preserves the replay expiry margin', async () => {
    const oldest = await verify(await attestation(), await pop({ iat: NOW_S - 330 }));
    expect(oldest.status).toBe('valid');
    if (oldest.status !== 'valid') return;
    expect(oldest.jtiUse.expiresAt.getTime()).toBe((NOW_S + 60) * 1000);
    expect((await verify(await attestation(), await pop({ iat: NOW_S - 331 }))).status).toBe(
      'invalid'
    );

    const newest = await verify(await attestation(), await pop({ iat: NOW_S + 30 }));
    expect(newest.status).toBe('valid');
    if (newest.status !== 'valid') return;
    expect(newest.jtiUse.expiresAt.getTime()).toBe((NOW_S + 30 + 300 + 30 + 60) * 1000);
    for (const iat of [NOW_S + 31, NOW_S + 30.5]) {
      expect((await verify(await attestation(), await pop({ iat }))).status).toBe('invalid');
    }
  });

  it('rounds fractional PoP iat upward when extending replay retention', async () => {
    for (const [iat, expectedExpiry] of [
      [NOW_S + 0.25, NOW_S + 391],
      [NOW_S - 330 + 0.25, NOW_S + 61],
    ] as const) {
      const res = await verify(await attestation(), await pop({ iat }));
      expect(res.status).toBe('valid');
      if (res.status !== 'valid') continue;
      expect(res.jtiUse.expiresAt.getTime()).toBe(expectedExpiry * 1000);
    }
  });

  it('rejects a PoP not signed by cnf.jwk', async () => {
    const outcome = await verify(await attestation(), await pop({ key: other.privateKey }));
    expect(outcome.status).toBe('invalid');
  });

  it('rejects private key material in cnf.jwk', async () => {
    const privateJwk = await exportJWK(instance.privateKey);
    const outcome = await verify(await attestation({ jwk: privateJwk }), await pop());
    expect(outcome).toEqual({ status: 'invalid', reason: 'client attestation claims' });
  });

  it('rejects an untrusted attester', async () => {
    const outcome = await verifyClientAttestation({
      headers: new Headers({
        'OAuth-Client-Attestation': await attestation(),
        'OAuth-Client-Attestation-PoP': await pop(),
      }),
      clientId: CLIENT_ID,
      issuer: ISSUER,
      attesterKey: () => null,
      now: NOW,
    });
    expect(outcome).toEqual({ status: 'invalid', reason: 'untrusted attester' });
  });

  it('derives a deterministic, domain-separated jkt and hashed jti for the same scope', async () => {
    const expectedJkt = await sha256Hex(`client_attestation_pop:${ATTESTER}\u0000${CLIENT_ID}`);
    const jtiA = 'raw-pop-jti-a';
    const jtiB = 'raw-pop-jti-b';
    const resA = await verify(await attestation(), await pop({ jti: jtiA }));
    const resA2 = await verify(await attestation(), await pop({ jti: jtiA }));
    const resB = await verify(await attestation(), await pop({ jti: jtiB }));
    expect(resA.status).toBe('valid');
    expect(resA2.status).toBe('valid');
    expect(resB.status).toBe('valid');
    if (resA.status !== 'valid' || resA2.status !== 'valid' || resB.status !== 'valid') return;
    expect(resA.jtiUse.jkt).toBeInstanceOf(Uint8Array);
    expect(resA.jtiUse.jkt).toHaveLength(32);
    expect(hex(resA.jtiUse.jkt)).toBe(expectedJkt);
    expect(hex(resA.jtiUse.jkt)).not.toBe(
      await sha256Hex(`client_attestation_pop:${ATTESTER}${CLIENT_ID}`)
    );
    expect(hex(resA.jtiUse.jkt)).not.toBe(await sha256Hex(`${ATTESTER}\u0000${CLIENT_ID}`));
    expect(hex(resA.jtiUse.jkt)).toBe(hex(resA2.jtiUse.jkt));
    expect(hex(resA.jtiUse.jkt)).toBe(hex(resB.jtiUse.jkt));
    expect(resA.jtiUse.jti).toBe(await sha256Hex(jtiA));
    expect(resA.jtiUse.jti).toBe(resA2.jtiUse.jti);
    expect(resA.jtiUse.jti).toMatch(/^[0-9a-f]{64}$/);
    expect(resB.jtiUse.jti).toMatch(/^[0-9a-f]{64}$/);
    expect(resA.jtiUse.jti).not.toBe(resB.jtiUse.jti);

    const otherJwk = await exportJWK(other.publicKey);
    const resOtherKey = await verify(
      await attestation({ jwk: otherJwk }),
      await pop({ key: other.privateKey, jti: jtiA })
    );
    expect(resOtherKey.status).toBe('valid');
    if (resOtherKey.status !== 'valid') return;
    expect(hex(resOtherKey.jtiUse.jkt)).toBe(expectedJkt);
    expect(hex(resOtherKey.jtiUse.jkt)).toHaveLength(64);
  });

  it('isolates the jkt across attester issuers, clients, and concatenation boundaries', async () => {
    const secondAttester = 'https://attester-two.example.test';
    const boundaryIssuerA = `${ATTESTER}/a`;
    const boundaryIssuerB = `${ATTESTER}/`;
    const jwk = { ...(await exportJWK(attester.publicKey)), alg: 'ES256', kid: 'attester-1' };
    const trusted = clientAttesters({
      UTS_CLIENT_ATTESTERS: JSON.stringify({
        [ATTESTER]: { keys: [jwk] },
        [secondAttester]: { keys: [jwk] },
        [boundaryIssuerA]: { keys: [jwk] },
        [boundaryIssuerB]: { keys: [jwk] },
      }),
    });
    const trustedKeyOf = (iss: string) => (trusted.status === 'ready' ? trusted.keyOf(iss) : null);

    const base = await verify(await attestation(), await pop(), CLIENT_ID, trustedKeyOf);
    const otherAttester = await verify(
      await attestation({ iss: secondAttester }),
      await pop(),
      CLIENT_ID,
      trustedKeyOf
    );
    const otherClient = await verify(
      await attestation({ sub: 'other-client' }),
      await pop({ iss: 'other-client' }),
      'other-client',
      trustedKeyOf
    );
    const boundaryA = await verify(
      await attestation({ iss: boundaryIssuerA, sub: 'bc' }),
      await pop({ iss: 'bc' }),
      'bc',
      trustedKeyOf
    );
    const boundaryB = await verify(
      await attestation({ iss: boundaryIssuerB, sub: 'abc' }),
      await pop({ iss: 'abc' }),
      'abc',
      trustedKeyOf
    );
    for (const outcome of [base, otherAttester, otherClient, boundaryA, boundaryB]) {
      expect(outcome.status).toBe('valid');
    }
    if (
      base.status !== 'valid' ||
      otherAttester.status !== 'valid' ||
      otherClient.status !== 'valid' ||
      boundaryA.status !== 'valid' ||
      boundaryB.status !== 'valid'
    ) {
      return;
    }
    const baseJkt = hex(base.jtiUse.jkt);
    const otherAttesterJkt = hex(otherAttester.jtiUse.jkt);
    const otherClientJkt = hex(otherClient.jtiUse.jkt);
    const boundaryAJkt = hex(boundaryA.jtiUse.jkt);
    const boundaryBJkt = hex(boundaryB.jtiUse.jkt);
    expect(otherAttesterJkt).not.toBe(baseJkt);
    expect(otherClientJkt).not.toBe(baseJkt);
    expect(otherAttesterJkt).not.toBe(otherClientJkt);
    expect(boundaryAJkt).not.toBe(boundaryBJkt);
    expect(boundaryAJkt).toBe(await sha256Hex(`client_attestation_pop:${boundaryIssuerA}\u0000bc`));
    expect(boundaryBJkt).toBe(
      await sha256Hex(`client_attestation_pop:${boundaryIssuerB}\u0000abc`)
    );
  });
});

describe('clientAttesters', () => {
  it('is unconfigured when unset and invalid when malformed or private', async () => {
    expect(clientAttesters({}).status).toBe('unconfigured');
    expect(clientAttesters({ UTS_CLIENT_ATTESTERS: 'not json' }).status).toBe('invalid');
    expect(clientAttesters({ UTS_CLIENT_ATTESTERS: '{}' }).status).toBe('invalid');
    const privateJwk = await exportJWK(attester.privateKey);
    expect(
      clientAttesters({
        UTS_CLIENT_ATTESTERS: JSON.stringify({ [ATTESTER]: { keys: [privateJwk] } }),
      }).status
    ).toBe('invalid');
    expect(attesters.status).toBe('ready');
  });

  it('is invalid when keys share a kid or lack one', async () => {
    const jwk = { ...(await exportJWK(attester.publicKey)), alg: 'ES256' };
    const otherJwk = { ...(await exportJWK(other.publicKey)), alg: 'ES256' };
    expect(
      clientAttesters({
        UTS_CLIENT_ATTESTERS: JSON.stringify({
          [ATTESTER]: {
            keys: [
              { ...jwk, kid: 'same' },
              { ...otherJwk, kid: 'same' },
            ],
          },
        }),
      }).status
    ).toBe('invalid');
    expect(
      clientAttesters({ UTS_CLIENT_ATTESTERS: JSON.stringify({ [ATTESTER]: { keys: [jwk] } }) })
        .status
    ).toBe('invalid');
  });
});

describe('attestationChallengeIsValid', () => {
  async function hmacKey(fill: number): Promise<CryptoKey> {
    return crypto.subtle.importKey(
      'raw',
      new Uint8Array(32).fill(fill),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    );
  }

  function flipFirstChar(segment: string): string {
    return `${segment[0] === 'A' ? 'B' : 'A'}${segment.slice(1)}`;
  }

  it('accepts an untampered challenge in the current and previous 5-minute bucket', async () => {
    const key = await hmacKey(11);
    const current = await issueAttestationChallenge(key, NOW_S);
    const previous = await issueAttestationChallenge(
      key,
      NOW_S - ATTESTATION_CHALLENGE_BUCKET_SECONDS
    );
    expect(await attestationChallengeIsValid(key, current, NOW_S)).toBe(true);
    expect(await attestationChallengeIsValid(key, previous, NOW_S)).toBe(true);
  });

  it('rejects an untampered challenge from a future 5-minute bucket until time reaches it', async () => {
    const key = await hmacKey(11);
    const nextBucketStart =
      NOW_S - (NOW_S % ATTESTATION_CHALLENGE_BUCKET_SECONDS) + ATTESTATION_CHALLENGE_BUCKET_SECONDS;
    const next = await issueAttestationChallenge(key, nextBucketStart);
    const later = await issueAttestationChallenge(
      key,
      nextBucketStart + ATTESTATION_CHALLENGE_BUCKET_SECONDS
    );
    expect(await attestationChallengeIsValid(key, next, NOW_S)).toBe(false);
    expect(await attestationChallengeIsValid(key, later, NOW_S)).toBe(false);
    expect(await attestationChallengeIsValid(key, next, nextBucketStart)).toBe(true);
  });

  it('rejects an in-window challenge whose HMAC tag was tampered with', async () => {
    const key = await hmacKey(11);
    const [bucket, salt, tag] = (await issueAttestationChallenge(key, NOW_S)).split('.');
    const tampered = `${bucket}.${salt}.${flipFirstChar(tag!)}`;
    expect(await attestationChallengeIsValid(key, tampered, NOW_S)).toBe(false);
  });

  it('rejects an in-window challenge whose salt was changed without recomputing the tag', async () => {
    const key = await hmacKey(11);
    const [bucket, salt, tag] = (await issueAttestationChallenge(key, NOW_S)).split('.');
    const tampered = `${bucket}.${flipFirstChar(salt!)}.${tag}`;
    expect(await attestationChallengeIsValid(key, tampered, NOW_S)).toBe(false);
  });

  it('rejects an in-window challenge whose bucket was swapped for another valid bucket', async () => {
    const key = await hmacKey(11);
    const [bucket, salt, tag] = (await issueAttestationChallenge(key, NOW_S)).split('.');
    const otherBucket = Number(bucket) - 1;
    const tampered = `${otherBucket}.${salt}.${tag}`;
    expect(await attestationChallengeIsValid(key, tampered, NOW_S)).toBe(false);
  });

  it('rejects a valid challenge verified with a different HMAC-SHA256 key', async () => {
    const key = await hmacKey(11);
    const otherKey = await hmacKey(12);
    const challenge = await issueAttestationChallenge(key, NOW_S);
    expect(await attestationChallengeIsValid(key, challenge, NOW_S)).toBe(true);
    expect(await attestationChallengeIsValid(otherKey, challenge, NOW_S)).toBe(false);
  });

  it('rejects leading-zero bucket aliases while accepting canonical bucket zero', async () => {
    const key = await hmacKey(11);
    const [bucket, salt, tag] = (await issueAttestationChallenge(key, NOW_S)).split('.');
    expect(await attestationChallengeIsValid(key, `0${bucket}.${salt}.${tag}`, NOW_S)).toBe(false);

    const [zeroBucket, zeroSalt, zeroTag] = (await issueAttestationChallenge(key, 0)).split('.');
    expect(await attestationChallengeIsValid(key, `00.${zeroSalt}.${zeroTag}`, 0)).toBe(false);
    expect(await attestationChallengeIsValid(key, `${zeroBucket}.${zeroSalt}.${zeroTag}`, 0)).toBe(
      true
    );
  });

  it('rejects all non-canonical trailing padding-bit aliases of the tag final character', async () => {
    const key = await hmacKey(11);
    const [bucket, salt, tag] = (await issueAttestationChallenge(key, NOW_S)).split('.');
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const last = tag!.at(-1)!;
    const canonicalIndex = alphabet.indexOf(last);
    expect(canonicalIndex % 4).toBe(0);
    for (let offset = 1; offset <= 3; offset++) {
      const alias = `${tag!.slice(0, -1)}${alphabet[canonicalIndex + offset]}`;
      expect(await attestationChallengeIsValid(key, `${bucket}.${salt}.${alias}`, NOW_S)).toBe(
        false
      );
    }
  });

  it('rejects a signed challenge whose salt has non-zero trailing base64url padding bits', async () => {
    const key = await hmacKey(11);
    const [bucket, salt] = (await issueAttestationChallenge(key, NOW_S)).split('.');
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const last = salt!.at(-1)!;
    const canonicalIndex = alphabet.indexOf(last);
    expect(canonicalIndex % 16).toBe(0);
    const nonCanonicalSalt = `${salt!.slice(0, -1)}${alphabet[canonicalIndex + 1]}`;
    const message = new TextEncoder().encode(
      `uts-client-attestation-challenge-v1\n${bucket}\n${nonCanonicalSalt}`
    );
    const tag = Buffer.from(await crypto.subtle.sign('HMAC', key, message)).toString('base64url');
    const challenge = `${bucket}.${nonCanonicalSalt}.${tag}`;
    expect(await attestationChallengeIsValid(key, challenge, NOW_S)).toBe(false);
  });
});

describe('clientAttestationRefusal', () => {
  const params = paramsOf(new URLSearchParams({ client_id: CLIENT_ID }));

  async function request(
    withHeaders: boolean,
    popClaims: Record<string, unknown> = {}
  ): Promise<Request> {
    // The endpoint verifies against the real clock, so these JWTs are minted for now.
    const now = Math.floor(Date.now() / 1000);
    const att = await new SignJWT({ cnf: { jwk: instanceJwk } })
      .setProtectedHeader({ alg: 'ES256', typ: 'oauth-client-attestation+jwt' })
      .setIssuer(ATTESTER)
      .setSubject(CLIENT_ID)
      .setExpirationTime(now + 3600)
      .sign(attester.privateKey);
    const popJwt = await new SignJWT({ jti: crypto.randomUUID(), ...popClaims })
      .setProtectedHeader({ alg: 'ES256', typ: 'oauth-client-attestation-pop+jwt' })
      .setIssuer(CLIENT_ID)
      .setAudience(ISSUER)
      .setIssuedAt(now)
      .sign(instance.privateKey);
    return new Request(`${ISSUER}/token`, {
      method: 'POST',
      headers: withHeaders
        ? { 'OAuth-Client-Attestation': att, 'OAuth-Client-Attestation-PoP': popJwt }
        : {},
    });
  }

  it('lets a request without the headers through without reading the config', async () => {
    const unread = () => {
      throw new Error('the attester config was read');
    };
    expect(await clientAttestationRefusal(await request(false), params, ISSUER, unread)).toBe(null);
  });

  it('refuses the headers beside another client authentication method', async () => {
    const withSecret = paramsOf(
      new URLSearchParams({ client_id: CLIENT_ID, client_secret: 'secret' })
    );
    const mixedBody = mixedClientAttestation(await request(true), withSecret);
    expect(mixedBody?.status).toBe(400);
    expect(await mixedBody?.json()).toMatchObject({ error: 'invalid_client' });

    const basic = await request(true);
    basic.headers.set('Authorization', 'Basic a2lsbzpzZWNyZXQ=');
    const mixedBasic = mixedClientAttestation(basic, params);
    expect(mixedBasic?.status).toBe(401);
    expect(mixedBasic?.headers.get('WWW-Authenticate')).toBe('Basic realm="uts"');

    expect(mixedClientAttestation(await request(true), params)).toBe(null);
    expect(mixedClientAttestation(await request(false), withSecret)).toBe(null);
  });

  it('accepts a valid pair under a ready config and fails closed without grants ledger', async () => {
    const consumed = new Set<string>();
    const grants = (async <T>(
      fn: (g: { consumeJti: (u: { jti: string }) => Promise<boolean> }) => Promise<T>
    ) =>
      fn({
        consumeJti: async u => {
          if (consumed.has(u.jti)) return false;
          consumed.add(u.jti);
          return true;
        },
      })) as never;
    expect(
      await clientAttestationRefusal(await request(true), params, ISSUER, () => attesters, {
        grants,
      })
    ).toBe(null);
    const noLedger = await clientAttestationRefusal(
      await request(true),
      params,
      ISSUER,
      () => attesters
    );
    expect(noLedger?.status).toBe(503);
  });

  it('rejects a PoP carrying an in-window challenge whose HMAC tag was tampered with', async () => {
    const hmacKey = await crypto.subtle.importKey(
      'raw',
      new Uint8Array(32).fill(9),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    );
    const now = Math.floor(Date.now() / 1000);
    const dpopNonce = async () => ({ status: 'on' as const, key: hmacKey, strict: false });
    const parts = (await issueAttestationChallenge(hmacKey, now)).split('.');
    const tag = parts[2]!;
    const tampered = `${parts[0]}.${parts[1]}.${tag[0] === 'A' ? 'B' : 'A'}${tag.slice(1)}`;
    const attJwt = await new SignJWT({ cnf: { jwk: instanceJwk } })
      .setProtectedHeader({ alg: 'ES256', typ: 'oauth-client-attestation+jwt' })
      .setIssuer(ATTESTER)
      .setSubject(CLIENT_ID)
      .setExpirationTime(now + 3600)
      .sign(attester.privateKey);
    const popJwt = await new SignJWT({ jti: crypto.randomUUID(), challenge: tampered })
      .setProtectedHeader({ alg: 'ES256', typ: 'oauth-client-attestation-pop+jwt' })
      .setAudience(ISSUER)
      .setIssuedAt(now)
      .sign(instance.privateKey);
    const grants = (async (
      work: (g: { consumeJti: (u: { jti: string }) => Promise<boolean> }) => unknown
    ) => work({ consumeJti: async () => true })) as never;
    const refused = await clientAttestationRefusal(
      new Request(`${ISSUER}/token`, {
        method: 'POST',
        headers: {
          [UTS_CLIENT_ATTESTATION_HEADERS.attestation]: attJwt,
          [UTS_CLIENT_ATTESTATION_HEADERS.pop]: popJwt,
        },
      }),
      params,
      ISSUER,
      () => attesters,
      { grants, dpopNonce }
    );
    expect(refused?.status).toBe(401);
    expect(refused?.headers.get('WWW-Authenticate')).toBe(
      'OAuth-Client-Attestation realm="uts", error="invalid_client"'
    );
    expect(await refused?.json()).toMatchObject({ error: 'invalid_client' });
  });

  it('keys the replay ledger by composite (jkt, jti) across attester and client scopes', async () => {
    const secondAttester = 'https://attester-two.example.test';
    const otherClientId = 'other-mobile';
    const jti = 'shared-raw-pop-jti';
    const jwk = { ...(await exportJWK(attester.publicKey)), alg: 'ES256', kid: 'attester-1' };
    const trusted = clientAttesters({
      UTS_CLIENT_ATTESTERS: JSON.stringify({
        [ATTESTER]: { keys: [jwk] },
        [secondAttester]: { keys: [jwk] },
      }),
    });
    const used = new Set<string>();
    const grants = (async (
      work: (g: {
        consumeJti: (u: { jkt: Uint8Array; jti: string }) => Promise<boolean>;
      }) => unknown
    ) =>
      work({
        consumeJti: async u => {
          const key = `${hex(u.jkt)}:${u.jti}`;
          if (used.has(key)) return false;
          used.add(key);
          return true;
        },
      })) as never;
    const buildRequest = async (attesterIssuer: string, clientId: string) => {
      const now = Math.floor(Date.now() / 1000);
      const att = await new SignJWT({ cnf: { jwk: instanceJwk } })
        .setProtectedHeader({ alg: 'ES256', typ: 'oauth-client-attestation+jwt' })
        .setIssuer(attesterIssuer)
        .setSubject(clientId)
        .setExpirationTime(now + 3600)
        .sign(attester.privateKey);
      const popJwt = await new SignJWT({ jti })
        .setProtectedHeader({ alg: 'ES256', typ: 'oauth-client-attestation-pop+jwt' })
        .setIssuer(clientId)
        .setAudience(ISSUER)
        .setIssuedAt(now)
        .sign(instance.privateKey);
      return new Request(`${ISSUER}/token`, {
        method: 'POST',
        headers: {
          [UTS_CLIENT_ATTESTATION_HEADERS.attestation]: att,
          [UTS_CLIENT_ATTESTATION_HEADERS.pop]: popJwt,
        },
      });
    };
    const otherParams = paramsOf(new URLSearchParams({ client_id: otherClientId }));

    expect(
      await clientAttestationRefusal(
        await buildRequest(ATTESTER, CLIENT_ID),
        params,
        ISSUER,
        () => trusted,
        { grants }
      )
    ).toBe(null);
    const replay = await clientAttestationRefusal(
      await buildRequest(ATTESTER, CLIENT_ID),
      params,
      ISSUER,
      () => trusted,
      { grants }
    );
    expect(replay?.status).toBe(401);
    expect(replay?.headers.get('WWW-Authenticate')).toBe(
      'OAuth-Client-Attestation realm="uts", error="invalid_client"'
    );
    expect(await replay?.json()).toMatchObject({ error: 'invalid_client' });

    expect(
      await clientAttestationRefusal(
        await buildRequest(secondAttester, CLIENT_ID),
        params,
        ISSUER,
        () => trusted,
        { grants }
      )
    ).toBe(null);
    expect(
      await clientAttestationRefusal(
        await buildRequest(ATTESTER, otherClientId),
        otherParams,
        ISSUER,
        () => trusted,
        { grants }
      )
    ).toBe(null);
    expect(used.size).toBe(3);
  });

  it('accepts an omitted challenge and refuses an empty-string challenge with an active nonce key', async () => {
    const hmacKey = await crypto.subtle.importKey(
      'raw',
      new Uint8Array(32).fill(9),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    );
    const dpopNonce = async () => ({ status: 'on' as const, key: hmacKey, strict: false });
    const grants = (async (
      work: (g: { consumeJti: (u: { jti: string }) => Promise<boolean> }) => unknown
    ) => work({ consumeJti: async () => true })) as never;

    expect(
      await clientAttestationRefusal(await request(true), params, ISSUER, () => attesters, {
        grants,
        dpopNonce,
      })
    ).toBe(null);

    const refused = await clientAttestationRefusal(
      await request(true, { challenge: '' }),
      params,
      ISSUER,
      () => attesters,
      { grants, dpopNonce }
    );
    expect(refused?.status).toBe(401);
    expect(refused?.headers.get('WWW-Authenticate')).toBe(
      'OAuth-Client-Attestation realm="uts", error="invalid_client"'
    );
    expect(await refused?.json()).toMatchObject({ error: 'invalid_client' });
  });

  it('fails closed with invalid_client when unconfigured or the pair fails', async () => {
    const unconfigured = await clientAttestationRefusal(
      await request(true),
      params,
      ISSUER,
      undefined
    );
    expect(unconfigured?.status).toBe(401);
    expect(unconfigured?.headers.get('WWW-Authenticate')).toBe(
      'OAuth-Client-Attestation realm="uts", error="invalid_client"'
    );
    expect(await unconfigured?.json()).toMatchObject({ error: 'invalid_client' });
    const wrongIssuer = await clientAttestationRefusal(
      await request(true),
      params,
      'https://other.test',
      () => attesters
    );
    expect(wrongIssuer?.status).toBe(401);
  });

  it('consumes PoP jti single-use, verifies stateless HMAC challenges, and guards /device_authorization', async () => {
    const hmacKey = await crypto.subtle.importKey(
      'raw',
      new Uint8Array(32).fill(9),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    );
    const now = Math.floor(Date.now() / 1000);
    const dpopNonce = async () => ({ status: 'on' as const, key: hmacKey, strict: false });

    // POST /attestation/challenge issues a valid challenge in JSON body and header.
    const chRes = await handleAttestationChallenge(
      new Request(`${ISSUER}${UTS_CHALLENGE_PATH}`, { method: 'POST' }),
      { clientAttesters: () => attesters, dpopNonce, nowSeconds: () => now }
    );
    expect(chRes.status).toBe(200);
    const chHeader = chRes.headers.get(UTS_CLIENT_ATTESTATION_CHALLENGE_HEADER);
    const chBody = (await chRes.json()) as { attestation_challenge: string };
    expect(chHeader).toBe(chBody.attestation_challenge);
    expect(await attestationChallengeIsValid(hmacKey, chBody.attestation_challenge, now)).toBe(
      true
    );
    expect(
      await attestationChallengeIsValid(
        hmacKey,
        chBody.attestation_challenge,
        now + ATTESTATION_CHALLENGE_BUCKET_SECONDS
      )
    ).toBe(true);
    expect(
      await attestationChallengeIsValid(
        hmacKey,
        chBody.attestation_challenge,
        now + ATTESTATION_CHALLENGE_BUCKET_SECONDS * 2
      )
    ).toBe(false);
    // Domain-separated from DPoP nonces on the same HMAC key.
    const dpopVal = await issueDpopNonce({ key: hmacKey, strict: false }, now);
    expect(await attestationChallengeIsValid(hmacKey, dpopVal, now)).toBe(false);
    // Method / unconfigured / missing key guards.
    expect(
      (
        await handleAttestationChallenge(
          new Request(`${ISSUER}${UTS_CHALLENGE_PATH}`, { method: 'GET' }),
          { clientAttesters: () => attesters, dpopNonce }
        )
      ).status
    ).toBe(405);
    expect(
      (
        await handleAttestationChallenge(
          new Request(`${ISSUER}${UTS_CHALLENGE_PATH}`, { method: 'POST' }),
          { clientAttesters: () => ({ status: 'unconfigured' }), dpopNonce }
        )
      ).status
    ).toBe(404);
    expect(
      (
        await handleAttestationChallenge(
          new Request(`${ISSUER}${UTS_CHALLENGE_PATH}`, { method: 'POST' }),
          { clientAttesters: () => attesters }
        )
      ).status
    ).toBe(503);

    // PoP with valid challenge succeeds once and fails on replay via grants.consumeJti.
    const seen = new Set<string>();
    const grants = (async (
      work: (g: { consumeJti: (u: { jti: string }) => Promise<boolean> }) => unknown
    ) =>
      work({
        consumeJti: async u => {
          if (seen.has(u.jti)) return false;
          seen.add(u.jti);
          return true;
        },
      })) as never;
    const attJwt = await new SignJWT({ cnf: { jwk: instanceJwk } })
      .setProtectedHeader({ alg: 'ES256', typ: 'oauth-client-attestation+jwt' })
      .setIssuer(ATTESTER)
      .setSubject(CLIENT_ID)
      .setExpirationTime(now + 3600)
      .sign(attester.privateKey);
    const popWithChallenge = await new SignJWT({
      jti: crypto.randomUUID(),
      challenge: chBody.attestation_challenge,
    })
      .setProtectedHeader({ alg: 'ES256', typ: 'oauth-client-attestation-pop+jwt' })
      .setAudience(ISSUER)
      .setIssuedAt(now)
      .sign(instance.privateKey);
    const reqWithChallenge = () =>
      new Request(`${ISSUER}/token`, {
        method: 'POST',
        headers: {
          [UTS_CLIENT_ATTESTATION_HEADERS.attestation]: attJwt,
          [UTS_CLIENT_ATTESTATION_HEADERS.pop]: popWithChallenge,
        },
      });
    expect(
      await clientAttestationRefusal(reqWithChallenge(), params, ISSUER, () => attesters, {
        grants,
        dpopNonce,
      })
    ).toBe(null);
    // Replaying the exact same PoP fails closed with 401 invalid_client.
    const replayed = await clientAttestationRefusal(
      reqWithChallenge(),
      params,
      ISSUER,
      () => attesters,
      { grants, dpopNonce }
    );
    expect(replayed?.status).toBe(401);

    // Tampered challenge in PoP fails closed with 401 invalid_client.
    const badChallengePop = await new SignJWT({
      jti: crypto.randomUUID(),
      challenge: await issueAttestationChallenge(hmacKey, now - 3600),
    })
      .setProtectedHeader({ alg: 'ES256', typ: 'oauth-client-attestation-pop+jwt' })
      .setAudience(ISSUER)
      .setIssuedAt(now)
      .sign(instance.privateKey);
    const badChRes = await clientAttestationRefusal(
      new Request(`${ISSUER}/token`, {
        method: 'POST',
        headers: {
          [UTS_CLIENT_ATTESTATION_HEADERS.attestation]: attJwt,
          [UTS_CLIENT_ATTESTATION_HEADERS.pop]: badChallengePop,
        },
      }),
      params,
      ISSUER,
      () => attesters,
      { grants, dpopNonce }
    );
    expect(badChRes?.status).toBe(401);

    // A PoP carrying a challenge claim fails closed when no challenge verifier is configured.
    const unverifiedChallengePop = await new SignJWT({
      jti: crypto.randomUUID(),
      challenge: chBody.attestation_challenge,
    })
      .setProtectedHeader({ alg: 'ES256', typ: 'oauth-client-attestation-pop+jwt' })
      .setAudience(ISSUER)
      .setIssuedAt(now)
      .sign(instance.privateKey);
    const unverifiedChRes = await clientAttestationRefusal(
      new Request(`${ISSUER}/token`, {
        method: 'POST',
        headers: {
          [UTS_CLIENT_ATTESTATION_HEADERS.attestation]: attJwt,
          [UTS_CLIENT_ATTESTATION_HEADERS.pop]: unverifiedChallengePop,
        },
      }),
      params,
      ISSUER,
      () => attesters,
      { grants }
    );
    expect(unverifiedChRes?.status).toBe(401);

    // POST /device_authorization accepts a fresh valid attestation+PoP (with challenge), consumes
    // its jti, and refuses both a tampered attestation and a replayed PoP with 401.
    const deviceClientId = 'kilo-cli';
    const deviceAttJwt = await new SignJWT({ cnf: { jwk: instanceJwk } })
      .setProtectedHeader({ alg: 'ES256', typ: 'oauth-client-attestation+jwt' })
      .setIssuer(ATTESTER)
      .setSubject(deviceClientId)
      .setExpirationTime(now + 3600)
      .sign(attester.privateKey);
    const freshDevicePop = await new SignJWT({
      jti: crypto.randomUUID(),
      challenge: chBody.attestation_challenge,
    })
      .setProtectedHeader({ alg: 'ES256', typ: 'oauth-client-attestation-pop+jwt' })
      .setAudience(ISSUER)
      .setIssuedAt(now)
      .sign(instance.privateKey);
    const deviceDeps = {
      config: { endpoints: { issuer: ISSUER }, environment: 'production' },
      scopes: (scope: string) => UTS_SCOPE_REGISTRY[scope as keyof typeof UTS_SCOPE_REGISTRY],
      userCodeSecret: Buffer.alloc(32, 7).toString('base64url'),
      signIn: async <T>(
        fn: (s: {
          createDeviceCode: () => Promise<{ outcome: string; expiresAt: Date; interval: number }>;
        }) => Promise<T>
      ) =>
        fn({
          createDeviceCode: async () => ({
            outcome: 'created',
            expiresAt: new Date(Date.now() + 600_000),
            interval: 5,
          }),
        }),
      clientAttesters: () => attesters,
      grants,
      dpopNonce,
    } as never;
    const deviceOk = await handleDeviceAuthorization(
      new Request(`${ISSUER}/device_authorization`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'CF-Connecting-IP': '198.51.100.42',
          [UTS_CLIENT_ATTESTATION_HEADERS.attestation]: deviceAttJwt,
          [UTS_CLIENT_ATTESTATION_HEADERS.pop]: freshDevicePop,
        },
        body: new URLSearchParams({ client_id: deviceClientId, scope: 'kilo-gateway:inference' }),
      }),
      deviceDeps
    );
    expect(deviceOk.status).toBe(200);

    const deviceReplay = await handleDeviceAuthorization(
      new Request(`${ISSUER}/device_authorization`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'CF-Connecting-IP': '198.51.100.42',
          [UTS_CLIENT_ATTESTATION_HEADERS.attestation]: deviceAttJwt,
          [UTS_CLIENT_ATTESTATION_HEADERS.pop]: freshDevicePop,
        },
        body: new URLSearchParams({ client_id: deviceClientId, scope: 'kilo-gateway:inference' }),
      }),
      deviceDeps
    );
    expect(deviceReplay.status).toBe(401);

    const deviceInvalid = await handleDeviceAuthorization(
      new Request(`${ISSUER}/device_authorization`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'CF-Connecting-IP': '198.51.100.42',
          [UTS_CLIENT_ATTESTATION_HEADERS.attestation]: 'not-a-jwt',
          [UTS_CLIENT_ATTESTATION_HEADERS.pop]: freshDevicePop,
        },
        body: new URLSearchParams({ client_id: deviceClientId, scope: 'kilo-gateway:inference' }),
      }),
      deviceDeps
    );
    expect(deviceInvalid.status).toBe(401);

    // RFC 8414 metadata advertises challenge_endpoint when attesters + HMAC key are ready.
    const meta = authorizationServerMetadata(
      {
        endpoints: { issuer: ISSUER, jwksUri: `${ISSUER}/jwks` },
        environment: 'production',
      } as never,
      {
        kind: 'ready',
        deps: {
          scopes: () => undefined,
          clientAttesters: () => attesters,
        } as never,
      },
      { webClientReady: false, deviceServed: false, parServed: false, challengeServed: true }
    );
    expect(meta.challenge_endpoint).toBe(`${ISSUER}${UTS_CHALLENGE_PATH}`);
  });
});

describe('handleAttestationChallenge fail-closed guards', () => {
  const post = () => new Request(`${ISSUER}${UTS_CHALLENGE_PATH}`, { method: 'POST' });

  async function expectAttesterNotFound(
    clientAttestersDep: (() => ClientAttesters) | undefined
  ): Promise<void> {
    let nonceReads = 0;
    const res = await handleAttestationChallenge(post(), {
      clientAttesters: clientAttestersDep,
      dpopNonce: async () => {
        nonceReads++;
        return { status: 'unavailable' };
      },
    });
    expect(res.status).toBe(404);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(res.headers.get(UTS_CLIENT_ATTESTATION_CHALLENGE_HEADER)).toBeNull();
    expect(await res.text()).toBe('');
    expect(nonceReads).toBe(0);
  }

  it('returns 404 for invalid, unconfigured, or omitted client attesters without reading nonces', async () => {
    await expectAttesterNotFound(() => ({ status: 'invalid' }));
    await expectAttesterNotFound(() => clientAttesters({ UTS_CLIENT_ATTESTERS: '{not-json' }));
    await expectAttesterNotFound(() => ({ status: 'unconfigured' }));
    await expectAttesterNotFound(undefined);
  });

  async function expectNonceUnavailable(
    dpopNonce: (() => Promise<{ status: 'unavailable' } | { status: 'off' }>) | undefined
  ): Promise<void> {
    const res = await handleAttestationChallenge(post(), {
      clientAttesters: () => attesters,
      dpopNonce,
    });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'temporarily_unavailable' });
    expect(res.headers.get('Retry-After')).toBe('2');
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(res.headers.get('Pragma')).toBe('no-cache');
    expect(res.headers.get(UTS_CLIENT_ATTESTATION_CHALLENGE_HEADER)).toBeNull();
  }

  it('returns 503 when the nonce key is unavailable, off, or omitted', async () => {
    await expectNonceUnavailable(async () => ({ status: 'unavailable' }));
    await expectNonceUnavailable(async () => ({ status: 'off' }));
    await expectNonceUnavailable(undefined);
  });
});
