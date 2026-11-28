process.env.NEXTAUTH_SECRET ||= 'test-nextauth-secret';

import { beforeEach, describe, expect, test, jest } from '@jest/globals';
import { GOOGLE_CAPABILITY } from '@/lib/integrations/google/capabilities';

const VALID_REDIRECT_URI = 'http://localhost:3000/api/integrations/google/callback';

describe('google OAuth config hardening', () => {
  beforeEach(() => {
    jest.resetModules();

    process.env.PORT = '3000';
    process.env.GOOGLE_WORKSPACE_OAUTH_CLIENT_ID = 'test-google-workspace-client-id';
    process.env.GOOGLE_WORKSPACE_OAUTH_CLIENT_SECRET = 'test-google-workspace-client-secret';
    process.env.GOOGLE_WORKSPACE_OAUTH_REDIRECT_URI = VALID_REDIRECT_URI;
  });

  test('smoke: generated OAuth URL uses the configured redirect URI', async () => {
    const { buildGoogleOAuthUrl } = await import('@/lib/integrations/google-service');

    const oauthUrl = await buildGoogleOAuthUrl('state-123', [GOOGLE_CAPABILITY.CALENDAR_READ]);
    const redirectUri = new URL(oauthUrl).searchParams.get('redirect_uri');

    expect(redirectUri).toBe(VALID_REDIRECT_URI);
  });

  test('builds no consent URL while the client secret is not configured', async () => {
    process.env.GOOGLE_WORKSPACE_OAUTH_CLIENT_SECRET = '';
    const { buildGoogleOAuthUrl } = await import('@/lib/integrations/google-service');

    await expect(
      buildGoogleOAuthUrl('state-123', [GOOGLE_CAPABILITY.CALENDAR_READ])
    ).rejects.toThrow('Google Workspace OAuth credentials are not configured');
  });
});
