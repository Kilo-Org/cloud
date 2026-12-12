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
