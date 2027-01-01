import { Buffer } from 'node:buffer';
import type { SQL } from 'drizzle-orm';
import { type JWK, SignJWT, calculateJwkThumbprint, exportJWK, generateKeyPair } from 'jose';
import { describe, expect, it, vi } from 'vitest';
import { jktOfParameter, verifyDpopProof } from '../../src/oauth/dpop';
import { firstPartyProof } from '../../src/oauth/proof';
import type * as StsContracts from '@kilocode/sts-contracts';
import { UTS_PATS_MANAGE_SCOPE } from '@kilocode/uts-contracts';
import { computeDpopAth } from '@kilocode/verify';
import { checkAccountBearer } from '../../src/account/bearer';
import { accessTokenClaims, tokenResponseBody } from '../../src/token/mint';

const TOKEN_URL = 'https://uts.kiloapps.io/token';
const NOW = 1_800_000_000;

type ProofOptions = {
  alg?: 'EdDSA' | 'ES256' | 'ES384' | 'ES512';
  jwk?: Partial<JWK>;
  typ?: string;
  htm?: string;
  htu?: string;
  iat?: number;
  jti?: string;
  privateMembers?: boolean;
};

async function proof(options: ProofOptions = {}) {
  const alg = options.alg ?? 'EdDSA';
  const { publicKey, privateKey } = await generateKeyPair(alg, { extractable: true });
  const jwk = await exportJWK(options.privateMembers === true ? privateKey : publicKey);
  const token = await new SignJWT({
    jti: options.jti ?? crypto.randomUUID(),
    htm: options.htm ?? 'POST',
    htu: options.htu ?? TOKEN_URL,
    iat: options.iat ?? NOW,
  })
    .setProtectedHeader({ alg, typ: options.typ ?? 'dpop+jwt', jwk: { ...jwk, ...options.jwk } })
    .sign(privateKey);
  return { token, thumbprint: await calculateJwkThumbprint(await exportJWK(publicKey), 'sha256') };
}

const request = (...values: string[]) => {
  const headers = new Headers();
  for (const value of values) headers.append('DPoP', value);
  return new Request(TOKEN_URL, { method: 'POST', headers });
};

const verify = (input: Request, url = TOKEN_URL) => verifyDpopProof(input, 'POST', url, NOW);

