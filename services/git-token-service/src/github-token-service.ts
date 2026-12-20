import { createAppAuth } from '@octokit/auth-app';
import { Octokit } from '@octokit/rest';
import { createHash } from 'node:crypto';
import * as z from 'zod';
import {
  classifyGitHubAccessDenialBody,
  classifyGitHubInstallationDenialBody,
  classifyGitHubRateLimitBody,
  GITHUB_INSTALLATION_LOGIN_REPAIR_COOLDOWN_SECONDS,
  type GitHubBrokerRejectionProvenance,
} from '@kilocode/worker-utils/github-authorization';
import type { GitHubEgressFetch } from '@kilocode/github-egress-client';
import { createGitHubEgressRoutes, type GitHubEgressRoutes } from './github-egress.js';
import { readGitTokenServiceSecret } from './secrets';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';

type Token = z.infer<typeof Token>;
const Token = z.object({
  token: z.string(),
  expiresAt: z.number(),
});
const READ_ONLY_REPOSITORY_PERMISSIONS = { contents: 'read', metadata: 'read' } as const;
const readOnlyRepositoryTokenScope = z.object({
  permissions: z.strictObject({ contents: z.literal('read'), metadata: z.literal('read') }),
  repositorySelection: z.literal('selected'),
  repositoryIds: z.tuple([z.number().int().positive().safe()]),
});

type GitHubAppCredentials = {
  appId: string;
  privateKey: string;
};

/**
 * Type of GitHub App to use
 * - 'standard': Full-featured KiloConnect app with read/write permissions
 * - 'lite': Read-only KiloConnect-Lite app
 */
export type GitHubAppType = 'standard' | 'lite';

// GitHub's installation-token permissions parameter excludes omitted permissions.
// Session installation tokens only receive the proven repository permissions below:
// - metadata:read (repository metadata lookups)
// - contents:read|write (git clone/fetch/push, refs, signed commits)
// - pull_requests:read|write (gh pr create/view/diff/edit/comment/checkout, PR reviews)
// - issues:read|write (PR/issue comments and reactions via Issues API)
// - workflows:write (pushing commits that modify .github/workflows/*)
// - checks:read, statuses:read, actions:read (gh pr checks, gh run view/list, statusCheckRollup)
// - packages:read (read-only npm.pkg.github.com package downloads)
// All organization permissions (such as members:read) and unused or high-risk repository
// permissions (such as repository_hooks, deployments, administration, secrets) are omitted.
const SESSION_REPOSITORY_PERMISSION_CEILING = {
  actions: 'read',
  checks: 'read',
  contents: 'write',
  issues: 'write',
  metadata: 'read',
  packages: 'read',
  pull_requests: 'write',
  statuses: 'read',
  workflows: 'write',
} as const;

const sessionRepositoryPermissionInputSchema = z.object({
  actions: z.enum(['read', 'write']).optional(),
  checks: z.enum(['read', 'write']).optional(),
  contents: z.enum(['read', 'write']).optional(),
  issues: z.enum(['read', 'write']).optional(),
  metadata: z.enum(['read', 'write']).optional(),
  packages: z.enum(['read', 'write']).optional(),
  pull_requests: z.enum(['read', 'write']).optional(),
  statuses: z.enum(['read', 'write']).optional(),
  workflows: z.literal('write').optional(),
});

export type SessionRepositoryPermissions = {
  actions?: 'read';
  checks?: 'read';
  contents?: 'read' | 'write';
  issues?: 'read' | 'write';
  metadata?: 'read';
  packages?: 'read';
  pull_requests?: 'read' | 'write';
  statuses?: 'read';
  workflows?: 'write';
};
type RepositoryPermissions = SessionRepositoryPermissions;

