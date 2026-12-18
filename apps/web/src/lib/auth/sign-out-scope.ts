/**
 * The callback parameter that carries a sign-out's scope, and the value that marks one this
 * browser proved had no live server session (so no other browser is confirmed signed out).
 *
 * This lives outside `browser-sign-out`, a client module: a server page may read these two
 * strings, while importing them from the client module would only give the page client references.
 */
export const SIGN_OUT_SCOPE_PARAM = 'signout_scope';
export const LOCAL_SIGN_OUT_SCOPE = 'local';

/**
 * The `Clear-Site-Data` value of a confirmed sign-out: the HTTP cache only, so the browser shows
 * no page it cached for the signed-out account. Never `"storage"`, which would also drop the
 * preferences the app keeps in `localStorage`, and never `"cookies"`: each sign-out expires
 * exactly its own cookies, and clearing every cookie would also end a newer tab's sign-in.
 */
export const SIGN_OUT_CLEAR_SITE_DATA = '"cache"';
