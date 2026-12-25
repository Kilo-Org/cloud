/**
 * Browser-safe single source of truth for archive exclusions shared by the
 * generated config import shell commands and the browser archive decoder.
 */
export const ARCHIVE_EXCLUDED_DIRECTORIES = ['node_modules', '.git', '__MACOSX'] as const;
export const ARCHIVE_EXCLUDED_METADATA = ['.DS_Store', '._*', 'Thumbs.db', 'desktop.ini'] as const;
export const ARCHIVE_EXCLUDED_ROOT_FILES = [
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

const EXCLUDED_DIRECTORY_NAMES = new Set(
  ARCHIVE_EXCLUDED_DIRECTORIES.map(name => name.toLowerCase())
);
const EXCLUDED_METADATA = ARCHIVE_EXCLUDED_METADATA.map(pattern => {
  const lower = pattern.toLowerCase();
  return lower.endsWith('*')
    ? ({ kind: 'prefix', value: lower.slice(0, -1) } as const)
    : ({ kind: 'exact', value: lower } as const);
});
const EXCLUDED_ROOT_FILE_NAMES = new Set(
  ARCHIVE_EXCLUDED_ROOT_FILES.map(name => name.toLowerCase())
);

export function isExcludedArchiveDirectorySegment(segment: string): boolean {
  return EXCLUDED_DIRECTORY_NAMES.has(segment.toLowerCase());
}

export function isExcludedArchiveMetadataName(name: string): boolean {
  const lower = name.toLowerCase();
  return EXCLUDED_METADATA.some(pattern =>
    pattern.kind === 'prefix' ? lower.startsWith(pattern.value) : lower === pattern.value
  );
}

export function isExcludedArchiveRootFile(name: string): boolean {
  return EXCLUDED_ROOT_FILE_NAMES.has(name.toLowerCase());
}

export function zipArchiveExclusionPatterns(): string[] {
  return [
    ...ARCHIVE_EXCLUDED_DIRECTORIES.flatMap(name => [`${name}/*`, `*/${name}/*`]),
    ...ARCHIVE_EXCLUDED_METADATA.flatMap(name => [name, `*/${name}`]),
    ...ARCHIVE_EXCLUDED_ROOT_FILES,
  ];
}

export function tarArchiveExclusionPatterns(): string[] {
  return [
    ...ARCHIVE_EXCLUDED_DIRECTORIES,
    ...ARCHIVE_EXCLUDED_METADATA,
    // bsdtar's ^ anchor preserves files with the same name inside skill bundles.
    ...ARCHIVE_EXCLUDED_ROOT_FILES.map(name => `^${name}`),
  ];
}