export function narrowSessionRepositoryPermissions(
  installationPermissions: Record<string, unknown> | null
): SessionRepositoryPermissions | null {
  const parsed = sessionRepositoryPermissionInputSchema.safeParse(installationPermissions);
  if (!parsed.success) return null;
  const granted = parsed.data;
  const narrowed: SessionRepositoryPermissions = {};
  if (granted.actions !== undefined)
    narrowed.actions = SESSION_REPOSITORY_PERMISSION_CEILING.actions;
  if (granted.checks !== undefined) narrowed.checks = SESSION_REPOSITORY_PERMISSION_CEILING.checks;
  if (granted.contents !== undefined) narrowed.contents = granted.contents;
  if (granted.issues !== undefined) narrowed.issues = granted.issues;
  if (granted.metadata !== undefined) {
    narrowed.metadata = SESSION_REPOSITORY_PERMISSION_CEILING.metadata;
  }
  if (granted.packages !== undefined) {
    narrowed.packages = SESSION_REPOSITORY_PERMISSION_CEILING.packages;
  }
  if (granted.pull_requests !== undefined) narrowed.pull_requests = granted.pull_requests;
  if (granted.statuses !== undefined) {
    narrowed.statuses = SESSION_REPOSITORY_PERMISSION_CEILING.statuses;
  }
  if (granted.workflows !== undefined) narrowed.workflows = granted.workflows;
  return Object.keys(narrowed).length > 0 ? narrowed : null;
}

const CACHE_TTL_MS = 30 * 60 * 1000;
const CACHE_KEY_PREFIX = 'gh-token:';
const MIN_TTL_SECONDS = 60;
const EXPIRY_BUFFER_MS = 5 * 60 * 1000;
const INSTALLATION_LOGIN_REFRESH_CACHE_KEY_PREFIX = 'gh-installation-login-refresh:v1:';

const GitHubInstallationAccountSchema = z.object({
  account: z.object({
    login: z.string().min(1),
  }),
});

const GitHubTokenErrorSchema = z.object({
  status: z.number().int().min(400).max(599),
  response: z
    .object({
      data: z.object({ message: z.string() }),
    })
    .optional(),
});

/**
 * Closed set of causes for a failed installation-token request. A 403 or 429
 * is checked for a secondary-limit message first. Any other 403 is reported as
 * `forbidden` unless the response identifies a narrower cause, and any other
 * 429 is `rate_limit`. The GitHub response message is classified and discarded.
 */
export type GitHubTokenFailureCause =
  | 'rate_limit'
  | 'secondary_rate_limit'
  | 'installation_suspended'
  | 'ip_allow_list'
  | 'forbidden'
  | 'other';

function classifyGitHubTokenFailure(
  status: number | undefined,
  message: string | undefined
): GitHubTokenFailureCause {
  if (status !== 403 && status !== 429) return 'other';
  const text = message ?? '';
  const rateLimit = classifyGitHubRateLimitBody(text);
  if (rateLimit === 'secondary_limit' || rateLimit === 'abuse_detection') {
    return 'secondary_rate_limit';
  }
  if (status === 429) return 'rate_limit';
  const installationDenial = classifyGitHubInstallationDenialBody(text);
  if (installationDenial === 'installation_suspended') return 'installation_suspended';
  if (installationDenial === 'ip_allow_list') return 'ip_allow_list';
  if (rateLimit === 'primary_limit') return 'rate_limit';
  return 'forbidden';
}

export class GitHubTokenGenerationError extends Error {
  constructor(
    readonly status: number | undefined,
    readonly reason?: 'no_installation_found' | 'repository_not_installed',
    readonly rejectionProvenance?: GitHubBrokerRejectionProvenance,
    /** The provider response cause the token service already classified. */
    readonly causeCode?: GitHubTokenFailureCause
  ) {
    super('Failed to generate GitHub installation token');
    this.name = 'GitHubTokenGenerationError';
  }
}

export class GitHubRepositoryPermissionsUnavailableError extends Error {
  constructor() {
    super('GitHub repository permissions are unavailable; retry the request');
    this.name = 'GitHubRepositoryPermissionsUnavailableError';
  }
}

export class GitHubInstallationLoginRepairIncompleteError extends Error {
  constructor() {
    super('GitHub installation account login refresh did not complete');
    this.name = 'GitHubInstallationLoginRepairIncompleteError';
  }
}

export class GitHubTokenService {
  constructor(
    private env: CloudflareEnv,
    private readonly ctx?: SecretsExecutionContext,
    private readonly egress: GitHubEgressRoutes = createGitHubEgressRoutes(env, ctx)
  ) {}

