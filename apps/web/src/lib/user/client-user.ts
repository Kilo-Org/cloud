import type { User } from '@kilocode/db/schema';

/**
 * `kilocode_users` columns excluded from the general client user: the API-token and
 * web-session peppers that bind credentials to the account, and the App Store
 * account token used to attribute store transactions. `user_numeric_id` is an
 * internal storage key. Factory visibility comes from its own live check. This is a
 * denylist, so every new secret or internal column on `kilocode_users` must be
 * added here.
 */
export type ClientUser = Omit<
  User,
  | 'api_token_pepper'
  | 'web_session_pepper'
  | 'app_store_account_token'
  | 'user_numeric_id'
  | 'can_access_factory'
>;

export function toClientUser(user: User): ClientUser {
  const {
    api_token_pepper: _apiTokenPepper,
    web_session_pepper: _webSessionPepper,
    app_store_account_token: _appStoreAccountToken,
    user_numeric_id: _userNumericId,
    can_access_factory: _canAccessFactory,
    ...clientUser
  } = user;
  return clientUser;
}
