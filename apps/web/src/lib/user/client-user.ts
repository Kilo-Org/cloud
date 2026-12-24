import type { User } from '@kilocode/db/schema';

/**
 * `kilocode_users` columns excluded from the general client user: the API-token and
 * web-session peppers that bind credentials to the account, and the App Store
 * account token used to attribute store transactions. `user_numeric_id` is an
 * internal storage key. KFactory visibility comes from its own live check. This is a
 * denylist, so every new secret or internal column on `kilocode_users` must be
 * added here.
 */
export const CLIENT_USER_OMITTED_KEYS = [
  'api_token_pepper',
  'web_session_pepper',
  'app_store_account_token',
  'user_numeric_id',
  'can_access_factory',
] as const satisfies readonly (keyof User)[];

export type ClientUser = Omit<User, (typeof CLIENT_USER_OMITTED_KEYS)[number]>;

export function toClientUser(user: User): ClientUser {
  const clientUser = { ...user };
  for (const key of CLIENT_USER_OMITTED_KEYS) {
    delete clientUser[key];
  }
  return clientUser;
}