  /**
   * The `request` option for an Octokit client that must carry the egress `fetch` and the
   * caller's abort signal. It returns undefined on the direct path without a signal, so the
   * client keeps its own defaults.
   */
  private octokitRequest(
    githubFetch: GitHubEgressFetch | null,
    signal?: AbortSignal,
    requireNoRedirect?: true
  ): InstanceType<typeof Octokit>['request'] | undefined {
    if (githubFetch === null && signal === undefined && !requireNoRedirect) return undefined;
    const transport: GitHubEgressFetch | null = requireNoRedirect
      ? async (input, init) => {
          const response = await (githubFetch ?? fetch)(input, { ...init, redirect: 'manual' });
          if (response.redirected || (response.status >= 300 && response.status < 400)) {
            await response.body?.cancel();
            throw new Error('Unexpected installation token redirect');
          }
          return response;
        }
      : githubFetch;
    return new Octokit({
      request: {
        ...(transport === null ? {} : { fetch: transport }),
        ...(signal === undefined ? {} : { signal }),
      },
    }).request;
  }

  /**
   * Get a token scoped to a specific repository.
   * @param installationId - GitHub App installation ID
   * @param repoName - Repository name (just the repo part, not owner/repo)
   * @param appType - 'standard' or 'lite'
   */
  async getTokenForRepo(
    installationId: string,
    repoName: string,
    appType: GitHubAppType = 'standard'
  ): Promise<string> {
    const numericId = this.validateInstallationId(installationId);

    // Include repo name in cache key to scope tokens per-repo
    const cacheKey = `${installationId}:${appType}:${repoName}`;
    const cached = await this.getCachedToken(cacheKey);
    if (cached) {
      return cached;
    }

    const credentials = await this.getCredentials(appType);
    const { token, expiresAt } = await this.generateToken(numericId, credentials, {
      repositoryNames: [repoName],
    });
    await this.cacheToken(cacheKey, token, expiresAt);

    return token;
  }

  async getRepositoryOnlyToken(
    installationId: string,
    repoName: string,
    appType: GitHubAppType,
    installationPermissions: Record<string, unknown> | null
  ): Promise<string> {
    return this.getRepositoryOnlyTokenForSelection(
      installationId,
      appType,
      installationPermissions,
      { repositoryNames: [repoName] },
      repoName
    );
  }

  async getRepositoryOnlyTokenForRepositoryIds(
    installationId: string,
    repositoryIds: number[],
    appType: GitHubAppType,
    installationPermissions: Record<string, unknown> | null
  ): Promise<string> {
    const ids = [...new Set(repositoryIds)].sort((left, right) => left - right);
    if (!ids.length || ids.some(id => !Number.isSafeInteger(id) || id <= 0)) {
      throw new GitHubTokenGenerationError(undefined);
    }
    return this.getRepositoryOnlyTokenForSelection(
      installationId,
      appType,
      installationPermissions,
      { repositoryIds: ids },
      `repository-ids:${ids.join(',')}`
    );
  }

  async getReadOnlyRepositoryToken(
    installationId: string,
    appType: GitHubAppType,
    repository: { name: string; id?: number }
  ): Promise<{ token: string; repositoryId: number }> {
    const numericId = this.validateInstallationId(installationId);
    const cacheKey = (id: number) =>
      `${installationId}:${appType}:repository-id:${id}:read-only:v1`;
    if (repository.id !== undefined) {
      if (!Number.isSafeInteger(repository.id) || repository.id <= 0)
        throw new GitHubTokenGenerationError(undefined);
      const token = await this.getCachedToken(cacheKey(repository.id));
      if (token) return { token, repositoryId: repository.id };
    }
    const { token, expiresAt, repositoryId } = await this.generateToken(
      numericId,
      await this.getCredentials(appType),
      {
        ...(repository.id === undefined
          ? { repositoryNames: [repository.name] }
          : { repositoryIds: [repository.id] }),
        readOnly: true,
        refresh: true,
      }
    );
    if (
      repositoryId === undefined ||
      (repository.id !== undefined && repository.id !== repositoryId)
    ) {
      throw new GitHubRepositoryPermissionsUnavailableError();
    }
    await this.cacheToken(cacheKey(repositoryId), token, expiresAt);
    return { token, repositoryId };
  }

