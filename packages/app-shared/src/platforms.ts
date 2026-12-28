/** Known platform values that have dedicated filters. "Other" is everything else. */
export const KNOWN_PLATFORMS = [
  'cloud-agent',
  'cloud-agent-web',
  'cli',
  'vscode',
  'agent-manager',
  'desktop',
  'slack',
  'github',
  'linear',
  'gastown',
] as const;

/**
 * Canonical filter bucket for every known stored platform. Typed exhaustively
 * against `KNOWN_PLATFORMS`, so adding a platform without assigning its bucket
 * is a compile-time error.
 *
 * The first occurrence of a bucket sets its display order in `PLATFORM_FILTERS`.
 */
export const PLATFORM_FILTER_BUCKET_BY_PLATFORM = {
  'cloud-agent': 'cloud-agent',
  'cloud-agent-web': 'cloud-agent',
  vscode: 'extension',
  'agent-manager': 'extension',
  desktop: 'desktop',
  cli: 'cli',
  slack: 'slack',
  github: 'github',
  linear: 'linear',
  gastown: 'gastown',
} as const satisfies Record<(typeof KNOWN_PLATFORMS)[number], string>;

export type PlatformFilterBucket =
  (typeof PLATFORM_FILTER_BUCKET_BY_PLATFORM)[keyof typeof PLATFORM_FILTER_BUCKET_BY_PLATFORM];

export type PlatformFilter = PlatformFilterBucket | 'other';

/** Platform buckets offered by the session filters, in display order. */
export const PLATFORM_FILTERS: readonly PlatformFilter[] = [
  ...new Set<PlatformFilterBucket>(Object.values(PLATFORM_FILTER_BUCKET_BY_PLATFORM)),
  'other',
];

const PLATFORM_FILTER_BUCKETS = new Set<string>(PLATFORM_FILTERS);

const PLATFORMS_BY_BUCKET = new Map<string, string[]>();
for (const platform of KNOWN_PLATFORMS) {
  const bucket = PLATFORM_FILTER_BUCKET_BY_PLATFORM[platform];
  const platforms = PLATFORMS_BY_BUCKET.get(bucket);
  if (platforms) {
    platforms.push(platform);
  } else {
    PLATFORMS_BY_BUCKET.set(bucket, [platform]);
  }
}

/**
 * Expand a platform filter selection to every stored platform it covers:
 * `cloud-agent` covers `cloud-agent-web`, `extension` covers `vscode` and
 * `agent-manager`, and every other value passes through unchanged.
 */
export function expandPlatformFilter(filter: readonly string[]): string[] {
  return filter.flatMap(platform => PLATFORMS_BY_BUCKET.get(platform) ?? [platform]);
}

/**
 * Inverse of `expandPlatformFilter` for the UI buckets: a platform variant
 * maps to its bucket (`cloud-agent-web` -> `cloud-agent`, `vscode` and
 * `agent-manager` -> `extension`), a bucket maps to itself, and anything else
 * returns null. Used to collapse a persisted variant into the single row the
 * filter sheet offers for its bucket.
 */
export function knownPlatformBucket(platform: string): PlatformFilter | null {
  if (PLATFORM_FILTER_BUCKETS.has(platform)) {
    return platform as PlatformFilter;
  }
  if (!Object.hasOwn(PLATFORM_FILTER_BUCKET_BY_PLATFORM, platform)) {
    return null;
  }
  return PLATFORM_FILTER_BUCKET_BY_PLATFORM[
    platform as keyof typeof PLATFORM_FILTER_BUCKET_BY_PLATFORM
  ];
}

/**
 * Collapse a persisted platform selection into the bucket rows the filter sheet
 * renders: a stored variant maps to its bucket (`cloud-agent-web` ->
 * `cloud-agent`, `vscode` and `agent-manager` -> `extension`), a bucket maps to
 * itself, and an unknown platform keeps its own value. Deduplicated, so a
 * bucket saved alongside one of its variants is one entry.
 */
export function normalisePlatformSelection(filter: readonly string[]): string[] {
  return [...new Set(filter.map(platform => knownPlatformBucket(platform) ?? platform))];
}

