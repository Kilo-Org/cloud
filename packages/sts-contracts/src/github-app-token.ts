import { z } from 'zod';
import {
  CI_CALLER_DENIED_REASONS,
  InvalidRequestSchema,
  RetryAfterSchema,
  UnavailableSchema,
  ciIssueResultHttpStatus,
} from './ci-route';

/**
 * GitHub App installation-token contracts: a GitHub Actions job posts to
 * `STS_GITHUB_APP_TOKEN_HTTP_PATH` with its GitHub OIDC token (audience: the STS issuer) as the
 * bearer and gets a short-lived installation token for the repositories and permissions its
 * policy grants. STS signs the App JWT itself, so the App private key never leaves STS.
 */

export const STS_GITHUB_APP_TOKEN_HTTP_PATH = '/v1/ci/github-app-token';

/** GitHub caps every installation token at one hour; STS hands back GitHub's own expiry. */
export const GITHUB_APP_TOKEN_MAX_TTL_SECONDS = 60 * 60;
export const GITHUB_APP_TOKEN_EXPIRY_TOLERANCE_SECONDS = 2 * 60;
export const GITHUB_APP_JWT_BACKDATE_SECONDS = 60;
export const GITHUB_APP_JWT_LIFETIME_SECONDS = 9 * 60;

/** Workload name STS uses when signing its own service token for `services/github-app-relay`. */
export const STS_INTERNAL_WORKLOAD = 'sts';

/** Carries the STS service token to `services/github-app-relay`; `Authorization` stays GitHub's. */
export const GITHUB_RELAY_AUTHORIZATION_HEADER = 'kilo-relay-authorization';

/** Response header set by `services/github-app-relay` on relay-originated refusals on `/sts-github-app`. */
export const GITHUB_RELAY_ERROR_HEADER = 'x-kilo-relay-error';

/**
 * Response header stamped by `services/github-app-relay` on responses forwarded from GitHub on
 * `/sts-github-app/*`. Any relayed response without this header (such as an older relay build's
 * 403 `not_allowed` or a proxy error) fails closed to retryable 503 `relay_refused`.
 */
export const GITHUB_RELAY_UPSTREAM_HEADER = 'x-kilo-relay-upstream';
export const GITHUB_RELAY_UPSTREAM_VALUE = 'github';

/**
 * The GitHub Apps STS may call through `services/github-app-relay`, by the name a policy uses:
 * the write-capable Kilo Maintainer App, the strictly read-only KWF App, and the KWF publisher
 * App (write only under the pinned cap in `services/sts/src/policy/schema.ts`), plus the
 * `kilo-release-committer` App (`contents` only, pinned to its release workflow), the
 * `kilo-env-sync` App (`actions_variables` only, pinned to its reusable workflow), the
 * `kilo-kwf-gh-runner` App (`actions` and `organization_self_hosted_runners` only, pinned to
 * `kwf-webhook` on `Kilo-Org/cloud`), and the `kilo-infra-github` App (read-only `administration`,
 * `actions`, and `members` only, pinned to the bouncer infra plan and `ci-infra-private-drift`
 * policies). `clientId` is
 * the App JWT's `iss`; `appId`, `installationId`, `owner` and `appSlug` pin the relay's allow-list and the
 * installation reply it validates, so a key for one App can never mint for another.
 */
