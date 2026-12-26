/**
 * Archive entries excluded from config import archives. Shared by the browser
 * archive decoder and the generated shell commands so packaging and decoding
 * cannot drift apart.
 */
export const EXCLUDED_ARCHIVE_DIRECTORIES = ['node_modules', '.git', '__MACOSX'] as const;

/**
 * Metadata file patterns excluded at any depth. A trailing `*` matches a
 * prefix, so `._*` covers AppleDouble companion files.
 */
export const EXCLUDED_ARCHIVE_METADATA_PATTERNS = [
  '.DS_Store',
  '._*',
  'Thumbs.db',
  'desktop.ini',
] as const;

/** Root-level runtime files excluded from generated archives. */
export const EXCLUDED_ARCHIVE_ROOT_FILES = [
  'package.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
  'tui.json',
  'tui.jsonc',
  '.argus-kilo-integration.lock',
  '.bash-permission-migrated',
] as const;

/** Case-insensitive directory-name match used by the archive decoder. */
export function isExcludedArchiveDirectoryName(name: string): boolean {
  const lower = name.toLowerCase();
  return EXCLUDED_ARCHIVE_DIRECTORIES.some(directory => directory.toLowerCase() === lower);
}

/** Case-insensitive metadata file-name match used by the archive decoder. */
export function isExcludedArchiveMetadataName(name: string): boolean {
  const lower = name.toLowerCase();
  return EXCLUDED_ARCHIVE_METADATA_PATTERNS.some(pattern => {
    const patternLower = pattern.toLowerCase();
    return patternLower.endsWith('*')
      ? lower.startsWith(patternLower.slice(0, -1))
      : lower === patternLower;
  });
}
