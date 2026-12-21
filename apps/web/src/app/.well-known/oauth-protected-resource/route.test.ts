import { beforeEach, describe, expect, test } from '@jest/globals';
import { ProtectedResourceMetadataSchema, utsScopeEntry } from '@kilocode/uts-contracts';
import { KILO_API_UTS_SCOPES } from '@kilocode/web-shared/lib/user/kilo-api-bearer';

const mockVerifierState = jest.fn();

jest.mock('@kilocode/web-shared/lib/user/kilo-api-uts-transport', () => ({
  kiloApiUserVerifier: () => mockVerifierState(),
}));

import { GET, OPTIONS } from './route';

const RESOURCE = 'https://app.kilo.ai';
const ISSUER = 'https://uts.kilo.ai';

describe('GET /.well-known/oauth-protected-resource', () => {
  beforeEach(() => {
    mockVerifierState.mockReset();
    mockVerifierState.mockReturnValue({
      status: 'ready',
      resource: RESOURCE,
      issuer: ISSUER,
    });
  });

  test('returns RFC 9728 metadata with only grantable kilo-api scopes', async () => {
    const response = await GET();

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(response.headers.get('cache-control')).toBe('public, max-age=300');
    expect(response.headers.get('access-control-allow-origin')).toBe('*');
    expect(response.headers.get('cross-origin-resource-policy')).toBe('cross-origin');
    expect(response.headers.get('access-control-allow-credentials')).toBeNull();

    const body: unknown = await response.json();
    const metadata = ProtectedResourceMetadataSchema.parse(body);
    expect(metadata).toMatchObject({
      resource: RESOURCE,
      authorization_servers: [ISSUER],
      bearer_methods_supported: ['header'],
      resource_name: 'Kilo API',
    });

    const expectedScopes = Object.values(KILO_API_UTS_SCOPES).filter(
      scope => utsScopeEntry(scope)?.issuance === 'grant'
    );
    expect(metadata.scopes_supported).toEqual(expectedScopes);
    for (const scope of metadata.scopes_supported) {
      const entry = utsScopeEntry(scope);
      expect(entry?.issuance).toBe('grant');
      expect(entry?.allowedClients.length).toBeGreaterThan(0);
    }

    expect(metadata.scopes_supported).not.toContain(KILO_API_UTS_SCOPES.codeReviewsDispatch);
    expect(metadata.scopes_supported).not.toContain(KILO_API_UTS_SCOPES.usageAnalyticsSelfRead);
  });

  test('returns 404 without storing when the verifier is not configured', async () => {
    mockVerifierState.mockReturnValue({
      status: 'unconfigured',
      reason: 'fixture configuration',
    });

    const response = await GET();

    expect(response.status).toBe(404);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('access-control-allow-origin')).toBe('*');
    expect(response.headers.get('cross-origin-resource-policy')).toBe('cross-origin');
    await expect(response.json()).resolves.toEqual({ error: 'not_found' });
  });

  test('answers CORS preflight with 204 and no-store caching', async () => {
    const response = OPTIONS();

    expect(response.status).toBe(204);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('access-control-allow-origin')).toBe('*');
    expect(response.headers.get('access-control-allow-methods')).toBe('GET, OPTIONS');
    expect(response.headers.get('access-control-allow-headers')).toBe('Accept');
    expect(response.headers.get('access-control-max-age')).toBe('86400');
    expect(response.headers.get('cross-origin-resource-policy')).toBe('cross-origin');
    await expect(response.text()).resolves.toBe('');
  });
});