export const STS_GITHUB_APP_RELAY_INSTALLATIONS = {
  'kilo-maintainer': {
    owner: 'Kilo-Org',
    appSlug: 'kilo-maintainer',
    appId: 2837726,
    clientId: 'Iv23liaoCOSZgYYc58tR',
    installationId: 109297838,
  },
  'kwf-readonly': {
    owner: 'Kilo-Org',
    appSlug: 'kilo-kwf-readonly',
    appId: 6204657,
    clientId: 'Iv23liMlEYSrUC604QEa',
    installationId: 192631215,
  },
  'kwf-publisher': {
    owner: 'Kilo-Org',
    appSlug: 'kilo-kwf-publisher',
    appId: 6230287,
    clientId: 'Iv23lijtA0k2aHGkvemj',
    installationId: 193195957,
  },
  'kilo-release-committer': {
    owner: 'Kilo-Org',
    appSlug: 'kilo-release-committer',
    appId: 6233487,
    clientId: 'Iv23liEsn5Oiy5Tcg4uJ',
    installationId: 193273155,
  },
  'kilo-env-sync': {
    owner: 'Kilo-Org',
    appSlug: 'kilo-env-sync',
    appId: 6248997,
    clientId: 'Iv23liK0dGlXXpZVIpAB',
    installationId: 193648583,
  },
  'kilo-kwf-gh-runner': {
    owner: 'Kilo-Org',
    appSlug: 'kilo-kwf-gh-runner',
    appId: 6361091,
    clientId: 'Iv23li0082Ov52Kq90Dt',
    installationId: 196514838,
  },
  'kilo-infra-github': {
    owner: 'Kilo-Org',
    appSlug: 'kilo-infra-github',
    appId: 6407900,
    clientId: 'Iv23liaFaTAPuzCEENG1',
    installationId: 197822711,
  },
} as const;

export type StsGithubAppRelayInstallationName = keyof typeof STS_GITHUB_APP_RELAY_INSTALLATIONS;

export type StsGithubAppRelayInstallation = {
  name: StsGithubAppRelayInstallationName;
  owner: string;
  appSlug: string;
  appId: number;
  clientId: string;
  installationId: number;
};

/** The relay installation an App JWT names by its `iss` client id, or null when STS signs for no such App. */
export function stsGithubAppRelayInstallationByClientId(
  clientId: string
): StsGithubAppRelayInstallation | null {
  for (const [name, installation] of Object.entries(STS_GITHUB_APP_RELAY_INSTALLATIONS)) {
    if (installation.clientId === clientId) {
      return { name: name as StsGithubAppRelayInstallationName, ...installation };
    }
  }
  return null;
}

/**
 * Pinned Kilo Maintainer App identity and relay path prefix used when STS calls GitHub through
 * `services/github-app-relay`.
 */
export const STS_GITHUB_APP_RELAY = {
  prefix: '/sts-github-app',
  assertionLifetimeSeconds: GITHUB_APP_JWT_BACKDATE_SECONDS + GITHUB_APP_JWT_LIFETIME_SECONDS,
  ...STS_GITHUB_APP_RELAY_INSTALLATIONS['kilo-maintainer'],
} as const;

/** The full public URL STS calls on `services/github-app-relay` for a relay public origin. */
export function stsGithubAppRelayUrl(publicOrigin: string): string {
  return `${new URL(publicOrigin).origin}${STS_GITHUB_APP_RELAY.prefix}`;
}

/** https://docs.github.com/en/rest */
export const GITHUB_API_BASE = 'https://api.github.com';

/** GitHub's API version header; the installation-token endpoints are stable under it. */
export const GITHUB_API_VERSION = '2022-11-28';

/** Upstream GitHub installation reply shape, including the App ID the relay pins. */
export const GithubInstallationReplySchema = z.object({
  id: z.number().int().positive(),
  app_id: z.number().int().positive(),
  app_slug: z.string().min(1),
  account: z.object({ login: z.string().min(1) }),
});
export type GithubInstallationReply = z.infer<typeof GithubInstallationReplySchema>;

/**
 * Relay-to-STS installation reply shape: the relay omits `app_id`, while a present
 * `app_id` must still be a positive integer.
 */
export const GithubRelayedInstallationReplySchema = GithubInstallationReplySchema.partial({
  app_id: true,
});
export type GithubRelayedInstallationReply = z.infer<typeof GithubRelayedInstallationReplySchema>;

/** GitHub repository owners and names are bounded by GitHub's API limits. */
export const GITHUB_REPOSITORY_OWNER_MAX_LENGTH = 39;
export const GITHUB_REPOSITORY_NAME_MAX_LENGTH = 100;
export const GITHUB_APP_TOKEN_MAX_REPOSITORIES = 32;
export const GITHUB_APP_TOKEN_MAX_PERMISSIONS = 32;

