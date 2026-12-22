import { beforeEach, describe, expect, test } from '@jest/globals';
import { ProtectedResourceMetadataSchema, utsScopeEntry } from '@kilocode/uts-contracts';
import { KILO_API_UTS_SCOPES } from '@kilocode/web-shared/lib/user/kilo-api-bearer';

const mockVerifierState = jest.fn();

jest.mock('@kilocode/web-shared/lib/user/kilo-api-uts-transport', () => ({
  kiloApiUserVerifier: () => mockVerifierState(),
}));

import { GET } from './route';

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
    const scopes = metadata.scopes_supported ?? [];
    expect(scopes).toEqual(expectedScopes);
    for (const scope of scopes) {
      const entry = utsScopeEntry(scope);
      expect(entry?.issuance).toBe('grant');
      expect(entry?.allowedClients.length).toBeGreaterThan(0);
    }

    expect(scopes).not.toContain(KILO_API_UTS_SCOPES.codeReviewsDispatch);
    expect(scopes).not.toContain(KILO_API_UTS_SCOPES.usageAnalyticsSelfRead);
  });

  test('returns 404 without storing when the verifier is not configured', async () => {
    mockVerifierState.mockReturnValue({
      status: 'unconfigured',
      reason: 'fixture configuration',
    });

    const response = await GET();

    expect(response.status).toBe(404);
    expect(response.headers.get('cache-control')).toBe('no-store');
    await expect(response.json()).resolves.toEqual({ error: 'not_found' });
  });
});
