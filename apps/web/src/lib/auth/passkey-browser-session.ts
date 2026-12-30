export const PASSKEY_WEB_SIGN_IN_HEADER = 'x-kilo-web-passkey-sign-in';
export const PASSKEY_BROWSER_SESSION_CURRENT = 'browser_session_current';
export const PASSKEY_BROWSER_SESSION_READY = 'browser_session_ready';
export const PASSKEY_BROWSER_SESSION_SIGNED_IN = 'browser_session_signed_in';

export const PASSKEY_BROWSER_SESSION_STATUS = {
  different_browser_account: 409,
  browser_session_ended: 409,
  browser_session_refused: 403,
  browser_session_unavailable: 503,
} as const;

export type PasskeyBrowserSessionError = keyof typeof PASSKEY_BROWSER_SESSION_STATUS;

export const PASSKEY_BROWSER_SESSION_RECEIPT_PATTERN = /^[A-Za-z0-9_-]{43}$/;