/** A bare repository name: up to 100 characters from GitHub's allowed set. */
export const GITHUB_BARE_REPOSITORY_NAME_REGEX = new RegExp(
  `^[A-Za-z0-9._-]{1,${GITHUB_REPOSITORY_NAME_MAX_LENGTH}}$`
);

/** GitHub repository names: an owner of up to 39 characters and a name of up to 100. */
export const GithubRepositoryNameSchema = z
  .string()
  .regex(
    new RegExp(
      `^[A-Za-z0-9-]{1,${GITHUB_REPOSITORY_OWNER_MAX_LENGTH}}/[A-Za-z0-9._-]{1,${GITHUB_REPOSITORY_NAME_MAX_LENGTH}}$`
    )
  );

/**
 * Every GitHub App permission STS may request on an installation token, by the name GitHub's API
 * uses (https://docs.github.com/en/rest/apps/apps#create-an-installation-access-token-for-an-app).
 * A name outside this list (a typo, a wildcard) is refused when the policy loads.
 */
export const GITHUB_APP_PERMISSION_NAMES = [
  'actions',
  'actions_variables',
  'administration',
  'artifact_metadata',
  'attestations',
  'checks',
  'code_quality',
  'codespaces',
  'codespaces_lifecycle_admin',
  'codespaces_metadata',
  'contents',
  'dependabot_secrets',
  'deployments',
  'discussions',
  'emails',
  'environments',
  'followers',
  'gpg_keys',
  'interaction_limits',
  'issues',
  'keys',
  'members',
  'merge_queues',
  'metadata',
  'models',
  'organization_administration',
  'organization_custom_org_roles',
  'organization_custom_properties',
  'organization_custom_roles',
  'organization_events',
  'organization_hooks',
  'organization_packages',
  'organization_plan',
  'organization_projects',
  'organization_secrets',
  'organization_self_hosted_runners',
  'organization_user_blocking',
  'packages',
  'pages',
  'profile',
  'pull_requests',
  'repository_custom_properties',
  'repository_hooks',
  'repository_projects',
  'secret_scanning_alerts',
  'secret_scanning_scan',
  'secrets',
  'security_events',
  'security_scanning_alert_dismissal',
  'single_file',
  'starred',
  'statuses',
  'sub_issues',
  'team_discussions',
  'vulnerability_alerts',
  'workflows',
] as const;
export type GithubAppPermissionName = (typeof GITHUB_APP_PERMISSION_NAMES)[number];

/**
 * Organization-only permissions in `GITHUB_APP_PERMISSION_NAMES`. When a token request names only
 * permissions from this set (zero repository permissions), GitHub omits `repositories` from its
 * `POST /app/installations/{id}/access_tokens` 201 response and grants no implicit `metadata: read`.
 */
export const GITHUB_APP_ORGANIZATION_PERMISSION_NAMES = [
  'members',
  'organization_administration',
  'organization_custom_org_roles',
  'organization_custom_properties',
  'organization_custom_roles',
  'organization_events',
  'organization_hooks',
  'organization_packages',
  'organization_plan',
  'organization_projects',
  'organization_secrets',
  'organization_self_hosted_runners',
  'organization_user_blocking',
  'team_discussions',
] as const satisfies readonly GithubAppPermissionName[];

const GITHUB_APP_ORGANIZATION_PERMISSION_SET: ReadonlySet<string> = new Set(
  GITHUB_APP_ORGANIZATION_PERMISSION_NAMES
);

/** True when every permission key is organization-only (zero repository permissions). */
export function isOrganizationOnlyGithubAppPermissions(
  permissions: Readonly<Record<string, unknown>>
): boolean {
  const names = Object.keys(permissions);
  return names.length > 0 && names.every(name => GITHUB_APP_ORGANIZATION_PERMISSION_SET.has(name));
}

export const GITHUB_APP_PERMISSION_LEVELS = ['read', 'write'] as const;
export type GithubAppPermissionLevel = (typeof GITHUB_APP_PERMISSION_LEVELS)[number];

