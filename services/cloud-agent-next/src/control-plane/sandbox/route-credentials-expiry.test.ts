import { describe, expect, it } from 'vitest';
import jwt from 'jsonwebtoken';
import type { SessionCredentialGrant } from '../../sandbox-control/session-credentials.js';
import type { Platform } from './platform.js';
import { routeRuntimeProxyExpired } from './route-credentials.js';

const secret = 'test-secret';
const sessionId = 'workspace_expiry';

function platform(env: Record<string, unknown>): Platform {
  return { env: () => env as never, waitUntil() {} } as unknown as Platform;
}

function grantWithHandle(handle: string): SessionCredentialGrant {
  return {
    kilo: {
      runtimeProxy: {
        members: [{ sessionId, kiloSessionId: 'kilo_expiry', handle }],
      },
    },
  } as unknown as SessionCredentialGrant;
}

function workerHandle(expiresAt: number): string {
  return jwt.sign(
    {
      aud: 'cloud-agent-next:runtime-credential-proxy',
      grantId: '11111111-1111-4111-8111-111111111111',
      authorizationId: '22222222-2222-4222-8222-222222222222',
      sessionId,
      kiloSessionId: 'kilo_expiry',
      userId: 'user_expiry',
      nonce: 'a'.repeat(43),
      iat: Math.max(1, expiresAt - 120),
      exp: expiresAt,
    },
    secret,
    { algorithm: 'HS256' }
  );
}

describe('route runtime proxy expiry', () => {
  it('treats a Worker-signed handle as expired when the deployment issuer selector is invalid', async () => {
    const now = Math.floor(Date.now() / 1000);
    const expired = workerHandle(now - 1);
    await expect(
      routeRuntimeProxyExpired(
        platform({ NEXTAUTH_SECRET: secret, RUNTIME_HANDLE_ISSUER: 'invalid' }),
        grantWithHandle(expired),
        sessionId,
        false
      )
    ).resolves.toBe(true);
  });

  it('treats a UTS-shaped handle as expired under a legacy deployment', async () => {
    const now = Math.floor(Date.now() / 1000);
    const header = Buffer.from(
      JSON.stringify({ typ: 'uts-runtime-handle', alg: 'UTS-opaque' })
    ).toString('base64url');
    const payload = Buffer.from(JSON.stringify({ exp: now - 1 })).toString('base64url');
    const handle = `${header}.${payload}.fixture`;
    await expect(
      routeRuntimeProxyExpired(
        platform({ NEXTAUTH_SECRET: secret, RUNTIME_HANDLE_ISSUER: 'legacy' }),
        grantWithHandle(handle),
        sessionId,
        false
      )
    ).resolves.toBe(true);
  });

  it('does not treat an unreadable handle under a valid issuer as expired', async () => {
    await expect(
      routeRuntimeProxyExpired(
        platform({ NEXTAUTH_SECRET: secret, RUNTIME_HANDLE_ISSUER: 'legacy' }),
        grantWithHandle('not-a-handle'),
        sessionId,
        false
      )
    ).resolves.toBe(false);
  });
});