/** Icon keys shared by platform badges and platform filter options. */
export type PlatformIcon = 'cloud' | 'terminal' | 'bot' | 'monitor' | 'puzzle' | 'workflow';

export type PlatformBadgeTone =
  | 'blue'
  | 'zinc'
  | 'orange'
  | 'cyan'
  | 'emerald'
  | 'indigo'
  | 'purple';

export type PlatformBadgeMetadata = {
  label: string;
  icon: PlatformIcon;
  tone: PlatformBadgeTone;
};

/**
 * Canonical badge presentation for every known stored platform. Typed
 * exhaustively against `KNOWN_PLATFORMS`, so adding a platform without badge
 * metadata is a compile-time error.
 */
export const PLATFORM_BADGE_BY_PLATFORM = {
  'cloud-agent': { label: 'Cloud', icon: 'cloud', tone: 'blue' },
  'cloud-agent-web': { label: 'Cloud', icon: 'cloud', tone: 'blue' },
  cli: { label: 'CLI', icon: 'terminal', tone: 'zinc' },
  vscode: { label: 'Extension', icon: 'puzzle', tone: 'purple' },
  'agent-manager': { label: 'Agent Manager', icon: 'bot', tone: 'orange' },
  desktop: { label: 'Desktop', icon: 'monitor', tone: 'cyan' },
  slack: { label: 'Slack', icon: 'bot', tone: 'emerald' },
  github: { label: 'GitHub', icon: 'bot', tone: 'zinc' },
  linear: { label: 'Linear', icon: 'bot', tone: 'indigo' },
  gastown: { label: 'Extension', icon: 'puzzle', tone: 'purple' },
} as const satisfies Record<(typeof KNOWN_PLATFORMS)[number], PlatformBadgeMetadata>;

export type KnownPlatform = (typeof KNOWN_PLATFORMS)[number];

/** Badge shown for absent or unknown platforms: the Extension badge. */
export const PLATFORM_BADGE_FALLBACK: PlatformBadgeMetadata = PLATFORM_BADGE_BY_PLATFORM.vscode;

export function platformBadge(platform: string | null | undefined): PlatformBadgeMetadata {
  if (platform && Object.hasOwn(PLATFORM_BADGE_BY_PLATFORM, platform)) {
    return PLATFORM_BADGE_BY_PLATFORM[platform as KnownPlatform];
  }
  return PLATFORM_BADGE_FALLBACK;
}

export type PlatformFilterMetadata = {
  label: string;
  icon: PlatformIcon;
};

/**
 * Canonical label and icon for every platform filter bucket. Typed
 * exhaustively against `PlatformFilter`, so adding a bucket without filter
 * metadata is a compile-time error.
 */
export const PLATFORM_FILTER_METADATA_BY_FILTER = {
  'cloud-agent': { label: 'Cloud', icon: 'cloud' },
  extension: { label: 'Extension', icon: 'puzzle' },
  desktop: { label: 'Desktop', icon: 'monitor' },
  cli: { label: 'CLI', icon: 'terminal' },
  slack: { label: 'Slack', icon: 'bot' },
  github: { label: 'GitHub', icon: 'bot' },
  linear: { label: 'Linear', icon: 'bot' },
  gastown: { label: 'Gastown', icon: 'workflow' },
  other: { label: 'Other', icon: 'puzzle' },
} as const satisfies Record<PlatformFilter, PlatformFilterMetadata>;

/** Display label for a filter value; unknown values keep their raw label. */
export function platformFilterLabel(filter: string): string {
  if (Object.hasOwn(PLATFORM_FILTER_METADATA_BY_FILTER, filter)) {
    return PLATFORM_FILTER_METADATA_BY_FILTER[filter as PlatformFilter].label;
  }
  return filter;
}

export { FEATURE_HEADER, FEATURE_VALUES } from './feature-attribution-constants';
export type { FeatureValue } from './feature-attribution-constants';
export { isServerSideProductFeature, validateFeatureHeader } from './feature-attribution';
