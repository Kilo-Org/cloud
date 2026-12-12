import crypto from 'node:crypto';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import { createSignedToken, verifySignedToken, verifySignedTokenDetailed } from './signed-token';

const ENV_SIGNER = '  synthetic-signed-token-secret  ';
const originalEnv = process.env;

const NOW = new Date('2026-03-01T12:00:00.000Z');
const NOW_SECONDS = Math.floor(NOW.getTime() / 1000);
const TTL_SECONDS = 600;

type TestPayload = { subject: string };

function parsePayload(raw: Record<string, unknown>): TestPayload | null {
  return typeof raw.subject === 'string' ? { subject: raw.subject } : null;
}

const options = { ttlSeconds: TTL_SECONDS, parse: parsePayload };

function encode(payload: Record<string, unknown> | string): string {
  return Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload)).toString(
    'base64url'
  );
}

function sign(encoded: string, secret = ENV_SIGNER): string {
  return `${encoded}.${crypto.createHmac('sha256', secret).update(encoded).digest('base64url')}`;
}

function decodePayload(token: string): Record<string, unknown> {
  const encoded = token.slice(0, token.indexOf('.'));
  return JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as Record<string, unknown>;
}

beforeEach(() => {
  process.env = { ...originalEnv, NEXTAUTH_SECRET: ENV_SIGNER };
  jest.useFakeTimers({ now: NOW });
});

afterEach(() => {
  process.env = originalEnv;
  jest.useRealTimers();
});

describe('createSignedToken', () => {
  it('stamps the issued-at second and a random nonce on the payload', async () => {
    const token = await createSignedToken({ subject: 'synthetic' });
    const payload = decodePayload(token);

    expect(payload.subject).toBe('synthetic');
    expect(payload.iat).toBe(NOW_SECONDS);
    expect(typeof payload.nonce).toBe('string');
    expect((payload.nonce as string).length).toBeGreaterThan(0);
  });

  it('keeps the environment signer’s exact wire bytes on the unset arm', async () => {
    const payload = { subject: 'synthetic' };
    const token = await createSignedToken(payload);
    const body = { ...payload, iat: NOW_SECONDS, nonce: decodePayload(token).nonce };
    expect(token).toBe(sign(encode(body)));
  });

  it('uses the selected signer and does not accept an environment token when the read fails', async () => {
    const previousRead = globalThis.__kilocodeServerSecretRead;
    const payload = { subject: 'synthetic' };
    const raw = encode({ ...payload, iat: NOW_SECONDS, nonce: 'synthetic-nonce' });
    const fromEnv = sign(raw);
    const selected = 'synthetic-selected-secret';
    const missing = new Error('Selected signer is missing');
    try {
      installServerSecretRead(async name => {
        expect(name).toBe('NEXTAUTH_SECRET');
        return selected;
      });
      const minted = await createSignedToken(payload);
      const body = { ...payload, iat: NOW_SECONDS, nonce: decodePayload(minted).nonce };
      expect(minted).toBe(sign(encode(body), selected));
      await expect(verifySignedToken(minted, options)).resolves.toEqual(payload);
      await expect(verifySignedToken(fromEnv, options)).resolves.toBeNull();

      installServerSecretRead(async () => {
        throw missing;
      });
      await expect(createSignedToken(payload)).rejects.toThrow(
        /^The Web token signer is not configured$/
      );
      await expect(verifySignedTokenDetailed(fromEnv, options)).resolves.toEqual({
        status: 'invalid',
        reason: 'signature_invalid',
      });
    } finally {
      globalThis.__kilocodeServerSecretRead = previousRead;
    }
  });

  it('rejects an empty selected signer for minting and verification', async () => {
    const previousRead = globalThis.__kilocodeServerSecretRead;
    const payload = { subject: 'synthetic' };
    const raw = encode({ ...payload, iat: NOW_SECONDS, nonce: 'synthetic-nonce' });
    installServerSecretRead(Object.assign(async () => '', { fromSts: () => true }));
    try {
      await expect(createSignedToken(payload)).rejects.toMatchObject({
        name: 'SecretUnavailableError',
        reason: 'missing',
        retryable: false,
      });
      await expect(verifySignedTokenDetailed(sign(raw, ''), options)).resolves.toEqual({
        status: 'invalid',
        reason: 'signature_invalid',
      });
      await expect(verifySignedToken(sign(raw), options)).resolves.toBeNull();
    } finally {
      globalThis.__kilocodeServerSecretRead = previousRead;
    }
  });

  it('gives two tokens for the same payload different nonces', async () => {
    const first = decodePayload(await createSignedToken({ subject: 'synthetic' }));
    const second = decodePayload(await createSignedToken({ subject: 'synthetic' }));

    expect(first.nonce).not.toBe(second.nonce);
  });
});