  async resolveSessionRepositoryPermissions(
    installationId: string,
    appType: GitHubAppType,
    installationPermissions: Record<string, unknown> | null
  ): Promise<SessionRepositoryPermissions> {
    const numericId = this.validateInstallationId(installationId);
    if (installationPermissions === null || Object.keys(installationPermissions).length === 0) {
      try {
        const credentials = await this.getCredentials(appType);
        const auth = createAppAuth(credentials);
        const { token } = await auth({ type: 'app' });
        const githubFetch = await this.egress.forInstallation(String(numericId));
        const octokit = new Octokit({
          auth: token,
          ...(githubFetch === null ? {} : { request: { fetch: githubFetch } }),
        });
        const { data } = await octokit.apps.getInstallation({ installation_id: numericId });
        installationPermissions = data.permissions ?? null;
      } catch {
        throw new GitHubRepositoryPermissionsUnavailableError();
      }
    }
    const permissions = narrowSessionRepositoryPermissions(installationPermissions);
    if (!permissions) {
      throw new GitHubRepositoryPermissionsUnavailableError();
    }
    return permissions;
  }

  private async getRepositoryOnlyTokenForSelection(
    installationId: string,
    appType: GitHubAppType,
    installationPermissions: Record<string, unknown> | null,
    selection: { repositoryNames: string[] } | { repositoryIds: number[] },
    selectionKey: string
  ): Promise<string> {
    const numericId = this.validateInstallationId(installationId);
    const permissions = await this.resolveSessionRepositoryPermissions(
      installationId,
      appType,
      installationPermissions
    );
    const permissionKey = createHash('sha256').update(JSON.stringify(permissions)).digest('hex');
    const cacheKey = `${installationId}:${appType}:${selectionKey}:repository-only:v2:${permissionKey}`;
    const cached = await this.getCachedToken(cacheKey);
    if (cached) return cached;
    const { token, expiresAt } = await this.generateToken(
      numericId,
      await this.getCredentials(appType),
      {
        ...selection,
        permissions,
      }
    );
    await this.cacheToken(cacheKey, token, expiresAt);
    return token;
  }

  async getTokenForRepositoryIds(
    installationId: string,
    repositoryIds: number[],
    appType: GitHubAppType = 'standard'
  ): Promise<string> {
    const numericId = this.validateInstallationId(installationId);
    const ids = [...new Set(repositoryIds)].sort((left, right) => left - right);
    if (!ids.length || ids.some(id => !Number.isSafeInteger(id) || id <= 0))
      throw new GitHubTokenGenerationError(undefined);
    const cacheKey = `${installationId}:${appType}:repository-ids:${ids.join(',')}`;
    const cached = await this.getCachedToken(cacheKey);
    if (cached) return cached;
    const { token, expiresAt } = await this.generateToken(
      numericId,
      await this.getCredentials(appType),
      {
        repositoryIds: ids,
      }
    );
    await this.cacheToken(cacheKey, token, expiresAt);
    return token;
  }

  async getFreshTokenForRepositorySelection(
    installationId: string,
    appType: GitHubAppType,
    selection: { repositoryNames: string[] } | { repositoryIds: number[] },
    signal: AbortSignal
  ): Promise<string> {
    const { token } = await this.generateToken(
      this.validateInstallationId(installationId),
      await this.getCredentials(appType),
      { ...selection, permissions: { metadata: 'read' }, signal, refresh: true }
    );
    return token;
  }

  async refreshInstallationAccountLoginIfDue(
    installationId: string,
    appType: GitHubAppType = 'standard',
    requestTimeoutMs?: number
  ): Promise<string | null> {
    const cache = this.env.TOKEN_CACHE;
    if (!cache)
      return this.fetchInstallationAccountLogin(installationId, appType, requestTimeoutMs);

    const cooldownKey = `${INSTALLATION_LOGIN_REFRESH_CACHE_KEY_PREFIX}${appType}:${installationId}`;
    const attempt = await cache.get(cooldownKey);
    if (attempt !== null) {
      const login = await cache.get(`${cooldownKey}:result:${attempt}`);
      if (login === null) throw new GitHubInstallationLoginRepairIncompleteError();
      return login || null;
    }

    const attemptId = crypto.randomUUID();
    const expirationTtl = GITHUB_INSTALLATION_LOGIN_REPAIR_COOLDOWN_SECONDS;
    await cache.put(cooldownKey, attemptId, { expirationTtl });
    const login = await this.fetchInstallationAccountLogin(
      installationId,
      appType,
      requestTimeoutMs
    );
    // KV allows one write per key per second. Tie the result to this attempt on a separate key.
    await cache.put(`${cooldownKey}:result:${attemptId}`, login ?? '', { expirationTtl });
    return login;
  }

