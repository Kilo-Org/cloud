/**
 * The callback parameter that carries a sign-out's scope, and the value that marks one this
 * browser proved had no live server session (so no other browser is confirmed signed out).
 *
 * This lives outside `browser-sign-out`, a client module: a server page may read these two
 * strings, while importing them from the client module would only give the page client references.
 */
export const SIGN_OUT_SCOPE_PARAM = 'signout_scope';
export const LOCAL_SIGN_OUT_SCOPE = 'local';
