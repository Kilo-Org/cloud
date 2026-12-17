import { exportJWK, generateKeyPair, SignJWT, type GenerateKeyPairResult, type JWK } from 'jose';
import { beforeAll, describe, expect, it } from 'vitest';
import { verifyClientAttestation } from '../../src/attest/client-attestation';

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

beforeAll(async () => {
  attester = await generateKeyPair('ES256', { extractable: true });
  instance = await generateKeyPair('ES256', { extractable: true });
  other = await generateKeyPair('ES256', { extractable: true });
  instanceJwk = await exportJWK(instance.publicKey);
});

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
  overrides: { iss?: string; aud?: string; typ?: string; iat?: number; key?: Pair['privateKey'] } = {}
): Promise<string> {
  return new SignJWT({ jti: crypto.randomUUID() })
    .setProtectedHeader({ alg: 'ES256', typ: overrides.typ ?? 'oauth-client-attestation-pop+jwt' })
    .setIssuer(overrides.iss ?? CLIENT_ID)
    .setAudience(overrides.aud ?? ISSUER)
    .setIssuedAt(overrides.iat ?? NOW_S)
    .sign(overrides.key ?? instance.privateKey);
}

async function verify(att: string, popJwt: string) {
  return verifyClientAttestation({
    headers: new Headers({ 'OAuth-Client-Attestation': att, 'OAuth-Client-Attestation-PoP': popJwt }),
    clientId: CLIENT_ID,
    issuer: ISSUER,
    attesterKey: async iss => (iss === ATTESTER ? attester.publicKey : null),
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

  it('reports absent when neither header is sent, keeping the form-parameter path', async () => {
    const outcome = await verifyClientAttestation({
      headers: new Headers(),
      clientId: CLIENT_ID,
      issuer: ISSUER,
      attesterKey: async () => attester.publicKey,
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

  it('rejects a PoP for another audience', async () => {
    const outcome = await verify(await attestation(), await pop({ aud: 'https://evil.test' }));
    expect(outcome.status).toBe('invalid');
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
      attesterKey: async () => null,
      now: NOW,
    });
    expect(outcome).toEqual({ status: 'invalid', reason: 'untrusted attester' });
  });
});
