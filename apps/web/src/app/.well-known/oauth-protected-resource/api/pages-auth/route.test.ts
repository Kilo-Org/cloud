import { beforeEach, describe, expect, test } from '@jest/globals';
import { ProtectedResourceMetadataSchema } from '@kilocode/uts-contracts';

// Like the /api/internal document, this resource omits the optional `resource_name` member.
const ServedSchema = ProtectedResourceMetadataSchema.omit({ resource_name: true });

const mockWebStsDeployment = jest.fn();

jest.mock('@/lib/internal-api-auth', () => ({
  webStsDeployment: () => mockWebStsDeployment(),
  verifyServiceToken: jest.fn(),
}));

import { GET } from './route';

const ORIGIN = 'https://app.kilo.ai';
const ISSUER = 'https://sts.kilo.ai';

describe('GET /.well-known/oauth-protected-resource/api/pages-auth', () => {
  beforeEach(() => {
    mockWebStsDeployment.mockReset();
    mockWebStsDeployment.mockResolvedValue({
      environment: 'production',
      issuer: ISSUER,
      origin: ORIGIN,
    });
  });

  test('returns RFC 9728 metadata for /api/pages-auth and both of its scopes', async () => {
    const response = await GET();

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(response.headers.get('cache-control')).toBe('no-store');

    const metadata = ServedSchema.parse(await response.json());
    expect(metadata).toEqual({
      resource: `${ORIGIN}/api/pages-auth`,
      authorization_servers: [ISSUER],
      bearer_methods_supported: ['header'],
      scopes_supported: ['web:pages-auth.exchange', 'web:pages-auth.organization-members.read'],
    });
  });

  test('returns 404 without storing when STS is not configured', async () => {
    mockWebStsDeployment.mockResolvedValue(null);

    const response = await GET();

    expect(response.status).toBe(404);
    expect(response.headers.get('cache-control')).toBe('no-store');
  });
});
