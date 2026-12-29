import { generateKeyPair } from 'jose';
import { describe, expect, it } from 'vitest';
import { WaiterGate, handOff, newCallScope } from '../src/flight';
import { decodeJws, verifySignature } from '../src/jws';
import { JWKS_MAX_BODY_BYTES, JWKS_MAX_KEYS, httpJwksSource, importKeySet } from '../src/jwks';
import { createPatResolver, type PatRecord, type SharedPatCache } from '../src/pat';
import { signCompact } from './helpers';

describe('JWS header algorithm binding', () => {
  it('rejects a valid EdDSA signature when the header names another algorithm', async () => {
    const { privateKey, publicKey } = await generateKeyPair('EdDSA', { extractable: true });
    const compact = await signCompact(privateKey, { alg: 'EdDSA' }, { sub: 'user' });
    const decoded = decodeJws(compact);
    expect(decoded).not.toBeNull();
    if (decoded === null) return;
    expect(await verifySignature(publicKey, decoded)).toBe(true);
    expect(
      await verifySignature(publicKey, {
        ...decoded,
        header: { ...decoded.header, alg: 'ML-DSA-87' },
      })
    ).toBe(false);
    expect(
      await verifySignature(publicKey, { ...decoded, header: { ...decoded.header, alg: 'RS256' } })
    ).toBe(false);
  });
});

describe('JWKS bounds', () => {
  it('refuses a key set over the entry bound before importing any key', async () => {
    await expect(
      importKeySet({ keys: Array.from({ length: JWKS_MAX_KEYS + 1 }, () => ({})) }, 'sts')
    ).rejects.toThrow('bound');
  });

  it('stream-caps an oversized HTTP JWKS body before parsing', async () => {
    const source = httpJwksSource(
      'https://issuer.test',
      async () => new Response(JSON.stringify({ keys: 'x'.repeat(JWKS_MAX_BODY_BYTES + 1) }))
    );
    await expect(source(new AbortController().signal)).rejects.toThrow();
  });
});

describe('WaiterGate', () => {
  it('admits each scope once and refuses excess waiters', () => {
    const gate = new WaiterGate(2);
    const a = newCallScope();
    const b = newCallScope();
    const c = newCallScope();
    expect(gate.acquire(a)).toBe(true);
    expect(gate.acquire(a)).toBe(true);
    expect(gate.acquire(b)).toBe(true);
    expect(gate.acquire(c)).toBe(false);
    gate.release(a);
    expect(gate.acquire(c)).toBe(true);
  });

  it('holds no slot without a limit, so a cancelled request leaves nothing behind', () => {
    const gate = new WaiterGate(Infinity);
    for (let i = 0; i < 300; i++) expect(gate.acquire(newCallScope())).toBe(true);
    expect(gate.active).toBe(0);
  });
});

describe('PAT shared-cache issuer scoping', () => {
  it('keys shared entries by issuer and environment, so another issuer misses', async () => {
    const entries = new Map<string, string>();
    const sharedCache: SharedPatCache = {
      get: async key => entries.get(key) ?? null,
      put: async (key, value) => {
        entries.set(key, value);
      },
    };
    const record: PatRecord = {
      patId: 'pat-1',
      subject: 'user-1',
      audience: 'session-ingest',
      scope: 'session-ingest:events.write',
      org: null,
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    };
    let lookups = 0;
    const make = (issuer: string) =>
      createPatResolver({
        lookup: async () => {
          lookups += 1;
          return { status: 'found', record };
        },
        workload: 'session-ingest',
        issuer,
        environment: 'production',
        sharedCache,
        cacheKeys: async () => ({ current: { version: 'v1', secret: 'test-secret' } }),
      });
    const background: Promise<unknown>[] = [];
    const waitUntil = (promise: Promise<unknown>) => {
      background.push(promise);
    };
    const run = async (issuer: string, hash: string) => {
      const scope = newCallScope();
      try {
        return await make(issuer).resolve(
          hash,
          { clientAddress: '203.0.113.7', waitUntil, scope },
          null
        );
      } finally {
        handOff(scope, waitUntil);
      }
    };
    const hash = 'a'.repeat(64);
    const first = await run('https://uts.example.test', hash);
    await Promise.all(background.splice(0));
    expect(first.status).toBe('found');
    expect([...entries.keys()][0]).toContain(':https%3A%2F%2Futs.example.test:production:');
    const second = await run('https://other.example.test', hash);
    expect(second.status).toBe('found');
    // A different issuer shares neither the address nor the HMAC domain: it looked up again.
    expect(lookups).toBe(2);
  });
});