const GITHUB_APP_TOKEN_MINT_BODY_WRAPPER_BYTES = JSON.stringify({
  repositories: [],
  permissions: {},
}).length;
const GITHUB_APP_TOKEN_MAX_PERMISSION_LEVEL_BYTES = Math.max(
  ...GITHUB_APP_PERMISSION_LEVELS.map(level => JSON.stringify(level).length)
);
const GITHUB_APP_TOKEN_LONGEST_PERMISSION_NAMES = [...GITHUB_APP_PERMISSION_NAMES]
  .sort((left, right) => right.length - left.length)
  .slice(0, GITHUB_APP_TOKEN_MAX_PERMISSIONS);
const GITHUB_APP_TOKEN_MINT_BODY_MAX_PERMISSION_BYTES =
  GITHUB_APP_TOKEN_LONGEST_PERMISSION_NAMES.reduce(
    (bytes, name) =>
      bytes + JSON.stringify(name).length + 1 + GITHUB_APP_TOKEN_MAX_PERMISSION_LEVEL_BYTES,
    0
  ) +
  (GITHUB_APP_TOKEN_LONGEST_PERMISSION_NAMES.length - 1);

function maxContractMintBodyBytes(maxRepositoryNameLength: number): number {
  const repositoryBytes =
    GITHUB_APP_TOKEN_MAX_REPOSITORIES * JSON.stringify('x'.repeat(maxRepositoryNameLength)).length +
    (GITHUB_APP_TOKEN_MAX_REPOSITORIES - 1);
  return (
    GITHUB_APP_TOKEN_MINT_BODY_WRAPPER_BYTES +
    repositoryBytes +
    GITHUB_APP_TOKEN_MINT_BODY_MAX_PERMISSION_BYTES
  );
}

/** Maximum compact JSON size of a contract mint body with bare repository names. */
export const GITHUB_APP_TOKEN_MINT_BODY_MAX_BYTES = maxContractMintBodyBytes(
  GITHUB_REPOSITORY_NAME_MAX_LENGTH
);

/** Maximum compact JSON size of a contract request body with owner-qualified repository names. */
export const GITHUB_APP_TOKEN_REQUEST_MAX_BODY_BYTES = maxContractMintBodyBytes(
  GITHUB_REPOSITORY_OWNER_MAX_LENGTH + 1 + GITHUB_REPOSITORY_NAME_MAX_LENGTH
);

const GITHUB_ACCESS_TOKEN_VALUE = /^[A-Za-z0-9._~+/-]+=*$/;
const GITHUB_ACCESS_TOKEN_MAX_LENGTH = 2048;
const ISO_UTC_DATETIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/;

export type AccessTokenValidationFailureCheck =
  | 'invalid_json'
  | 'installation_unmapped'
  | 'not_object'
  | 'missing_token'
  | 'invalid_expiry'
  | 'selection_not_selected'
  | 'repositories_missing'
  | 'repositories_mismatch'
  | 'permissions_invalid'
  | 'extra_permission'
  | 'permission_level_mismatch'
  | 'missing_permission';

export type UpstreamRepositorySelection = 'selected' | 'all' | 'absent' | 'other';

/** Non-secret diagnostic summary for an unverified GitHub access-token reply. */
export type AccessTokenValidationDetail = {
  check: AccessTokenValidationFailureCheck;
  selection: UpstreamRepositorySelection;
  reposCount: number | null;
  hasMetadataRead: boolean;
  permissionCount: number | null;
};

export type GithubAccessTokenReplyShape = Omit<AccessTokenValidationDetail, 'check'>;

