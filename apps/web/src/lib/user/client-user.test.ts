import { describe, expect, it } from '@jest/globals';
import { defineTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { toClientUser } from './client-user';

describe('toClientUser', () => {
  it('drops credentials, internal identifiers and KFactory authorization state', () => {
    const user = defineTestUser({
      api_token_pepper: 'api-pepper',
      web_session_pepper: 'web-pepper',
      app_store_account_token: crypto.randomUUID(),
      user_numeric_id: 42,
      is_admin: true,
      can_access_factory: true,
    });

    const clientUser = toClientUser(user);

    expect(clientUser).not.toHaveProperty('api_token_pepper');
    expect(clientUser).not.toHaveProperty('web_session_pepper');
    expect(clientUser).not.toHaveProperty('app_store_account_token');
    expect(clientUser).not.toHaveProperty('user_numeric_id');
    expect(clientUser).not.toHaveProperty('can_access_factory');
    expect(clientUser.id).toBe(user.id);
    expect(clientUser.google_user_email).toBe(user.google_user_email);
  });

  it('keeps the remaining user columns', () => {
    const user = defineTestUser({ is_admin: true, kiloclaw_early_access: true });

    expect(toClientUser(user)).toEqual(
      expect.objectContaining({ is_admin: true, kiloclaw_early_access: true })
    );
    expect(Object.keys(toClientUser(user))).toHaveLength(Object.keys(user).length - 5);
  });
});