describe('verifySignedToken', () => {
  it('round-trips the payload it was given', async () => {
    const token = await createSignedToken({ subject: 'synthetic' });

    expect(await verifySignedTokenDetailed(token, options)).toEqual({
      status: 'valid',
      value: { subject: 'synthetic' },
    });
    expect(await verifySignedToken(token, options)).toEqual({ subject: 'synthetic' });
  });

  it('accepts a token at the TTL boundary and rejects it one second later', async () => {
    const token = await createSignedToken({ subject: 'synthetic' });

    jest.setSystemTime(new Date(NOW.getTime() + TTL_SECONDS * 1000));
    expect(await verifySignedTokenDetailed(token, options)).toEqual({
      status: 'valid',
      value: { subject: 'synthetic' },
    });

    jest.setSystemTime(new Date(NOW.getTime() + (TTL_SECONDS + 1) * 1000));
    expect(await verifySignedTokenDetailed(token, options)).toEqual({
      status: 'invalid',
      reason: 'token_expired',
    });
    expect(await verifySignedToken(token, options)).toBeNull();
  });

  it('rejects a token issued in the future', async () => {
    const token = sign(
      encode({ subject: 'synthetic', iat: NOW_SECONDS + 1, nonce: 'synthetic-nonce' })
    );

    expect(await verifySignedTokenDetailed(token, options)).toEqual({
      status: 'invalid',
      reason: 'token_from_future',
    });
    expect(await verifySignedToken(token, options)).toBeNull();
  });

  it('rejects a tampered payload, a tampered signature, and a foreign secret', async () => {
    const token = await createSignedToken({ subject: 'synthetic' });
    const [encodedPayload, signature] = token.split('.') as [string, string];

    const tamperedPayload = encode({
      subject: 'attacker',
      iat: NOW_SECONDS,
      nonce: 'synthetic-nonce',
    });
    expect(await verifySignedTokenDetailed(`${tamperedPayload}.${signature}`, options)).toEqual({
      status: 'invalid',
      reason: 'signature_invalid',
    });

    expect(
      await verifySignedTokenDetailed(
        `${encodedPayload}.${signature.slice(0, -1)}${signature.endsWith('A') ? 'B' : 'A'}`,
        options
      )
    ).toEqual({ status: 'invalid', reason: 'signature_invalid' });

    expect(
      await verifySignedTokenDetailed(sign(encodedPayload, 'different-synthetic-secret'), options)
    ).toEqual({ status: 'invalid', reason: 'signature_invalid' });
  });

  it('classifies a missing or malformed token', async () => {
    expect(await verifySignedTokenDetailed(null, options)).toEqual({
      status: 'invalid',
      reason: 'token_missing',
    });
    expect(await verifySignedTokenDetailed('', options)).toEqual({
      status: 'invalid',
      reason: 'token_missing',
    });
    expect(await verifySignedTokenDetailed('not-a-signed-token', options)).toEqual({
      status: 'invalid',
      reason: 'token_malformed',
    });
  });

  it.each([
    ['a payload the parser rejects', { iat: NOW_SECONDS, nonce: 'synthetic-nonce' }],
    ['a missing issued-at second', { subject: 'synthetic', nonce: 'synthetic-nonce' }],
    ['a missing nonce', { subject: 'synthetic', iat: NOW_SECONDS }],
    ['an empty nonce', { subject: 'synthetic', iat: NOW_SECONDS, nonce: '' }],
    ['a payload that is not JSON', 'not-json'],
  ])('classifies %s as payload_invalid', async (_label, payload) => {
    const token = sign(encode(payload as Record<string, unknown> | string));

    expect(await verifySignedTokenDetailed(token, options)).toEqual({
      status: 'invalid',
      reason: 'payload_invalid',
    });
  });
});
