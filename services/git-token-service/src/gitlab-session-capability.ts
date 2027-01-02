import { z } from 'zod';
import {
  decodeCapabilityEnvelope,
  encodeCapabilityEnvelope,
} from './lib/session-capability-envelope.js';
import { CURRENT_CAPABILITY_PREFIX } from '@kilocode/worker-utils/scm-capability-contract';
import {
  GitLabCapabilityCredentialSourceSchema,
  GitLabSessionIdentitySchema,
  type GitLabCapabilityCredentialSource,
  type GitLabSessionCapabilityFailureReason,
  type GitLabSessionIdentity,
} from '@kilocode/worker-utils/github-authorization';
import {
  GitLabProjectPathSchema,
  normalizeGitLabInstanceUrl,
} from '@kilocode/worker-utils/gitlab-url';
import {
  GitLabAuthTypeSchema,
  type GitLabAuthType,
} from '@kilocode/worker-utils/gitlab-credential';

export type {
  GitLabCapabilityCredentialSource,
  GitLabSessionCapabilityFailureReason,
  GitLabSessionIdentity,
} from '@kilocode/worker-utils/github-authorization';

const BOUND_CAPABILITY_PREFIX = CURRENT_CAPABILITY_PREFIX.gitlab;
const CAPABILITY_PURPOSE = 'gitlab_scm_session';
const MAX_GITLAB_SCM_SESSION_CAPABILITY_LIFETIME_MS = 4 * 60 * 60 * 1000;

/**
 * Operation policy for the first segment under a matching project. This is a
 * default-deny allowlist: only listed families answer, with the methods their
 * policy allows. Any unlisted family is refused for every method, so omitted
 * administrative, secret-bearing, and persistent-callback families (such as
 * terraform state, cluster agents, or pipeline schedules) stay closed.
 */
const GITLAB_PROJECT_FAMILY_POLICY: Record<string, 'read-only' | 'read-write'> = {
  access_requests: 'read-only',
  approval_rules: 'read-only',
  approval_settings: 'read-only',
  custom_attributes: 'read-only',
  hooks: 'read-only',
  invitations: 'read-only',
  members: 'read-only',
  protected_branches: 'read-only',
  protected_environments: 'read-only',
  protected_tags: 'read-only',
  push_rule: 'read-only',
  remote_mirrors: 'read-only',
  runners: 'read-only',
  share: 'read-only',
  archive: 'read-only',
  fork: 'read-only',
  housekeeping: 'read-only',
  restore: 'read-only',
  transfer: 'read-only',
  unarchive: 'read-only',
  issues: 'read-write',
  jobs: 'read-write',
  labels: 'read-write',
  merge_requests: 'read-write',
  milestones: 'read-write',
  pipeline: 'read-write',
  pipelines: 'read-write',
  releases: 'read-write',
  repository: 'read-write',
  snippets: 'read-write',
  statuses: 'read-write',
  uploads: 'read-write',
  wikis: 'read-write',
};

const GITLAB_PROJECT_KEYWORD_SEGMENT_PATTERN = /^[A-Za-z][A-Za-z0-9_]*$/;
const GITLAB_PROJECT_NUMERIC_SEGMENT_PATTERN = /^\d+$/;
const GITLAB_PROJECT_IDENTIFIER_SEGMENT_PATTERN = /^[A-Za-z0-9_-]+$/;
const GITLAB_PROJECT_REPOSITORY_ARCHIVE_PATTERN = /^archive(?:\.(?:tar|tar\.gz|tar\.bz2|zip))?$/i;
const GITLAB_GIT_ENDPOINT_PATTERN =
  'info/refs|git-upload-pack|git-receive-pack|info/lfs/(?:objects/batch|locks(?:/verify|/[^/]+/unlock)?)';
const GITLAB_GIT_ENDPOINT_REGEX = new RegExp(`^(?:${GITLAB_GIT_ENDPOINT_PATTERN})$`);
const GITLAB_ANY_GIT_ENDPOINT_PATH_REGEX = new RegExp(`\\.git/(?:${GITLAB_GIT_ENDPOINT_PATTERN})$`);