  private async fetchInstallationAccountLogin(
    installationId: string,
    appType: GitHubAppType,
    requestTimeoutMs?: number
  ): Promise<string | null> {
    try {
      const numericId = this.validateInstallationId(installationId);
      const credentials = await this.getCredentials(appType);
      const auth = createAppAuth({
        appId: credentials.appId,
        privateKey: credentials.privateKey,
      });
      const { token } = await auth({ type: 'app' });
      const silent = () => {};
      const githubFetch = await this.egress.forInstallation(String(numericId));
      const octokit = new Octokit({
        auth: token,
        log: { debug: silent, info: silent, warn: silent, error: silent },
        ...(githubFetch === null ? {} : { request: { fetch: githubFetch } }),
      });
      const installation = await octokit.apps
        .getInstallation({
          installation_id: numericId,
          ...(requestTimeoutMs === undefined
            ? {}
            : { request: { signal: AbortSignal.timeout(requestTimeoutMs) } }),
        })
        .catch((error: unknown) => {
          if (GitHubTokenErrorSchema.pick({ status: true }).safeParse(error).data?.status === 404)
            return null;
          throw error;
        });
      return installation
        ? GitHubInstallationAccountSchema.parse(installation.data).account.login
        : null;
    } catch (error) {
      console.warn(
        JSON.stringify({
          message: 'Failed to refresh GitHub installation account login',
          reason: error instanceof z.ZodError ? 'invalid_response' : 'request_failed',
          appType,
        })
      );
      throw new GitHubInstallationLoginRepairIncompleteError();
    }
  }

  /**
   * Get a token for the entire installation (not scoped to a specific repo).
   * Use getTokenForRepo when you know the specific repository.
   *
   * `allowAuthenticationRecovery` is set only after the caller admitted an association marked
   * `auth_invalid_at` for an already-authorized recovery mint. It keeps an enrolled installation
   * on the egress when the association is otherwise active.
   */
  async getToken(
    installationId: string,
    appType: GitHubAppType = 'standard',
    signal?: AbortSignal,
    allowAuthenticationRecovery = false
  ): Promise<string> {
    const numericId = this.validateInstallationId(installationId);

    const cacheKey = `${installationId}:${appType}`;
    const cached = await this.getCachedToken(cacheKey);
    if (cached) {
      return cached;
    }

    const credentials = await this.getCredentials(appType);
    const { token, expiresAt } = await this.generateToken(numericId, credentials, {
      signal,
      allowAuthenticationRecovery,
    });
    await this.cacheToken(cacheKey, token, expiresAt);

    return token;
  }

  private async getCredentials(appType: GitHubAppType): Promise<GitHubAppCredentials> {
    if (appType === 'lite') {
      const appId = this.env.GITHUB_LITE_APP_ID;
      const privateKeyRaw = await readGitTokenServiceSecret(
        this.env,
        'GITHUB_LITE_APP_PRIVATE_KEY',
        this.ctx
      );
      if (!appId || !privateKeyRaw) {
        throw new Error('GitHub Lite App credentials not configured');
      }
      return {
        appId,
        privateKey: privateKeyRaw.replace(/\\n/g, '\n'),
      };
    }

    const appId = this.env.GITHUB_APP_ID;
    const privateKeyRaw = await readGitTokenServiceSecret(
      this.env,
      'GITHUB_APP_PRIVATE_KEY',
      this.ctx
    );
    if (!appId || !privateKeyRaw) {
      throw new Error('GitHub App credentials not configured');
    }

    return {
      appId,
      privateKey: privateKeyRaw.replace(/\\n/g, '\n'),
    };
  }

  private validateInstallationId(installationId: string): number {
    const numericId = Number(installationId);
    const isValid = Number.isInteger(numericId) && numericId > 0;
    if (!isValid) {
      throw new Error(`Invalid GitHub installation ID: ${installationId}`);
    }
    return numericId;
  }

