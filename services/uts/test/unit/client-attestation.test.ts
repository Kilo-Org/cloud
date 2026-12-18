import { exportJWK, generateKeyPair, SignJWT, type GenerateKeyPairResult, type JWK } from 'jose';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  type ClientAttesters,
  clientAttesters,
  verifyClientAttestation,
} from '../../src/attest/client-attestation';
import { paramsOf } from '../../src/oauth/params';
import { clientAttestationRefusal, mixedClientAttestation } from '../../src/oauth/token-endpoint';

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
  overrides: { sub?: string; exp?: number; typ?: string; jwk?: JWK } = {}
): Promise<string> {
  return new SignJWT({ cnf: { jwk: overrides.jwk ?? instanceJwk } })
    .setProtectedHeader({ alg: 'ES256', typ: overrides.typ ?? 'oauth-client-attestation+jwt' })
    .setIssuer(ATTESTER)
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
    key?: Pair['privateKey'];
  } = {}
): Promise<string> {
  const jwt = new SignJWT({ jti: crypto.randomUUID() })
    .setProtectedHeader({ alg: 'ES256', typ: overrides.typ ?? 'oauth-client-attestation-pop+jwt' })
    .setAudience(overrides.aud ?? ISSUER)
    .setIssuedAt(overrides.iat ?? NOW_S);
  if (overrides.iss !== null) jwt.setIssuer(overrides.iss ?? CLIENT_ID);
  return jwt.sign(overrides.key ?? instance.privateKey);
}

async function verify(att: string, popJwt: string) {
  return verifyClientAttestation({
    headers: new Headers({
      'OAuth-Client-Attestation': att,
      'OAuth-Client-Attestation-PoP': popJwt,
    }),
    clientId: CLIENT_ID,
    issuer: ISSUER,
    attesterKey: keyOf,
    now: NOW,
  });
}

describe('verifyClientAttestation', () => {
  it('accepts a valid header pair', async () => {
    expect(await verify(await attestation(), await pop())).toEqual({
      status: 'valid',
      clientId: CLIENT_ID,
      attester: ATTESTER,
    });
  });

  it('accepts a draft-11 PoP that carries no iss', async () => {
    expect(await verify(await attestation(), await pop({ iss: null }))).toEqual({
      status: 'valid',
      clientId: CLIENT_ID,
      attester: ATTESTER,
    });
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
    expect(outcome).toEqual({ status: 'valid', clientId: CLIENT_ID, attester: ATTESTER });
  });

  it('rejects an expired attestation and a stale PoP', async () => {
    expect((await verify(await attestation({ exp: NOW_S - 120 }), await pop())).status).toBe(
      'invalid'
    );
    expect((await verify(await attestation(), await pop({ iat: NOW_S - 3600 }))).status).toBe(
      'invalid'
    );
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

describe('clientAttestationRefusal', () => {
  const params = paramsOf(new URLSearchParams({ client_id: CLIENT_ID }));

  async function request(withHeaders: boolean): Promise<Request> {
    // The endpoint verifies against the real clock, so these JWTs are minted for now.
    const now = Math.floor(Date.now() / 1000);
    const att = await new SignJWT({ cnf: { jwk: instanceJwk } })
      .setProtectedHeader({ alg: 'ES256', typ: 'oauth-client-attestation+jwt' })
      .setIssuer(ATTESTER)
      .setSubject(CLIENT_ID)
      .setExpirationTime(now + 3600)
      .sign(attester.privateKey);
    const popJwt = await new SignJWT({ jti: crypto.randomUUID() })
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

  it('accepts a valid pair under a ready config', async () => {
    expect(
      await clientAttestationRefusal(await request(true), params, ISSUER, () => attesters)
    ).toBe(null);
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
});
