import type { User } from '@kilocode/db/schema';

/**
 * The client-visible projection of a user. This destructuring is the single
 * source of truth for both the runtime payload and the `ClientUser` type: the
 * omitted columns are `kilocode_users` fields that must never reach a browser —
 * the API-token and web-session peppers that bind credentials to the account,
 * and the App Store account token used to attribute store transactions.
 * `user_numeric_id` is an internal storage key, kept out so clients never
 * depend on it. This is a denylist, so every new secret or internal column on
 * `kilocode_users` must be added here.
 */
export function toClientUser(user: User) {
  const {
    api_token_pepper: _apiTokenPepper,
    web_session_pepper: _webSessionPepper,
    app_store_account_token: _appStoreAccountToken,
    user_numeric_id: _userNumericId,
    ...clientUser
  } = user;
  return clientUser;
}

export type ClientUser = ReturnType<typeof toClientUser>;
