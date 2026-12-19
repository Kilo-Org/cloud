import { env, SELF } from 'cloudflare:test';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { calculateJwkThumbprint, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { STS_ISSUERS, STS_USER_DATA_EXPORT_DISPATCH } from '@kilocode/sts-contracts';
import { USER_DATA_EXPORT_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import { INTERNAL_SERVICE_AUTHORIZATION_HEADER } from '@kilocode/worker-utils/internal-auth-observation';
import { signKiloToken } from '@kilocode/worker-utils/kilo-token';
import { signModernKiloToken } from '@kilocode/worker-utils/kilo-token-policy';
import { gunzipSync } from 'node:zlib';
import { uploadGzipStream } from '../src/gzip';
import { workerTestSecrets } from './sts-fixture';

const SERVICE_HEADER = INTERNAL_SERVICE_AUTHORIZATION_HEADER;

describe('user-data-export worker', () => {
  const { NEXTAUTH_SECRET: nextAuthSecret } = workerTestSecrets;
  let signingKey: CryptoKey;
  let kid: string;

  /** A Web STS service token for the dispatch route by default. */
  async function serviceToken(scope = STS_USER_DATA_EXPORT_DISPATCH.scope): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({
      iss: STS_ISSUERS.production,
      aud: STS_USER_DATA_EXPORT_DISPATCH.audience,
      sub: 'service:web',
      client_id: 'web',
      exp: now + 300,
      iat: now,
      jti: crypto.randomUUID(),
      scope,
      req: 'web',
      env: 'production',
    })
      .setProtectedHeader({ typ: 'at+jwt', kid, alg: 'EdDSA' })
      .sign(signingKey);
  }

  beforeAll(async () => {
    const pair = await generateKeyPair('EdDSA', { extractable: true });
    signingKey = pair.privateKey;
    const key = await exportJWK(pair.publicKey);
    kid = await calculateJwkThumbprint(key);
    const keySet = { keys: [{ ...key, kid, alg: 'EdDSA', use: 'sig' }] };
    vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = input instanceof Request ? input.url : String(input);
      if (url === `${STS_ISSUERS.production}/.well-known/jwks.json`) {
        return Response.json(keySet);
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
  });

  afterAll(() => {
    vi.restoreAllMocks();
  });

  async function userAssertion(options?: {
    audience?: string;
    expiresIn?: number;
    modern?: boolean;
  }) {
    const params = {
      userId: 'user-id',
      secret: nextAuthSecret,
      expiresInSeconds: options?.expiresIn ?? 300,
      audience: options?.audience ?? USER_DATA_EXPORT_AUDIENCE,
    };
    const result = options?.modern
      ? await signModernKiloToken({
          ...params,
          tokenPurpose: 'internal-service',
          credentialExchange: false,
        })
      : await signKiloToken({ ...params, pepper: null });
    return result.token;
  }

  async function expiredUserAssertion() {
    const result = await signKiloToken({
      userId: 'user-id',
      pepper: null,
      secret: nextAuthSecret,
      expiresInSeconds: -1,
      audience: USER_DATA_EXPORT_AUDIENCE,
    });
    return result.token;
  }

  it('keeps health public and rejects a missing or malformed service token', async () => {
    const health = await SELF.fetch('https://worker.local/health');
    expect(health.status).toBe(200);
    const denied = await SELF.fetch('https://worker.local/internal/exports/dispatch', {
      method: 'POST',
      body: '{}',
    });
    expect(denied.status).toBe(401);
    const malformed = await SELF.fetch('https://worker.local/internal/exports/dispatch', {
      method: 'POST',
      headers: { [SERVICE_HEADER]: 'Bearer wrong-token' },
      body: '{}',
    });
    expect(malformed.status).toBe(401);
  });

  it.each([false, true])(
    'requires the STS service token and user assertion (modern=%s)',
    async modern => {
      const assertion = await userAssertion({ modern });
      const service = await serviceToken();
      const missingAssertion = await SELF.fetch('https://worker.local/internal/exports/dispatch', {
        method: 'POST',
        headers: { [SERVICE_HEADER]: `Bearer ${service}` },
        body: '{}',
      });
      expect(missingAssertion.status).toBe(401);

      const missingServiceToken = await SELF.fetch(
        'https://worker.local/internal/exports/dispatch',
        {
          method: 'POST',
          headers: { authorization: `Bearer ${assertion}` },
          body: '{}',
        }
      );
      expect(missingServiceToken.status).toBe(401);

      const wrongScope = await SELF.fetch('https://worker.local/internal/exports/dispatch', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${assertion}`,
          [SERVICE_HEADER]: `Bearer ${await serviceToken('user-data-export:exports.download')}`,
        },
        body: '{}',
      });
      expect(wrongScope.status).toBe(403);

      const response = await SELF.fetch('https://worker.local/internal/exports/dispatch', {
        method: 'POST',
        headers: {
          authorization: `bearer ${assertion}`,
          [SERVICE_HEADER]: `Bearer ${service}`,
        },
        body: '{}',
      });

      expect(response.status).toBe(400);
    }
  );

  it('rejects assertions with the wrong audience, expiration, or lifetime', async () => {
    for (const assertion of [
      await userAssertion({ audience: 'other-service' }),
      await expiredUserAssertion(),
      await userAssertion({ expiresIn: 301 }),
    ]) {
      const response = await SELF.fetch('https://worker.local/internal/exports/dispatch', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${assertion}`,
          [SERVICE_HEADER]: `Bearer ${await serviceToken()}`,
        },
        body: '{}',
      });
      expect(response.status).toBe(401);
    }
  });

  it('rejects a chunked internal request body over 16 KiB', async () => {
    const response = await SELF.fetch('https://worker.local/internal/exports/dispatch', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${await userAssertion()}`,
        [SERVICE_HEADER]: `Bearer ${await serviceToken()}`,
      },
      body: 'x'.repeat(16_385),
    });

    expect(response.status).toBe(413);
  });

  it('stores a compact gzip object in R2', async () => {
    const key = `test/${crypto.randomUUID()}.jsonl.gz`;
    const payload = `${'{"source":"test","value":null}\n'.repeat(10_000)}`;
    const compressor = new CompressionStream('gzip');
    const upload = await env.EXPORT_BUCKET.createMultipartUpload(key, {
      httpMetadata: {
        contentType: 'application/gzip',
        contentDisposition: 'attachment; filename="kilo-data-export.jsonl.gz"',
      },
    });
    const parts = uploadGzipStream({
      stream: compressor.readable,
      partBytes: 5 * 1024 * 1024,
      uploadPart: (partNumber, value) => upload.uploadPart(partNumber, value),
    });
    const writer = compressor.writable.getWriter();
    await writer.write(new TextEncoder().encode(payload));
    await writer.close();

    const uploaded = await parts;
    const stored = await upload.complete(
      uploaded.map(part => ({ partNumber: part.partNumber, etag: part.etag }))
    );
    const object = await env.EXPORT_BUCKET.get(key);
    if (!object) throw new Error('Test gzip object was not stored');

    expect(stored?.size).toBeLessThan(payload.length);
    expect(object?.httpMetadata).toMatchObject({
      contentType: 'application/gzip',
      contentDisposition: 'attachment; filename="kilo-data-export.jsonl.gz"',
    });
    expect(gunzipSync(await object.arrayBuffer()).toString()).toBe(payload);
    await env.EXPORT_BUCKET.delete(key);
  });
});