describe('DPoP proof verification', () => {
  it.each(['EdDSA', 'ES256', 'ES384'] as const)(
    'accepts a %s proof and returns its key thumbprint, jti and issued time',
    async alg => {
      const jti = crypto.randomUUID();
      const iat = NOW + 60;
      const { token, thumbprint } = await proof({ alg, jti, iat });
      const check = await verify(request(token));
      if (check.status !== 'valid') throw new Error(JSON.stringify(check));
      expect(Buffer.from(check.proof.jkt).toString('base64url')).toBe(thumbprint);
      expect(check.proof).toMatchObject({ jti, iat });
    }
  );

  it.each([
    ['ES256', 'ES384'],
    ['ES384', 'ES256'],
  ] as const)('refuses %s with the public key of %s', async (alg, keyAlg) => {
    const { publicKey } = await generateKeyPair(keyAlg);
    const { token } = await proof({ alg, jwk: await exportJWK(publicKey) });
    expect(await verify(request(token))).toEqual({ status: 'invalid', reason: 'proof invalid' });
  });

  it('answers missing without a header', async () => {
    expect(await verify(new Request(TOKEN_URL, { method: 'POST' }))).toEqual({ status: 'missing' });
  });

  it('refuses a query or fragment in htu and refuses another path or host', async () => {
    expect(await verify(request((await proof({ htu: `${TOKEN_URL}?a=1` })).token))).toEqual({
      status: 'invalid',
      reason: 'htu',
    });
    expect(await verify(request((await proof({ htu: `${TOKEN_URL}#frag` })).token))).toEqual({
      status: 'invalid',
      reason: 'htu',
    });
    const other = await proof({ htu: 'https://uts.kiloapps.io/revoke' });
    expect(await verify(request(other.token))).toEqual({ status: 'invalid', reason: 'htu' });
    const host = await proof({ htu: 'https://evil.example.com/token' });
    expect(await verify(request(host.token))).toEqual({ status: 'invalid', reason: 'htu' });
  });

  it.each(['https://user@uts.kiloapps.io/token', 'https://user:pass@uts.kiloapps.io/token'])(
    'refuses userinfo in htu: %s',
    async htu => {
      expect(await verify(request((await proof({ htu })).token))).toEqual({
        status: 'invalid',
        reason: 'htu',
      });
    }
  );

  it('compares htu after RFC 3986 percent-encoding normalization', async () => {
    // `%74` is the unreserved `t`, so it names the token endpoint.
    const unreserved = await proof({ htu: 'https://uts.kiloapps.io/%74oken' });
    expect((await verify(request(unreserved.token))).status).toBe('valid');
    // Hex case of a reserved triplet does not matter, but the triplet stays encoded.
    const target = 'https://uts.kiloapps.io/a%2fb';
    const upper = await proof({ htu: 'https://uts.kiloapps.io/a%2Fb' });
    expect((await verify(request(upper.token), target)).status).toBe('valid');
    const decoded = await proof({ htu: 'https://uts.kiloapps.io/a/b' });
    expect(await verify(request(decoded.token), target)).toEqual({
      status: 'invalid',
      reason: 'htu',
    });
  });

  it.each([
    ['another method', { htm: 'GET' }, 'htm'],
    ['an iat over 60 seconds old', { iat: NOW - 61 }, 'iat'],
    ['an iat over 60 seconds ahead', { iat: NOW + 61 }, 'iat'],
    ['a short jti', { jti: 'short' }, 'proof invalid'],
    ['another typ', { typ: 'JWT' }, 'proof invalid'],
    ['a private key in the header', { privateMembers: true }, 'proof invalid'],
    ['a private P-384 key', { alg: 'ES384', privateMembers: true }, 'proof invalid'],
    ['an ES512 proof with P-521', { alg: 'ES512' }, 'proof invalid'],
    ['an unknown curve', { alg: 'ES384', jwk: { crv: 'unknown' } }, 'proof invalid'],
    ['a short P-384 x', { alg: 'ES384', jwk: { x: 'A'.repeat(63) } }, 'proof invalid'],
    ['a long P-384 y', { alg: 'ES384', jwk: { y: 'A'.repeat(65) } }, 'proof invalid'],
  ] satisfies [string, ProofOptions, string][])('refuses %s', async (_name, options, reason) => {
    expect(await verify(request((await proof(options)).token))).toEqual({
      status: 'invalid',
      reason,
    });
  });

  it('derives the iat window and replay lifetime from TOKEN_CLOCK_SKEW_SECONDS', async () => {
    vi.resetModules();
    vi.doMock('@kilocode/sts-contracts', async importOriginal => {
      const actual = await importOriginal<typeof StsContracts>();
      return { ...actual, TOKEN_CLOCK_SKEW_SECONDS: 42 };
    });
    try {
      const dpopModule = await import('../../src/oauth/dpop');
      expect(dpopModule.DPOP_REPLAY_LIFETIME_SECONDS).toBe(85);
      const verifyWithContracts = dpopModule.verifyDpopProof;
      const atEdge = await proof({ iat: NOW + 42 });
      expect(
        (await verifyWithContracts(request(atEdge.token), 'POST', TOKEN_URL, NOW)).status
      ).toBe('valid');
      for (const iat of [NOW - 43, NOW + 43]) {
        const { token } = await proof({ iat });
        expect(await verifyWithContracts(request(token), 'POST', TOKEN_URL, NOW)).toEqual({
          status: 'invalid',
          reason: 'iat',
        });
      }
    } finally {
      vi.doUnmock('@kilocode/sts-contracts');
      vi.resetModules();
    }
  });

  it('derives the direct proof replay expiry from TOKEN_CLOCK_SKEW_SECONDS', async () => {
    vi.resetModules();
    vi.doMock('@kilocode/sts-contracts', async importOriginal => {
      const actual = await importOriginal<typeof StsContracts>();
      return { ...actual, TOKEN_CLOCK_SKEW_SECONDS: 42 };
    });
    try {
      const [refreshModule, schema, { PgDialect }] = await Promise.all([
        import('../../src/grants/refresh-queries'),
        import('../../src/db/schema'),
        import('drizzle-orm/pg-core'),
      ]);
      const dialect = new PgDialect();
      const jkt = new Uint8Array(32).fill(7);
      const jti = 'dpop-proof-jti-0001';
      const iat = 1_700_000_000;
      const inserts: {
        table: unknown;
        values: { jkt: Buffer; jti: string; expiresAt: SQL };
        conflictTarget: unknown;
        returning: unknown;
      }[] = [];

      function fakeTx(rowsReturned: { jti: string }[]) {
        const tx = {
          insert(table: unknown) {
            const record = {
              table,
              values: undefined as never,
              conflictTarget: undefined as unknown,
              returning: undefined as unknown,
            };
            inserts.push(record);
            const builder = {
              values(values: typeof record.values) {
                record.values = values;
                return builder;
              },
              onConflictDoNothing(options: { target?: unknown }) {
                record.conflictTarget = options?.target;
                return builder;
              },
              returning(selection: unknown) {
                record.returning = selection;
                return Promise.resolve(rowsReturned);
              },
            };
            return builder;
          },
        };
        return tx as unknown as Parameters<typeof refreshModule.consumeProof>[0];
      }

      const inserted = await refreshModule.consumeProof(fakeTx([{ jti }]), { jkt, jti, iat });
      expect(inserted).toBe(true);

      const first = inserts[0]!;
      expect(first.table).toBe(schema.dpopProofs);
      expect(first.conflictTarget).toEqual([schema.dpopProofs.jkt, schema.dpopProofs.jti]);
      expect(first.returning).toEqual({ jti: schema.dpopProofs.jti });
      expect(first.values.jti).toBe(jti);
      expect(Buffer.isBuffer(first.values.jkt)).toBe(true);
      expect([...first.values.jkt]).toEqual([...jkt]);

      const compiled = dialect.sqlToQuery(first.values.expiresAt);
      expect(compiled.sql).toContain('greatest(to_timestamp(');
      expect(compiled.sql).toContain('now() +');
      expect(compiled.sql).toContain("interval '85 seconds'");
      expect(compiled.sql).not.toContain("interval '121 seconds'");
      expect(compiled.params).toEqual([iat]);

      const replayed = await refreshModule.consumeProof(fakeTx([]), { jkt, jti, iat });
      expect(replayed).toBe(false);
    } finally {
      vi.doUnmock('@kilocode/sts-contracts');
      vi.resetModules();
    }
  });

  it('refuses two headers, a tampered signature and a symmetric algorithm', async () => {
    const { token } = await proof();
    expect((await verify(request(token, token))).status).toBe('invalid');
    const [header, payload] = token.split('.');
    const forged = `${header}.${payload}.${Buffer.alloc(64).toString('base64url')}`;
    expect(await verify(request(forged))).toEqual({ status: 'invalid', reason: 'proof invalid' });
    const symmetric = await new SignJWT({
      jti: crypto.randomUUID(),
      htm: 'POST',
      htu: TOKEN_URL,
      iat: NOW,
    })
      .setProtectedHeader({ alg: 'HS256', typ: 'dpop+jwt' })
      .sign(new Uint8Array(32));
    expect(await verify(request(symmetric))).toEqual({
      status: 'invalid',
      reason: 'proof invalid',
    });
    expect((await verify(request('x'.repeat(5000)))).status).toBe('invalid');
  });

  it('logs a refused first-party proof by reason and path without the proof value', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const missing = await firstPartyProof(
        new Request(TOKEN_URL, { method: 'POST' }),
        TOKEN_URL,
        undefined
      );
      expect(missing).toBeInstanceOf(Response);
      const { token } = await proof({
        htu: 'https://uts.kiloapps.io/revoke',
        iat: Math.floor(Date.now() / 1000),
      });
      const invalid = await firstPartyProof(
        new Request(TOKEN_URL, { method: 'POST', headers: { DPoP: token } }),
        TOKEN_URL,
        undefined
      );
      expect(invalid).toBeInstanceOf(Response);
      expect(warn.mock.calls.map(call => JSON.parse(String(call[0])))).toEqual([
        { event: 'uts.dpop.refused', reason: 'missing', path: '/token' },
        { event: 'uts.dpop.refused', reason: 'htu', path: '/token' },
      ]);
      expect(warn.mock.calls.flat().join('\n')).not.toContain(token);
    } finally {
      warn.mockRestore();
    }
  });

  it('decodes a dpop_jkt parameter of 32 bytes only', () => {
    expect(jktOfParameter(Buffer.alloc(32, 1).toString('base64url'))).toEqual(Buffer.alloc(32, 1));
    expect(jktOfParameter('short')).toBeNull();
  });

  it('emits cnf.jkt and token_type DPoP when bindDpopAccessTokens is on, and Bearer when off', () => {
    const jktBytes = new Uint8Array(32).fill(9);
    const expectedJkt = Buffer.from(jktBytes).toString('base64url');
    const grantId = crypto.randomUUID();
    const minted = {
      subjectId: 'user-1',
      scopes: ['kilo-gateway:inference'],
      tokenIds: [crypto.randomUUID()],
      orgId: null,
      orgRole: null,
      authTime: new Date('2026-12-20T00:00:00Z'),
      amr: ['google'],
    };
    const now = 1_800_000_000;
    const baseConfig = {
      environment: 'production' as const,
      endpoints: { issuer: 'https://uts.kiloapps.io', jwksUri: 'https://uts.kiloapps.io/jwks' },
    };

    const unbound = accessTokenClaims(
      baseConfig as never,
      'kilo-cli',
      grantId,
      minted as never,
      now,
      Infinity,
      jktBytes
    );
    expect(unbound[0].cnf).toBeUndefined();
    expect(tokenResponseBody(unbound, ['tok-1'], null, now * 1000).token_type).toBe('Bearer');

    const bound = accessTokenClaims(
      { ...baseConfig, bindDpopAccessTokens: true } as never,
      'kilo-cli',
      grantId,
      minted as never,
      now,
      Infinity,
      jktBytes
    );
    expect(bound[0].cnf).toEqual({ jkt: expectedJkt });
    const dpopBody = tokenResponseBody(bound, ['tok-1'], null, now * 1000);
    expect(dpopBody.token_type).toBe('DPoP');
    expect(dpopBody.issued_tokens[0].token_type).toBe('DPoP');
  });

  it('enforces cnf.jkt + DPoP proof in checkAccountBearer so stolen bound CLI tokens cannot mint PATs', async () => {
    const signerPair = await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true });
    const signerPub = await exportJWK(signerPair.publicKey);
    const kid = `uts-token-00-${await calculateJwkThumbprint(signerPub)}`;
    const dpopPair = await generateKeyPair('ES256', { extractable: true });
    const dpopPub = await exportJWK(dpopPair.publicKey);
    const dpopJkt = await calculateJwkThumbprint(dpopPub);
    const now = 1_800_000_000;
    const issuer = 'https://uts.kiloapps.io';
    const token = await new SignJWT({
      iss: issuer,
      aud: 'uts',
      sub: 'user-1',
      client_id: 'kilo-cli',
      iat: now,
      exp: now + 600,
      jti: crypto.randomUUID(),
      sid: crypto.randomUUID(),
      scope: UTS_PATS_MANAGE_SCOPE,
      auth_time: now - 60,
      amr: ['google'],
      cnf: { jkt: dpopJkt },
      env: 'production',
    })
      .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt', kid })
      .sign(signerPair.privateKey);
    const keys = async (requestedKid: string) =>
      requestedKid === kid
        ? {
            status: 'found' as const,
            key: {
              kty: 'OKP' as const,
              crv: 'Ed25519' as const,
              x: signerPub.x!,
              kid,
              alg: 'EdDSA' as const,
              use: 'sig' as const,
            },
          }
        : { status: 'unknown' as const };
    const cfg = {
      environment: 'production' as const,
      endpoints: { issuer, jwksUri: `${issuer}/jwks` },
    } as never;

    // Presenting a cnf.jkt-bound token as Bearer (or without a DPoP proof) fails closed with a DPoP challenge.
    expect(
      await checkAccountBearer(`Bearer ${token}`, UTS_PATS_MANAGE_SCOPE, cfg, keys, now)
    ).toEqual({ status: 'invalid_dpop', reason: 'dpop_required' });

    // Presenting with Authorization: DPoP + valid DPoP proof (matching htm, htu, jkt, ath) succeeds.
    const ath = await computeDpopAth(token);
    const signedProof = async (jti: string) =>
      await new SignJWT({
        jti,
        htm: 'POST',
        htu: `${issuer}/pats`,
        iat: now,
        ath,
      })
        .setProtectedHeader({ alg: 'ES256', typ: 'dpop+jwt', jwk: dpopPub })
        .sign(dpopPair.privateKey);
    const dpopInput = (proof: string) => ({
      proof,
      method: 'POST',
      url: `${issuer}/pats`,
    });
    const seen = new Set<string>();
    const consumeDpopJti = vi.fn((jti: string, _iat: number, jkt?: string) => {
      const key = `${jkt}.${jti}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    const jti = `acct-dpop-${crypto.randomUUID()}`;
    const dpopProof = await signedProof(jti);
    expect(
      await checkAccountBearer(
        `DPoP ${token}`,
        UTS_PATS_MANAGE_SCOPE,
        cfg,
        keys,
        now,
        dpopInput(dpopProof),
        consumeDpopJti
      )
    ).toMatchObject({ status: 'ok', caller: { accountId: 'user-1' } });
    expect(consumeDpopJti).toHaveBeenCalledWith(jti, now, dpopJkt);

    // Replaying the exact same DPoP proof `jti` is rejected.
    expect(
      await checkAccountBearer(
        `DPoP ${token}`,
        UTS_PATS_MANAGE_SCOPE,
        cfg,
        keys,
        now,
        dpopInput(dpopProof),
        consumeDpopJti
      )
    ).toEqual({ status: 'invalid_dpop', reason: 'dpop_replayed' });

    // An unauthorized request does not consume its proof's `jti`.
    const unauthorizedProof = await signedProof(`acct-dpop-${crypto.randomUUID()}`);
    expect(
      await checkAccountBearer(
        `DPoP ${token}`,
        'uts:bot-keys.manage',
        cfg,
        keys,
        now,
        dpopInput(unauthorizedProof),
        consumeDpopJti
      )
    ).toEqual({ status: 'insufficient_scope' });
    expect(consumeDpopJti).toHaveBeenCalledTimes(2);
    expect(
      await checkAccountBearer(
        `DPoP ${token}`,
        UTS_PATS_MANAGE_SCOPE,
        cfg,
        keys,
        now,
        dpopInput(unauthorizedProof),
        consumeDpopJti
      )
    ).toMatchObject({ status: 'ok', caller: { accountId: 'user-1' } });
    expect(consumeDpopJti).toHaveBeenCalledTimes(3);

    // Missing or failing replay stores fail closed instead of accepting the proof.
    expect(
      await checkAccountBearer(
        `DPoP ${token}`,
        UTS_PATS_MANAGE_SCOPE,
        cfg,
        keys,
        now,
        dpopInput(await signedProof(`acct-dpop-${crypto.randomUUID()}`))
      )
    ).toEqual({ status: 'unavailable' });
    expect(
      await checkAccountBearer(
        `DPoP ${token}`,
        UTS_PATS_MANAGE_SCOPE,
        cfg,
        keys,
        now,
        dpopInput(await signedProof(`acct-dpop-${crypto.randomUUID()}`)),
        async () => {
          throw new Error('replay store unavailable');
        }
      )
    ).toEqual({ status: 'unavailable' });
  });
});
