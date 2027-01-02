export type CapabilityPurpose = 'github' | 'gitlab' | 'bitbucket';

export const CURRENT_CAPABILITY_PREFIX = {
  github: 'kgh2.',
  gitlab: 'kgl2.',
  bitbucket: 'kbb1.',
} as const satisfies Record<CapabilityPurpose, string>;

/** Issued only when the caller supplies a GitHub task policy. */
export const GITHUB_TASK_CAPABILITY_PREFIX = 'kgh3.';
export const MAX_GITHUB_TASK_JSON_BYTES = 256 * 1024;
export const MAX_GITHUB_LEGACY_GRAPHQL_BYTES = 6 * 1024 * 1024;

export const LEGACY_CAPABILITY_PREFIX = {
  github: 'kgh1.',
  gitlab: 'kgl1.',
  /** No longer issued; only persisted cleanup-only grants can still carry it. */
  kilo: 'kka1.',
} as const;

export const ACCEPTED_CAPABILITY_PREFIXES = {
  github: [
    LEGACY_CAPABILITY_PREFIX.github,
    CURRENT_CAPABILITY_PREFIX.github,
    GITHUB_TASK_CAPABILITY_PREFIX,
  ],
  gitlab: [LEGACY_CAPABILITY_PREFIX.gitlab, CURRENT_CAPABILITY_PREFIX.gitlab],
  bitbucket: [CURRENT_CAPABILITY_PREFIX.bitbucket],
} as const satisfies Record<CapabilityPurpose, readonly string[]>;

/** Matches any versioned capability family, including versions this build does not accept. */
export const CAPABILITY_FAMILY_PATTERN_SOURCE = '(?:kka|kgh|kgl|kbb)\\d+\\.';

export function hasCurrentCapabilityPrefix(value: string): boolean {
  return Object.values(CURRENT_CAPABILITY_PREFIX).some(prefix => value.startsWith(prefix));
}

export type ScmTarget = 'github-api' | 'github-git' | 'gitlab' | 'bitbucket' | 'other';

/** Canonical host-to-diagnostic-target grouping for hosted SCM destinations. */
export const SCM_HOST_TARGETS = {
  'api.github.com': 'github-api',
  'github.com': 'github-git',
  'uploads.github.com': 'github-api',
  'npm.pkg.github.com': 'github-api',
  'gitlab.com': 'gitlab',
  'bitbucket.org': 'bitbucket',
  'api.bitbucket.org': 'bitbucket',
} as const satisfies Record<string, Exclude<ScmTarget, 'other'>>;

type ScmHost = keyof typeof SCM_HOST_TARGETS;
type GithubCapabilityHost = {
  [K in ScmHost]: (typeof SCM_HOST_TARGETS)[K] extends `github-${string}` ? K : never;
}[ScmHost];

export const GITHUB_CAPABILITY_HOSTS: readonly GithubCapabilityHost[] = Object.freeze(
  (Object.keys(SCM_HOST_TARGETS) as ScmHost[]).filter((host): host is GithubCapabilityHost =>
    SCM_HOST_TARGETS[host].startsWith('github-')
  )
);

export const BITBUCKET_GIT_ORIGIN = 'https://bitbucket.org';
export const BITBUCKET_API_ORIGIN = 'https://api.bitbucket.org';

/** Standard hosted SCM destinations recognized by the managed egress broker. */
export const STANDARD_SCM_HOSTS: readonly string[] = Object.freeze(
  Object.keys(SCM_HOST_TARGETS).sort()
);