const GITLAB_PROJECT_READ_METHODS: readonly string[] = ['GET', 'HEAD'];

type GitLabProjectSegmentMatcher = (segment: string, isFinal: boolean) => boolean;

type GitLabProjectRoute = {
  readonly segments: readonly GitLabProjectSegmentMatcher[];
  readonly trailingEncodedPath?: boolean;
  readonly methods: readonly string[];
};

function hasUnsafeDecodedGitLabSegmentCharacters(segment: string): boolean {
  if (segment.includes('\\') || segment.includes('%')) return true;
  for (let index = 0; index < segment.length; index += 1) {
    const code = segment.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function isUnsafeDecodedGitLabSegment(segment: string): boolean {
  return (
    segment === '' ||
    segment === '.' ||
    segment === '..' ||
    hasUnsafeDecodedGitLabSegmentCharacters(segment)
  );
}

function stripOptionalGitLabFormatSuffix(segment: string, isFinal: boolean): string | null {
  const dotIndex = segment.indexOf('.');
  if (dotIndex === -1) return segment;
  if (!isFinal) return null;
  const suffix = segment.slice(dotIndex + 1);
  return /^[A-Za-z0-9]+$/.test(suffix) ? segment.slice(0, dotIndex) : null;
}

function gitLabKeywordMatcher(...values: string[]): GitLabProjectSegmentMatcher {
  return (segment, isFinal) => {
    const base = stripOptionalGitLabFormatSuffix(segment, isFinal);
    return base !== null && values.includes(base.toLowerCase());
  };
}

const gitLabNumericIdMatcher: GitLabProjectSegmentMatcher = (segment, isFinal) => {
  const base = stripOptionalGitLabFormatSuffix(segment, isFinal);
  return base !== null && GITLAB_PROJECT_NUMERIC_SEGMENT_PATTERN.test(base);
};

const gitLabIdentifierMatcher: GitLabProjectSegmentMatcher = (segment, isFinal) => {
  const base = stripOptionalGitLabFormatSuffix(segment, isFinal);
  return base !== null && GITLAB_PROJECT_IDENTIFIER_SEGMENT_PATTERN.test(base);
};

const gitLabEncodedPathMatcher: GitLabProjectSegmentMatcher = segment => {
  if (isUnsafeDecodedGitLabSegment(segment)) return false;
  return segment.split('/').every(part => !isUnsafeDecodedGitLabSegment(part));
};

function gitLabRegexMatcher(pattern: RegExp): GitLabProjectSegmentMatcher {
  return segment => pattern.test(segment);
}

function gitLabMethods(...verbs: string[]): readonly string[] {
  return verbs;
}

function gitLabReadRoute(...segments: GitLabProjectSegmentMatcher[]): GitLabProjectRoute {
  return { segments, methods: GITLAB_PROJECT_READ_METHODS };
}

const GITLAB_NOTES_DISCUSSIONS_ROUTES: readonly GitLabProjectRoute[] = [
  { segments: [gitLabKeywordMatcher('notes')], methods: gitLabMethods('GET', 'HEAD', 'POST') },
  {
    segments: [gitLabKeywordMatcher('notes'), gitLabNumericIdMatcher],
    methods: gitLabMethods('GET', 'HEAD', 'PUT', 'PATCH', 'DELETE'),
  },
  {
    segments: [gitLabKeywordMatcher('discussions')],
    methods: gitLabMethods('GET', 'HEAD', 'POST'),
  },
  {
    segments: [gitLabKeywordMatcher('discussions'), gitLabIdentifierMatcher],
    methods: gitLabMethods('GET', 'HEAD', 'PUT', 'PATCH'),
  },
  {
    segments: [
      gitLabKeywordMatcher('discussions'),
      gitLabIdentifierMatcher,
      gitLabKeywordMatcher('notes'),
    ],
    methods: gitLabMethods('GET', 'HEAD', 'POST'),
  },
  {
    segments: [
      gitLabKeywordMatcher('discussions'),
      gitLabIdentifierMatcher,
      gitLabKeywordMatcher('notes'),
      gitLabNumericIdMatcher,
    ],
    methods: gitLabMethods('GET', 'HEAD', 'PUT', 'PATCH', 'DELETE'),
  },
];

function withGitLabIssueOrMergeRequestId(
  routes: readonly GitLabProjectRoute[]
): readonly GitLabProjectRoute[] {
  return routes.map(route => ({
    ...route,
    segments: [gitLabNumericIdMatcher, ...route.segments],
  }));
}

const GITLAB_PROJECT_READ_WRITE_ROUTES: Record<string, readonly GitLabProjectRoute[]> = {
  issues: [
    { segments: [], methods: gitLabMethods('GET', 'HEAD', 'POST') },
    {
      segments: [gitLabNumericIdMatcher],
      methods: gitLabMethods('GET', 'HEAD', 'PUT', 'PATCH', 'DELETE'),
    },
    ...withGitLabIssueOrMergeRequestId(GITLAB_NOTES_DISCUSSIONS_ROUTES),
    {
      segments: [gitLabNumericIdMatcher, gitLabKeywordMatcher('links')],
      methods: gitLabMethods('GET', 'HEAD', 'POST'),
    },
    {
      segments: [gitLabNumericIdMatcher, gitLabKeywordMatcher('links'), gitLabNumericIdMatcher],
      methods: gitLabMethods('GET', 'HEAD', 'DELETE'),
    },
    {
      segments: [gitLabNumericIdMatcher, gitLabKeywordMatcher('award_emoji')],
      methods: gitLabMethods('GET', 'HEAD', 'POST'),
    },
    {
      segments: [
        gitLabNumericIdMatcher,
        gitLabKeywordMatcher('award_emoji'),
        gitLabNumericIdMatcher,
      ],
      methods: gitLabMethods('GET', 'HEAD', 'DELETE'),
    },
    ...['related_merge_requests', 'closed_by', 'participants', 'time_stats'].map(keyword =>
      gitLabReadRoute(gitLabNumericIdMatcher, gitLabKeywordMatcher(keyword))
    ),
  ],
  jobs: [
    gitLabReadRoute(),
    gitLabReadRoute(gitLabNumericIdMatcher),
    gitLabReadRoute(gitLabNumericIdMatcher, gitLabKeywordMatcher('trace')),
    gitLabReadRoute(gitLabNumericIdMatcher, gitLabKeywordMatcher('artifacts')),
    {
      segments: [gitLabNumericIdMatcher, gitLabKeywordMatcher('artifacts')],
      trailingEncodedPath: true,
      methods: GITLAB_PROJECT_READ_METHODS,
    },
    ...['retry', 'cancel', 'play'].map(keyword => ({
      segments: [gitLabNumericIdMatcher, gitLabKeywordMatcher(keyword)],
      methods: gitLabMethods('POST'),
    })),
  ],
  labels: [
    { segments: [], methods: gitLabMethods('GET', 'HEAD', 'POST') },
    {
      segments: [gitLabEncodedPathMatcher],
      methods: gitLabMethods('GET', 'HEAD', 'PUT', 'PATCH', 'DELETE'),
    },
  ],
  merge_requests: [
    { segments: [], methods: gitLabMethods('GET', 'HEAD', 'POST') },
    {
      segments: [gitLabNumericIdMatcher],
      methods: gitLabMethods('GET', 'HEAD', 'PUT', 'PATCH', 'DELETE'),
    },
    ...withGitLabIssueOrMergeRequestId(GITLAB_NOTES_DISCUSSIONS_ROUTES),
    gitLabReadRoute(gitLabNumericIdMatcher, gitLabKeywordMatcher('approval_rules')),
    gitLabReadRoute(
      gitLabNumericIdMatcher,
      gitLabKeywordMatcher('approval_rules'),
      gitLabNumericIdMatcher
    ),
    ...[
      'approval_state',
      'approvals',
      'changes',
      'diffs',
      'raw_diffs',
      'commits',
      'versions',
      'closes_issues',
      'related_issues',
      'participants',
      'reviewers',
    ].map(keyword => gitLabReadRoute(gitLabNumericIdMatcher, gitLabKeywordMatcher(keyword))),
    gitLabReadRoute(
      gitLabNumericIdMatcher,
      gitLabKeywordMatcher('versions'),
      gitLabNumericIdMatcher
    ),
    {
      segments: [gitLabNumericIdMatcher, gitLabKeywordMatcher('pipelines')],
      methods: gitLabMethods('GET', 'HEAD', 'POST'),
    },
    {
      segments: [gitLabNumericIdMatcher, gitLabKeywordMatcher('draft_notes')],
      methods: gitLabMethods('GET', 'HEAD', 'POST'),
    },
    {
      segments: [
        gitLabNumericIdMatcher,
        gitLabKeywordMatcher('draft_notes'),
        gitLabNumericIdMatcher,
      ],
      methods: gitLabMethods('GET', 'HEAD', 'PUT', 'PATCH', 'DELETE'),
    },
    {
      segments: [gitLabNumericIdMatcher, gitLabKeywordMatcher('award_emoji')],
      methods: gitLabMethods('GET', 'HEAD', 'POST'),
    },
    {
      segments: [
        gitLabNumericIdMatcher,
        gitLabKeywordMatcher('award_emoji'),
        gitLabNumericIdMatcher,
      ],
      methods: gitLabMethods('GET', 'HEAD', 'DELETE'),
    },
  ],
  milestones: [
    { segments: [], methods: gitLabMethods('GET', 'HEAD', 'POST') },
    {
      segments: [gitLabNumericIdMatcher],
      methods: gitLabMethods('GET', 'HEAD', 'PUT', 'PATCH', 'DELETE'),
    },
    ...['issues', 'merge_requests'].map(keyword =>
      gitLabReadRoute(gitLabNumericIdMatcher, gitLabKeywordMatcher(keyword))
    ),
  ],
  pipeline: [{ segments: [], methods: gitLabMethods('POST') }],
  pipelines: [
    gitLabReadRoute(),
    gitLabReadRoute(gitLabKeywordMatcher('latest')),
    gitLabReadRoute(gitLabNumericIdMatcher),
    ...['jobs', 'bridges', 'test_report', 'test_report_summary'].map(keyword =>
      gitLabReadRoute(gitLabNumericIdMatcher, gitLabKeywordMatcher(keyword))
    ),
    ...['retry', 'cancel'].map(keyword => ({
      segments: [gitLabNumericIdMatcher, gitLabKeywordMatcher(keyword)],
      methods: gitLabMethods('POST'),
    })),
  ],
  releases: [
    { segments: [], methods: gitLabMethods('GET', 'HEAD', 'POST') },
    gitLabReadRoute(gitLabKeywordMatcher('permalink'), gitLabKeywordMatcher('latest')),
    {
      segments: [gitLabEncodedPathMatcher],
      methods: gitLabMethods('GET', 'HEAD', 'PUT', 'PATCH', 'DELETE'),
    },
    gitLabReadRoute(gitLabEncodedPathMatcher, gitLabKeywordMatcher('evidences')),
    {
      segments: [
        gitLabEncodedPathMatcher,
        gitLabKeywordMatcher('assets'),
        gitLabKeywordMatcher('links'),
      ],
      methods: gitLabMethods('GET', 'HEAD', 'POST'),
    },
    {
      segments: [
        gitLabEncodedPathMatcher,
        gitLabKeywordMatcher('assets'),
        gitLabKeywordMatcher('links'),
        gitLabNumericIdMatcher,
      ],
      methods: gitLabMethods('GET', 'HEAD', 'PUT', 'PATCH', 'DELETE'),
    },
  ],
  repository: [
    ...['tree', 'compare', 'contributors', 'changelog', 'merge_base'].map(keyword =>
      gitLabReadRoute(gitLabKeywordMatcher(keyword))
    ),
    gitLabReadRoute(gitLabRegexMatcher(GITLAB_PROJECT_REPOSITORY_ARCHIVE_PATTERN)),
    gitLabReadRoute(gitLabKeywordMatcher('blobs'), gitLabIdentifierMatcher),
    gitLabReadRoute(
      gitLabKeywordMatcher('blobs'),
      gitLabIdentifierMatcher,
      gitLabKeywordMatcher('raw')
    ),
    {
      segments: [gitLabKeywordMatcher('branches')],
      methods: gitLabMethods('GET', 'HEAD', 'POST'),
    },
    {
      segments: [gitLabKeywordMatcher('branches'), gitLabEncodedPathMatcher],
      methods: gitLabMethods('GET', 'HEAD', 'DELETE'),
    },
    {
      segments: [gitLabKeywordMatcher('tags')],
      methods: gitLabMethods('GET', 'HEAD', 'POST'),
    },
    {
      segments: [gitLabKeywordMatcher('tags'), gitLabEncodedPathMatcher],
      methods: gitLabMethods('GET', 'HEAD', 'DELETE'),
    },
    {
      segments: [gitLabKeywordMatcher('commits')],
      methods: gitLabMethods('GET', 'HEAD', 'POST'),
    },
    gitLabReadRoute(gitLabKeywordMatcher('commits'), gitLabEncodedPathMatcher),
    ...['diff', 'statuses', 'refs', 'merge_requests', 'signature'].map(keyword =>
      gitLabReadRoute(
        gitLabKeywordMatcher('commits'),
        gitLabEncodedPathMatcher,
        gitLabKeywordMatcher(keyword)
      )
    ),
    {
      segments: [
        gitLabKeywordMatcher('commits'),
        gitLabEncodedPathMatcher,
        gitLabKeywordMatcher('comments'),
      ],
      methods: gitLabMethods('GET', 'HEAD', 'POST'),
    },
    {
      segments: [gitLabKeywordMatcher('files'), gitLabEncodedPathMatcher],
      methods: gitLabMethods('GET', 'HEAD', 'POST', 'PUT', 'DELETE'),
    },
    ...['raw', 'blame'].map(keyword =>
      gitLabReadRoute(
        gitLabKeywordMatcher('files'),
        gitLabEncodedPathMatcher,
        gitLabKeywordMatcher(keyword)
      )
    ),
  ],
  snippets: [
    { segments: [], methods: gitLabMethods('GET', 'HEAD', 'POST') },
    {
      segments: [gitLabNumericIdMatcher],
      methods: gitLabMethods('GET', 'HEAD', 'PUT', 'PATCH', 'DELETE'),
    },
    gitLabReadRoute(gitLabNumericIdMatcher, gitLabKeywordMatcher('raw')),
    gitLabReadRoute(
      gitLabNumericIdMatcher,
      gitLabKeywordMatcher('files'),
      gitLabEncodedPathMatcher,
      gitLabEncodedPathMatcher,
      gitLabKeywordMatcher('raw')
    ),
    ...withGitLabIssueOrMergeRequestId(GITLAB_NOTES_DISCUSSIONS_ROUTES),
  ],
  statuses: [
    {
      segments: [gitLabIdentifierMatcher],
      methods: gitLabMethods('GET', 'HEAD', 'POST'),
    },
  ],
  uploads: [
    { segments: [], methods: gitLabMethods('POST') },
    gitLabReadRoute(gitLabIdentifierMatcher, gitLabEncodedPathMatcher),
  ],
  wikis: [
    { segments: [], methods: gitLabMethods('GET', 'HEAD', 'POST') },
    {
      segments: [gitLabEncodedPathMatcher],
      methods: gitLabMethods('GET', 'HEAD', 'PUT', 'PATCH', 'DELETE'),
    },
  ],
};

function matchesGitLabProjectRoute(
  decodedSegments: readonly string[],
  route: GitLabProjectRoute
): boolean {
  const { segments, trailingEncodedPath } = route;
  if (trailingEncodedPath) {
    if (decodedSegments.length <= segments.length) return false;
  } else if (decodedSegments.length !== segments.length) {
    return false;
  }
  for (let index = 0; index < segments.length; index += 1) {
    const matcher = segments[index];
    const segment = decodedSegments[index];
    if (matcher === undefined || segment === undefined) return false;
    const isFinal = !trailingEncodedPath && index === segments.length - 1;
    if (!matcher(segment, isFinal)) return false;
  }
  if (trailingEncodedPath) {
    for (let index = segments.length; index < decodedSegments.length; index += 1) {
      const segment = decodedSegments[index];
      if (segment === undefined || !gitLabEncodedPathMatcher(segment, false)) return false;
    }
  }
  return true;
}

const GitLabSessionCapabilityClaimsBaseSchema = z.object({
  purpose: z.literal(CAPABILITY_PURPOSE),
  userId: z.string().min(1),
  orgId: z.string().uuid().optional(),
  integrationId: z.string().uuid(),
  instanceOrigin: z.string().url().refine(isCanonicalGitLabInstanceUrl),
  projectPath: GitLabProjectPathSchema,
  authType: GitLabAuthTypeSchema,
  identity: GitLabSessionIdentitySchema,
  source: GitLabCapabilityCredentialSourceSchema,
  issuedAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().positive(),
});
const GitLabSessionCapabilityClaimsSchema = GitLabSessionCapabilityClaimsBaseSchema.extend({
  version: z.literal(2),
  outboundContainerId: z.string().min(1),
})
  .strict()
  .refine(claims => claims.expiresAt > claims.issuedAt)
  .refine(
    claims => claims.expiresAt - claims.issuedAt <= MAX_GITLAB_SCM_SESSION_CAPABILITY_LIFETIME_MS
  );

export type GitLabSessionCapabilitySubject = {
  userId: string;
  outboundContainerId: string;
  orgId?: string;
  integrationId: string;
  instanceOrigin: string;
  projectPath: string;
  authType: GitLabAuthType;
  identity: GitLabSessionIdentity;
  source: GitLabCapabilityCredentialSource;
};
export type GitLabSessionCapabilityClaims = z.infer<typeof GitLabSessionCapabilityClaimsSchema>;

export function validateGitLabSessionCapabilityPath(
  requestMethod: string,
  pathname: string,
  session: Pick<GitLabSessionCapabilitySubject, 'projectPath' | 'source'>,
  basePath: string
): {
  failure: 'invalid_upstream_url' | 'invalid_upstream_request' | 'repository_mismatch' | null;
  authSurface: 'git' | 'api';
} {
  const method = requestMethod.toUpperCase();
  const repositoryPath = `${basePath}/${session.projectPath}.git`;
  if (
    pathname.startsWith(`${repositoryPath}/`) &&
    GITLAB_GIT_ENDPOINT_REGEX.test(pathname.slice(repositoryPath.length + 1))
  ) {
    return { failure: null, authSurface: 'git' };
  }
  if (GITLAB_ANY_GIT_ENDPOINT_PATH_REGEX.test(pathname)) {
    return { failure: 'repository_mismatch', authSurface: 'git' };
  }

  const projectApiPrefix = `${basePath}/api/v4/projects/`;
  if (pathname.startsWith(projectApiPrefix)) {
    const [projectSelector, ...remainingSegments] = pathname
      .slice(projectApiPrefix.length)
      .split('/');
    if (!projectSelector) return { failure: 'invalid_upstream_url', authSurface: 'api' };
    let decodedProjectSelector: string;
    let decodedSegments: string[];
    try {
      decodedProjectSelector = decodeURIComponent(projectSelector);
      decodedSegments = remainingSegments.map(segment => decodeURIComponent(segment));
    } catch {
      return { failure: 'invalid_upstream_url', authSurface: 'api' };
    }
    const selectorMatches =
      decodedProjectSelector === session.projectPath ||
      (session.source.type === 'project' &&
        decodedProjectSelector === String(session.source.projectId));
    if (!selectorMatches) return { failure: 'repository_mismatch', authSurface: 'api' };
    // Only the exact project root (no following segments) answers reads only.
    // Empty segments and unsafe decoded segments (exact '.' or '..',
    // backslashes, nested percent-encoding, and ASCII control characters
    // <= 0x1f or 0x7f) are refused here. Decoded slashes and leading dots are
    // rejected only by stricter downstream keyword, ID, identifier, and archive
    // matchers; encoded-path segments allow dotfiles.
    if (
      remainingSegments.some(segment => segment === '') ||
      decodedSegments.some(segment => isUnsafeDecodedGitLabSegment(segment))
    ) {
      return { failure: 'invalid_upstream_request', authSurface: 'api' };
    }
    if (decodedSegments.length === 0) {
      return {
        failure: GITLAB_PROJECT_READ_METHODS.includes(method) ? null : 'invalid_upstream_request',
        authSurface: 'api',
      };
    }
    const decodedFamilySegment = stripOptionalGitLabFormatSuffix(
      decodedSegments[0] ?? '',
      decodedSegments.length === 1
    );
    if (
      decodedFamilySegment === null ||
      !GITLAB_PROJECT_KEYWORD_SEGMENT_PATTERN.test(decodedFamilySegment)
    ) {
      return { failure: 'invalid_upstream_request', authSurface: 'api' };
    }
    const family = decodedFamilySegment.toLowerCase();
    const policy = Object.hasOwn(GITLAB_PROJECT_FAMILY_POLICY, family)
      ? GITLAB_PROJECT_FAMILY_POLICY[family]
      : 'refused';
    if (policy === 'refused') {
      return { failure: 'invalid_upstream_request', authSurface: 'api' };
    }
    if (policy === 'read-only') {
      const allowed =
        GITLAB_PROJECT_READ_METHODS.includes(method) &&
        decodedSegments.slice(1).every(segment => gitLabEncodedPathMatcher(segment, false));
      return {
        failure: allowed ? null : 'invalid_upstream_request',
        authSurface: 'api',
      };
    }
    const routes = Object.hasOwn(GITLAB_PROJECT_READ_WRITE_ROUTES, family)
      ? GITLAB_PROJECT_READ_WRITE_ROUTES[family]
      : undefined;
    const allowed =
      routes !== undefined &&
      routes.some(
        route =>
          route.methods.includes(method) &&
          matchesGitLabProjectRoute(decodedSegments.slice(1), route)
      );
    return {
      failure: allowed ? null : 'invalid_upstream_request',
      authSurface: 'api',
    };
  }
  const apiPrefix = `${basePath}/api/v4`;
  return {
    failure: 'invalid_upstream_request',
    authSurface:
      pathname === apiPrefix ||
      pathname.startsWith(`${apiPrefix}/`) ||
      pathname === `${basePath}/api/graphql`
        ? 'api'
        : 'git',
  };
}
export class GitLabSessionCapabilityError extends Error {
  constructor(readonly reason: GitLabSessionCapabilityFailureReason) {
    super(reason);
    this.name = 'GitLabSessionCapabilityError';
  }
}

function isCanonicalGitLabInstanceUrl(instanceUrl: string): boolean {
  return normalizeGitLabInstanceUrl(instanceUrl) === instanceUrl;
}

export class GitLabSessionCapabilityCodec {
  constructor(private readonly encryptionKey: string) {}

  issue(subject: GitLabSessionCapabilitySubject): string {
    if (subject.outboundContainerId.length === 0) {
      throw new GitLabSessionCapabilityError('capability_configuration_error');
    }
    const issuedAt = Date.now();
    return encodeCapabilityEnvelope({
      prefix: BOUND_CAPABILITY_PREFIX,
      claims: {
        purpose: CAPABILITY_PURPOSE,
        version: 2,
        ...subject,
        issuedAt,
        expiresAt: issuedAt + MAX_GITLAB_SCM_SESSION_CAPABILITY_LIFETIME_MS,
      },
      claimsSchema: GitLabSessionCapabilityClaimsSchema,
      createError: reason => new GitLabSessionCapabilityError(reason),
      encryptionKey: this.encryptionKey,
    });
  }

  decode(capability: string): GitLabSessionCapabilityClaims {
    return decodeCapabilityEnvelope({
      capability,
      prefix: BOUND_CAPABILITY_PREFIX,
      claimsSchema: GitLabSessionCapabilityClaimsSchema,
      createError: reason => new GitLabSessionCapabilityError(reason),
      encryptionKey: this.encryptionKey,
    });
  }
}