export function summarizeGithubAccessTokenReplyShape(value: unknown): GithubAccessTokenReplyShape {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return {
      selection: 'absent',
      reposCount: null,
      hasMetadataRead: false,
      permissionCount: null,
    };
  }
  const rawSelection: unknown = Reflect.get(value, 'repository_selection');
  const selection: UpstreamRepositorySelection =
    rawSelection === 'selected'
      ? 'selected'
      : rawSelection === 'all'
        ? 'all'
        : rawSelection === undefined
          ? 'absent'
          : 'other';
  const rawRepos: unknown = Reflect.get(value, 'repositories');
  const reposCount = Array.isArray(rawRepos) ? rawRepos.length : null;
  const rawPermissions: unknown = Reflect.get(value, 'permissions');
  const permsObj =
    typeof rawPermissions === 'object' && rawPermissions !== null && !Array.isArray(rawPermissions)
      ? rawPermissions
      : null;
  const hasMetadataRead =
    permsObj !== null &&
    Object.hasOwn(permsObj, 'metadata') &&
    Reflect.get(permsObj, 'metadata') === 'read';
  const permissionCount = permsObj === null ? null : Object.keys(permsObj).length;
  return { selection, reposCount, hasMetadataRead, permissionCount };
}

export function extractUnverifiedGithubAccessToken(value: unknown): string | null {
  if (typeof value !== 'object' || value === null) return null;
  const token: unknown = Reflect.get(value, 'token');
  if (
    typeof token !== 'string' ||
    token.length === 0 ||
    token.length > GITHUB_ACCESS_TOKEN_MAX_LENGTH
  ) {
    return null;
  }
  return GITHUB_ACCESS_TOKEN_VALUE.test(token) ? token : null;
}

export type ValidatedGithubAccessTokenReply = {
  token: string;
  expires_at: string;
  permissions: Record<string, GithubAppPermissionLevel>;
  repositories?: { full_name: string }[];
  repository_selection: 'selected' | 'all';
};

export type GithubAccessTokenReplyValidation =
  | { ok: true; reply: ValidatedGithubAccessTokenReply }
  | { ok: false; unverifiedToken: string | null; detail: AccessTokenValidationDetail };

const MAX_GITHUB_ACCESS_TOKEN_EXPIRY_MS =
  (GITHUB_APP_TOKEN_MAX_TTL_SECONDS + GITHUB_APP_TOKEN_EXPIRY_TOLERANCE_SECONDS) * 1000;

/**
 * Validates GitHub's `POST /app/installations/{id}/access_tokens` reply against the exact
 * repositories (full `owner/name` names) and permissions that were requested.
 */
