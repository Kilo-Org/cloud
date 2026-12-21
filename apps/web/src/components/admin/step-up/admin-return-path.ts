const ADMIN_RETURN_PATH = /^\/admin(?:\/|\?|#|$)/;
const MAX_RETURN_PATH_LENGTH = 2048;

export function safeAdminReturnPath(path: string): string | null {
  return path.length <= MAX_RETURN_PATH_LENGTH &&
    ADMIN_RETURN_PATH.test(path) &&
    !path.includes('//') &&
    !path.includes('@') &&
    !path.includes('\\')
    ? path
    : null;
}

/**
 * Admin pages whose backend mints UTS staff tokens (`fresh_passkey` + `purpose='staff'`).
 * Session-class step-up on these routes redirects directly to UTS passkey step-up; ordinary
 * `/admin/*` pages stay on the in-page local WebAuthn modal.
 * Keep aligned with `staffStepUpPurposeForAdminPath` in
 * `services/uts/src/signin/passkey/step-up-purpose.ts`.
 */
const UTS_STEP_UP_ADMIN_PATHS = [
  '/admin/secrets',
  '/admin/read-proxy',
  '/admin/signing-keys',
] as const;

export function isUtsStepUpAdminPath(path: string): boolean {
  const safe = safeAdminReturnPath(path);
  if (safe === null) return false;
  const pathname = new URL(safe, 'https://admin.invalid').pathname;
  return UTS_STEP_UP_ADMIN_PATHS.some(
    prefix => pathname === prefix || pathname.startsWith(`${prefix}/`)
  );
}