  private async getCachedToken(cacheKey: string): Promise<string | null> {
    if (!this.env.TOKEN_CACHE) {
      return null;
    }

    const key = `${CACHE_KEY_PREFIX}${cacheKey}`;
    const cached = await this.env.TOKEN_CACHE.get(key, 'json');
    const parsed = Token.safeParse(cached);
    if (!parsed.success) {
      return null;
    }

    const entry = parsed.data;
    if (entry.expiresAt - Date.now() < EXPIRY_BUFFER_MS) {
      return null;
    }

    return entry.token;
  }

  private async generateToken(
    installationId: number,
    credentials: GitHubAppCredentials,
    {
      repositoryNames,
      permissions,
      repositoryIds,
      signal,
      refresh,
      readOnly,
      allowAuthenticationRecovery = false,
    }: {
      repositoryNames?: string[];
      permissions?: RepositoryPermissions;
      repositoryIds?: number[];
      signal?: AbortSignal;
      refresh?: true;
      readOnly?: true;
      allowAuthenticationRecovery?: boolean;
    }
  ): Promise<Token & { repositoryId?: number }> {
    try {
      const githubFetch = await this.egress.forInstallation(String(installationId), {
        allowAuthenticationRecovery,
        ...(signal === undefined ? {} : { signal }),
      });
      const request = this.octokitRequest(githubFetch, signal, readOnly);
      const auth = createAppAuth({
        appId: credentials.appId,
        privateKey: credentials.privateKey,
        installationId,
        ...(request === undefined ? {} : { request }),
      });

      const result = await auth({
        type: 'installation',
        repositoryNames,
        ...(readOnly
          ? { permissions: READ_ONLY_REPOSITORY_PERMISSIONS }
          : permissions
            ? { permissions }
            : {}),
        ...(repositoryIds ? { repositoryIds } : {}),
        ...(refresh ? { refresh } : {}),
      });
      const token = {
        token: result.token,
        expiresAt: new Date(result.expiresAt).getTime(),
      };
      if (!readOnly) return token;
      const scoped = readOnlyRepositoryTokenScope.safeParse(result);
      if (!scoped.success || !token.token || !(token.expiresAt > Date.now()))
        throw new GitHubRepositoryPermissionsUnavailableError();
      return { ...token, repositoryId: scoped.data.repositoryIds[0] };
    } catch (error) {
      if (error instanceof GitHubRepositoryPermissionsUnavailableError) throw error;
      const parsed = GitHubTokenErrorSchema.safeParse(error);
      const status = parsed.success ? parsed.data.status : undefined;
      const message = parsed.success ? parsed.data.response?.data.message : undefined;
      const causeCode = classifyGitHubTokenFailure(status, message);
      const reason =
        status === 404
          ? 'no_installation_found'
          : (status === 403 &&
                message !== undefined &&
                classifyGitHubAccessDenialBody(message) === 'installation_token_denied') ||
              (status === 422 &&
                message ===
                  'There is at least one repository that does not exist or is not accessible to the parent installation.')
            ? 'repository_not_installed'
            : undefined;
      const classifiedDenial =
        reason !== undefined ||
        causeCode === 'ip_allow_list' ||
        causeCode === 'installation_suspended';
      const log = classifiedDenial ? console.warn : console.error;
      log(
        JSON.stringify({
          message: 'Failed to generate GitHub installation token',
          status,
          reason,
          causeCode,
        })
      );
      throw new GitHubTokenGenerationError(
        status,
        reason,
        status === 404 ? 'installation_token_http404' : undefined,
        causeCode
      );
    }
  }

  private async cacheToken(cacheKey: string, token: string, expiresAt: number): Promise<void> {
    if (!this.env.TOKEN_CACHE) {
      return;
    }

    const remainingSeconds = Math.floor((expiresAt - Date.now()) / 1000);
    if (remainingSeconds < MIN_TTL_SECONDS) {
      return;
    }

    const entry = { token, expiresAt } satisfies Token;
    const maxTtlSeconds = Math.floor(CACHE_TTL_MS / 1000);
    const ttlSeconds = Math.min(maxTtlSeconds, remainingSeconds);
    const key = `${CACHE_KEY_PREFIX}${cacheKey}`;

    await this.env.TOKEN_CACHE.put(key, JSON.stringify(entry), {
      expirationTtl: ttlSeconds,
    });
  }
}