export function validateGithubAccessTokenReply(
  value: unknown,
  expected: {
    repositories: readonly string[];
    permissions: Readonly<Record<string, GithubAppPermissionLevel>>;
    now: number;
  }
): GithubAccessTokenReplyValidation {
  const { repositories: requestedRepos, permissions: requestedPermissions, now } = expected;
  const shape = summarizeGithubAccessTokenReplyShape(value);
  const unverifiedToken = extractUnverifiedGithubAccessToken(value);
  const fail = (check: AccessTokenValidationFailureCheck) => ({
    ok: false as const,
    unverifiedToken,
    detail: { check, ...shape },
  });
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return fail('not_object');
  }
  if (unverifiedToken === null) {
    return fail('missing_token');
  }
  const expiresAtRaw: unknown = Reflect.get(value, 'expires_at');
  const selection: unknown = Reflect.get(value, 'repository_selection');
  const rawRepos: unknown = Reflect.get(value, 'repositories');
  const rawPermissions: unknown = Reflect.get(value, 'permissions');
  if (typeof expiresAtRaw !== 'string' || !ISO_UTC_DATETIME.test(expiresAtRaw)) {
    return fail('invalid_expiry');
  }
  const expiresAt = Date.parse(expiresAtRaw);
  if (
    !Number.isFinite(expiresAt) ||
    expiresAt <= now ||
    expiresAt > now + MAX_GITHUB_ACCESS_TOKEN_EXPIRY_MS
  ) {
    return fail('invalid_expiry');
  }
  if (new Date(expiresAt).toISOString().slice(0, 19) !== expiresAtRaw.slice(0, 19)) {
    return fail('invalid_expiry');
  }
  if (
    typeof rawPermissions !== 'object' ||
    rawPermissions === null ||
    Array.isArray(rawPermissions)
  ) {
    return fail('permissions_invalid');
  }

  const orgOnly = isOrganizationOnlyGithubAppPermissions(requestedPermissions);
  const hasReturnedRepos = Array.isArray(rawRepos) && rawRepos.length > 0;
  // GitHub omits `repositories` and grants no implicit `metadata: read` when only organization
  // permissions are requested. Any repository permission (including `metadata: read`) remains
  // forbidden when `repositories` is absent or empty.
  const isOrgOnlyUnscoped = orgOnly && !hasReturnedRepos;

  const permissions: Record<string, GithubAppPermissionLevel> = {};
  for (const name of Object.keys(rawPermissions)) {
    const level: unknown = Reflect.get(rawPermissions, name);
    if (level !== 'read' && level !== 'write') return fail('permissions_invalid');
    if (!isOrgOnlyUnscoped && name === 'metadata' && level === 'read') {
      permissions[name] = level;
      continue;
    }
    if (!Object.hasOwn(requestedPermissions, name)) return fail('extra_permission');
    if (requestedPermissions[name] !== level) return fail('permission_level_mismatch');
    permissions[name] = level;
  }
  for (const [name, level] of Object.entries(requestedPermissions)) {
    if (!Object.hasOwn(permissions, name) || permissions[name] !== level) {
      return fail('missing_permission');
    }
  }

  if (isOrgOnlyUnscoped) {
    if (rawRepos !== undefined && !Array.isArray(rawRepos)) {
      return fail('repositories_mismatch');
    }
    if (selection !== 'selected' && selection !== 'all') {
      return fail('selection_not_selected');
    }
    return {
      ok: true,
      reply: {
        token: unverifiedToken,
        expires_at: expiresAtRaw,
        permissions,
        ...(Array.isArray(rawRepos) ? { repositories: [] } : {}),
        repository_selection: selection,
      },
    };
  }

  if (selection !== 'selected') {
    return fail('selection_not_selected');
  }
  if (!Array.isArray(rawRepos)) {
    return fail('repositories_missing');
  }

  const expectedRepos = new Set(requestedRepos.map(name => name.toLowerCase()));
  const repositories: { full_name: string }[] = [];
  const seenRepos = new Set<string>();
  for (const entry of rawRepos) {
    if (typeof entry !== 'object' || entry === null) return fail('repositories_mismatch');
    const fullName: unknown = Reflect.get(entry, 'full_name');
    if (typeof fullName !== 'string' || fullName.length === 0) {
      return fail('repositories_mismatch');
    }
    const lower = fullName.toLowerCase();
    if (!expectedRepos.has(lower) || seenRepos.has(lower)) {
      return fail('repositories_mismatch');
    }
    seenRepos.add(lower);
    repositories.push({ full_name: fullName });
  }
  if (repositories.length !== expectedRepos.size) return fail('repositories_mismatch');

  return {
    ok: true,
    reply: {
      token: unverifiedToken,
      expires_at: expiresAtRaw,
      permissions,
      repositories,
      repository_selection: 'selected',
    },
  };
}

/** The GitHub App permission Security Reviews requires to read alerts and dismiss findings. */
export const SECURITY_REVIEW_GITHUB_PERMISSION = 'vulnerability_alerts' as const;

/** The permission levels that satisfy the Security Reviews permission. */
export const SECURITY_REVIEW_GITHUB_PERMISSION_LEVELS = GITHUB_APP_PERMISSION_LEVELS;

/** The permission level required to dismiss a finding upstream. */
export const SECURITY_REVIEW_GITHUB_PERMISSION_DISMISS_LEVEL: GithubAppPermissionLevel = 'write';

/** True when the permission map grants Security Reviews access at read or write level. */
export function hasSecurityReviewPermission(
  permissions: Readonly<Record<string, unknown>> | null | undefined
): boolean {
  const level = permissions?.[SECURITY_REVIEW_GITHUB_PERMISSION];
  return (SECURITY_REVIEW_GITHUB_PERMISSION_LEVELS as readonly unknown[]).includes(level);
}

/**
 * One permission map: explicit names only, each `read` or `write`. GitHub grants implicit
 * `metadata: read` only on repository-scoped installation tokens, not on organization-only tokens
 * (which omit `repositories` and `metadata: read`), and rejects `metadata: write`, so the read
 * level is the only one that name may carry.
 */
