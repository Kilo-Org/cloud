import type * as InternalServiceTokenAudiences from '@kilocode/worker-utils/internal-service-token-audiences';
import { describe, expect, it, vi } from 'vitest';
import {
  generateControlToken,
  generateInternalServiceToken,
  generateTriageToken,
} from './token.js';

const secret = 'test-secret-at-least-thirty-two-characters';
const user = { id: 'user-1', api_token_pepper: 'current-pepper' };

function decodeJwt(token: string): Record<string, unknown> {
  const payload = token.split('.')[1];
  if (!payload) throw new Error('JWT payload missing');
  return JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/'))) as Record<string, unknown>;
}

describe('security analysis token issuance', () => {
  it('mints a modern audience-bound session assertion without a pepper claim', async () => {
    const session = decodeJwt(await generateInternalServiceToken(user.id, secret));

    expect(session).toMatchObject({
      aud: 'session-ingest',
      tokenPurpose: 'internal-service',
      credentialExchange: false,
    });
    expect(session).not.toHaveProperty('apiTokenPepper');
    expect(session).not.toHaveProperty('env');
    expect(Number(session.exp) - Number(session.iat)).toBe(3600);
  });

  it('mints isolated modern control, triage, and session assertions', async () => {
    const [control, triage, session] = await Promise.all([
      generateControlToken(user, secret, 'production'),
      generateTriageToken(user, secret, 'production'),
      generateInternalServiceToken(user.id, secret),
    ]);

    expect(decodeJwt(control)).toMatchObject({
      aud: 'cloud-agent-next',
      createdOnPlatform: 'security-agent',
      tokenPurpose: 'internal-service',
      credentialExchange: false,
      env: 'production',
      apiTokenPepper: user.api_token_pepper,
      runtimeAdmission: {
        source: 'automation',
        authorizationUserId: user.id,
        authorizationPepper: user.api_token_pepper,
      },
    });
    expect(decodeJwt(control)).not.toHaveProperty('organizationId');
    expect(decodeJwt(triage)).toMatchObject({
      aud: 'kilo-gateway',
      createdOnPlatform: 'security-agent',
      tokenPurpose: 'internal-service',
      credentialExchange: false,
      env: 'production',
      apiTokenPepper: user.api_token_pepper,
    });
    expect(decodeJwt(triage)).not.toHaveProperty('runtimeAdmission');
    expect(decodeJwt(session)).toMatchObject({
      aud: 'session-ingest',
      tokenPurpose: 'internal-service',
      credentialExchange: false,
    });
    expect(decodeJwt(session)).not.toHaveProperty('env');
    expect(decodeJwt(session)).not.toHaveProperty('apiTokenPepper');
  });

  it('derives the session-ingest lifetime from the canonical audience ceiling', async () => {
    vi.resetModules();
    vi.doMock('@kilocode/worker-utils/internal-service-token-audiences', async importOriginal => ({
      ...(await importOriginal<typeof InternalServiceTokenAudiences>()),
      SESSION_INGEST_ASSERTION_MAX_LIFETIME_SECONDS: 1800,
    }));
    try {
      const { generateInternalServiceToken: mint } = await import('./token.js');
      const session = decodeJwt(await mint(user.id, secret));

      expect(session).toMatchObject({ aud: 'session-ingest' });
      expect(Number(session.exp) - Number(session.iat)).toBe(1800);
    } finally {
      vi.doUnmock('@kilocode/worker-utils/internal-service-token-audiences');
      vi.resetModules();
    }
  });

  it('includes only the requested organization in modern control assertions', async () => {
    const organizationId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const control = await generateControlToken(user, secret, 'production', organizationId);

    expect(decodeJwt(control)).toMatchObject({ organizationId });
  });

  it('includes only the requested organization in modern triage assertions', async () => {
    const organizationId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const triage = await generateTriageToken(user, secret, 'production', organizationId);

    expect(decodeJwt(triage)).toMatchObject({
      aud: 'kilo-gateway',
      organizationId,
    });
  });
});
