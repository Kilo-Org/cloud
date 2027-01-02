export const MOBILE_TEST_FILE_RE = /\.test\.[cm]?[jt]sx?$/;
export const MOBILE_RELATED_SOURCE_FILE_RE = /^apps\/mobile\/src\/.+\.(?:ts|tsx|js|jsx)$/;
export const MOBILE_RELATED_GUARD_FILE_RE = /^apps\/mobile\/.+\.test\.[cm]?[jt]sx?$/;

const MOBILE_RELATED_SAFE_PATH_RE = /^[A-Za-z0-9._@()[\]/-]+$/;

export function isSafeMobileRelatedPathChars(value) {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    MOBILE_RELATED_SAFE_PATH_RE.test(value) &&
    !value.startsWith('/') &&
    value.split('/').every(segment => segment !== '' && segment !== '.' && segment !== '..')
  );
}

export function isMobileRelatedSourceFile(value) {
  return isSafeMobileRelatedPathChars(value) && MOBILE_RELATED_SOURCE_FILE_RE.test(String(value));
}

export function isMobileRelatedGuardFile(value) {
  return isSafeMobileRelatedPathChars(value) && MOBILE_RELATED_GUARD_FILE_RE.test(String(value));
}

export function isMobileRelatedSourceFileList(files, maxFiles) {
  return (
    Array.isArray(files) &&
    files.length >= 1 &&
    files.length <= maxFiles &&
    files.every(isMobileRelatedSourceFile)
  );
}

export function isMobileRelatedGuardFileList(guardFiles, maxGuardFiles) {
  return (
    Array.isArray(guardFiles) &&
    guardFiles.length <= maxGuardFiles &&
    guardFiles.every(isMobileRelatedGuardFile)
  );
}