const GithubAppTokenPermissionMetadataBaseSchema = z
  .partialRecord(z.enum(GITHUB_APP_PERMISSION_NAMES), z.enum(GITHUB_APP_PERMISSION_LEVELS))
  .refine(permissions => Object.keys(permissions).length > 0, {
    message: 'at least one permission',
  })
  .refine(permissions => permissions.metadata !== 'write', {
    message: 'metadata is read-only',
  });

export const GithubAppPermissionMapSchema = GithubAppTokenPermissionMetadataBaseSchema.refine(
  permissions => Object.keys(permissions).length <= GITHUB_APP_TOKEN_MAX_PERMISSIONS,
  { message: `at most ${GITHUB_APP_TOKEN_MAX_PERMISSIONS} permissions` }
);

/**
 * Permission metadata persisted or returned by GitHub for an installation token. Unlike a request
 * map, it may carry GitHub's implicit `metadata: read` in addition to the 32 requested permissions.
 */
export const GithubAppTokenPermissionMetadataSchema = GithubAppTokenPermissionMetadataBaseSchema;

/**
 * The mint body: nothing, so the policy's whole grant is used, or a subset of it. A repository or
 * permission outside the policy's grant is refused, never widened; a permission may be narrowed
 * from `write` to `read`.
 */
export const GithubAppTokenRequestSchema = z.strictObject({
  repositories: z
    .array(GithubRepositoryNameSchema)
    .min(1)
    .max(GITHUB_APP_TOKEN_MAX_REPOSITORIES)
    .optional(),
  permissions: GithubAppPermissionMapSchema.optional(),
});

/**
 * Non-retryable: the caller holds no grant (`grant_not_allowed`), asked for more than it grants
 * (`request_exceeds_grant`), or STS's own App setup is incomplete (`not_configured`: the private
 * key or the App's installation is missing, or GitHub refused the key).
 */
export const GITHUB_APP_TOKEN_DENIED_REASONS = [
  ...CI_CALLER_DENIED_REASONS,
  'grant_not_allowed',
  'request_exceeds_grant',
  'not_configured',
] as const;

/**
 * Retryable after `retryAfterSeconds`: the workload made its policy's number of mint requests in
 * the last hour (`rate_limited`), or its GitHub run attempt made `maxPerRun` of them (`run_limit`).
 */
export const GITHUB_APP_TOKEN_LIMITED_REASONS = ['rate_limited', 'run_limit'] as const;
export type GithubAppTokenLimitedReason = (typeof GITHUB_APP_TOKEN_LIMITED_REASONS)[number];

const IssuedGithubAppTokenSchema = z.strictObject({
  status: z.literal('ok'),
  /** The installation token; mask it in the job log and pass it to the action as `token`. */
  token: z.string().min(1),
  /** GitHub's own expiry, never more than one hour after the mint. */
  expiresAt: z.iso.datetime(),
});

export const GithubAppTokenResultSchema = z.discriminatedUnion('status', [
  IssuedGithubAppTokenSchema,
  z.strictObject({
    status: z.literal('denied'),
    reason: z.enum(GITHUB_APP_TOKEN_DENIED_REASONS),
  }),
  z.strictObject({
    status: z.literal('limited'),
    reason: z.enum(GITHUB_APP_TOKEN_LIMITED_REASONS),
    retryAfterSeconds: RetryAfterSchema,
  }),
  InvalidRequestSchema,
  UnavailableSchema,
]);
export type GithubAppTokenResult = z.infer<typeof GithubAppTokenResultSchema>;

/**
 * HTTP status of a mint answer: ok 200, invalid_request 400, denied 401 (identity) or 403,
 * limited 429 and unavailable 503, both with `Retry-After`.
 */
export function githubAppTokenResultHttpStatus(
  result: GithubAppTokenResult
): 200 | 400 | 401 | 403 | 429 | 503 {
  return ciIssueResultHttpStatus(result);
}
