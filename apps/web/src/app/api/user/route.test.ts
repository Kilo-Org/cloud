import type { CloudAgentAuthority } from '@kilocode/worker-utils/cloud-agent-authority';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { defineTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { GET } from './route';

jest.mock('@kilocode/web-shared/lib/user/server');

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);

describe('GET /api/user', () => {
  it('returns the signed-in user without credential or token columns', async () => {
    const appStoreAccountToken = crypto.randomUUID();
    const user = defineTestUser({
      api_token_pepper: 'api-user-route-api-pepper',
      web_session_pepper: 'api-user-route-web-pepper',
      app_store_account_token: appStoreAccountToken,
    });
    mockedGetUserFromAuth.mockResolvedValue({ user, authFailedResponse: null });

    const response = await GET();
    const body: unknown = await response.json();

    expect(response.status).toBe(200);
    expect(body).toEqual(
      expect.objectContaining({ id: user.id, google_user_email: user.google_user_email })
    );
    expect(body).not.toHaveProperty('api_token_pepper');
    expect(body).not.toHaveProperty('web_session_pepper');
    expect(body).not.toHaveProperty('app_store_account_token');
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain('api-user-route-api-pepper');
    expect(serialized).not.toContain('api-user-route-web-pepper');
    expect(serialized).not.toContain(appStoreAccountToken);
  });

  it('resolves the canonical /api/user snapshot on the primary profile path', async () => {
    const user = defineTestUser({ id: '00000000-0000-4000-8000-000000000001' });
    mockedGetUserFromAuth.mockResolvedValue({ user, authFailedResponse: null });

    await GET();

    expect(mockedGetUserFromAuth).toHaveBeenCalledWith({
      adminOnly: false,
      requestPathname: '/api/user',
    });
  });

  it('returns the delegated cloud agent authority shape', async () => {
    const user = defineTestUser({ id: '00000000-0000-4000-8000-000000000002' });
    const cloudAgentAuthority: CloudAgentAuthority = {
      version: 1,
      ownerId: user.id,
      parentSessionId: 'workspace_fixture-parent',
      organizationId: null,
      authorizationId: '00000000-0000-4000-8000-000000000003',
      expiresAt: 1_900_000_000,
    };
    mockedGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
      cloudAgentAuthority,
    });

    const response = await GET();
    const body: unknown = await response.json();

    expect(response.status).toBe(200);
    expect(body).toEqual({ id: user.id, cloudAgentAuthority });
    expect(body).not.toHaveProperty('google_user_email');
  });
});
