import { createAppAuth } from '@octokit/auth-app';
import { Octokit } from '@octokit/rest';
import { createHash } from 'node:crypto';
import * as z from 'zod';
import { classifyGitHubRateLimitPhrase } from '@kilocode/worker-utils';
import {
  GITHUB_INSTALLATION_LOGIN_REPAIR_COOLDOWN_SECONDS,
  type GitHubBrokerRejectionProvenance,
} from '@kilocode/worker-utils/github-authorization';
import type { GitHubEgressFetch } from '@kilocode/github-egress-client';
import { createGitHubEgressRoutes, type GitHubEgressRoutes } from './github-egress.js';
import { readGitTokenServiceSecret } from './secrets';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  GITHUB_TOKEN_EXPIRY_BUFFER_MS,
  hasGitHubTokenSafetyMargin,
  needsGitHubTokenRefresh,
} from './lib/github-token-expiry.js';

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
const INSTALLATION_LOGIN_REFRESH_CACHE_KEY_PREFIX = 'gh-installation-login-refresh:v1:';
const ISOLATE_TOKEN_CACHE_MAX_ENTRIES = 1_000;
const ISOLATE_TOKEN_CACHE_MAX_TTL_MS = 60_000;
const PERMISSION_CACHE_KEY_PREFIX = 'gh-permissions:v1:';
const PERMISSION_CACHE_TTL_MS = 5 * 60 * 1000;
const PERMISSION_CACHE_TTL_SECONDS = Math.floor(PERMISSION_CACHE_TTL_MS / 1000);

type MintedToken = Token & { repositoryId?: number };

type TokenCacheResult = {
  token: string;
  expiresAt: number;
  minted?: MintedToken;
};

type InstallationPermissionsL1Entry = {
  permissions: SessionRepositoryPermissions;
  cachedUntil: number;
};

type CacheEpoch = { id: number };
type CacheEpochEntry = { epoch: CacheEpoch; refs: number };
let epochSequence = 0;
function nextCacheEpoch(): CacheEpoch {
  epochSequence++;
  return { id: epochSequence };
}

type IsolateCacheState = {
  tokensL1: Map<string, Token & { cachedUntil: number }>;
  tokensInFlight: Map<string, Promise<TokenCacheResult>>;
  tokenCapacityWaiters: Map<string, Set<() => void>>;
  tokenEpochs: Map<string, CacheEpochEntry>;
  tokenInvalidationSeq: number;
  tokenInvalidationEvictedSeq: number;
  tokenInvalidations: Map<string, number>;
  tokenMutations: Map<string, Promise<void>>;
  tokenPendingInvalidations: Map<string, number>;
  permissionsL1: Map<string, InstallationPermissionsL1Entry>;
  permissionsInFlight: Map<string, Promise<SessionRepositoryPermissions>>;
  permissionCapacityWaiters: Map<string, Set<() => void>>;
  permissionEpochs: Map<string, CacheEpochEntry>;
  permissionMutations: Map<string, Promise<void>>;
  permissionPendingInvalidations: Map<string, number>;
};

const ISOLATE_CACHE_STATES = new WeakMap<object, IsolateCacheState>();

function setBoundedMapEntry<V>(map: Map<string, V>, key: string, value: V, maxEntries: number) {
  map.delete(key);
  while (map.size >= maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
  map.set(key, value);
}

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
  const text = message?.toLowerCase() ?? '';
  const signal = classifyGitHubRateLimitPhrase(text);
  if (signal === 'secondary_limit' || signal === 'abuse_detection') {
    return 'secondary_rate_limit';
  }
  if (status === 429) return 'rate_limit';
  if (text.includes('installation has been suspended')) return 'installation_suspended';
  if (text.includes('ip allow list')) return 'ip_allow_list';
  if (signal === 'primary_limit') return 'rate_limit';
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

  private isolateCacheState(): IsolateCacheState | null {
    const tokenCache = this.env.TOKEN_CACHE;
    if (!tokenCache) return null;
    const existing = ISOLATE_CACHE_STATES.get(tokenCache);
    if (existing) return existing;
    const state: IsolateCacheState = {
      tokensL1: new Map(),
      tokensInFlight: new Map(),
      tokenCapacityWaiters: new Map(),
      tokenEpochs: new Map(),
      tokenInvalidationSeq: 0,
      tokenInvalidationEvictedSeq: 0,
      tokenInvalidations: new Map(),
      tokenMutations: new Map(),
      tokenPendingInvalidations: new Map(),
      permissionsL1: new Map(),
      permissionsInFlight: new Map(),
      permissionCapacityWaiters: new Map(),
      permissionEpochs: new Map(),
      permissionMutations: new Map(),
      permissionPendingInvalidations: new Map(),
    };
    ISOLATE_CACHE_STATES.set(tokenCache, state);
    return state;
  }

  /**
   * The `request` option for an Octokit client that must carry the egress `fetch` and the
   * caller's abort signal. It returns undefined on the direct path without a signal, so the
   * client keeps its own defaults.
   *
   * When `requireNoRedirect` is set (read-only issuance), the transport forces
   * `redirect: 'manual'` and rejects any 3xx or already-followed response after cancelling
   * its body. This fails closed so a token-bearing request is never forwarded to a redirect
   * target; the safeguard is intentionally scoped to this path only.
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
    const { token } = await this.getOrMintToken(cacheKey, async () => {
      const credentials = await this.getCredentials(appType);
      return this.generateToken(numericId, credentials, { repositoryNames: [repoName] });
    });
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
    const mint = async () => {
      const generated = await this.generateToken(numericId, await this.getCredentials(appType), {
        ...(repository.id === undefined
          ? { repositoryNames: [repository.name] }
          : { repositoryIds: [repository.id] }),
        readOnly: true,
        refresh: true,
      });
      if (
        generated.repositoryId === undefined ||
        (repository.id !== undefined && repository.id !== generated.repositoryId)
      ) {
        throw new GitHubRepositoryPermissionsUnavailableError();
      }
      return { ...generated, repositoryId: generated.repositoryId };
    };
    if (repository.id !== undefined) {
      if (!Number.isSafeInteger(repository.id) || repository.id <= 0)
        throw new GitHubTokenGenerationError(undefined);
      const result = await this.getOrMintToken(cacheKey(repository.id), mint);
      return { token: result.token, repositoryId: result.minted?.repositoryId ?? repository.id };
    }
    const state = this.isolateCacheState();
    const invalidationSeqAtStart = state?.tokenInvalidationSeq ?? 0;
    const generated = await mint();
    if (!state) {
      return { token: generated.token, repositoryId: generated.repositoryId };
    }
    const key = cacheKey(generated.repositoryId);
    if (
      (state.tokenInvalidations.get(key) ?? 0) > invalidationSeqAtStart ||
      state.tokenInvalidationEvictedSeq > invalidationSeqAtStart
    ) {
      return { token: generated.token, repositoryId: generated.repositoryId };
    }
    const epoch = this.acquireEpoch(state.tokenEpochs, key);
    try {
      await this.cacheToken(key, generated.token, generated.expiresAt, state, epoch);
    } finally {
      this.releaseEpoch(state.tokenEpochs, key, epoch);
    }
    return { token: generated.token, repositoryId: generated.repositoryId };
  }

  async resolveSessionRepositoryPermissions(
    installationId: string,
    appType: GitHubAppType,
    installationPermissions: Record<string, unknown> | null
  ): Promise<SessionRepositoryPermissions> {
    const numericId = this.validateInstallationId(installationId);
    if (installationPermissions === null || Object.keys(installationPermissions).length === 0) {
      return {
        ...(await this.resolveCachedInstallationPermissions(numericId, installationId, appType)),
      };
    }
    const permissions = narrowSessionRepositoryPermissions(installationPermissions);
    if (!permissions) {
      throw new GitHubRepositoryPermissionsUnavailableError();
    }
    return permissions;
  }

  private permissionCacheKey(installationId: string, appType: GitHubAppType): string {
    return `${PERMISSION_CACHE_KEY_PREFIX}${appType}:${installationId}`;
  }

  /**
   * Epoch entries stay alive while an operation is in flight so capacity eviction of unrelated
   * keys can never be mistaken for an explicit invalidation. The map is bounded by active
   * operations and entries are removed once their last operation completes.
   */
  private acquireEpoch(epochs: Map<string, CacheEpochEntry>, key: string): CacheEpoch {
    const existing = epochs.get(key);
    if (existing) {
      existing.refs++;
      return existing.epoch;
    }
    const epoch = nextCacheEpoch();
    epochs.set(key, { epoch, refs: 1 });
    return epoch;
  }

  private releaseEpoch(epochs: Map<string, CacheEpochEntry>, key: string, epoch: CacheEpoch): void {
    const entry = epochs.get(key);
    if (!entry) return;
    if (entry.epoch === epoch) {
      entry.refs--;
      if (entry.refs <= 0) epochs.delete(key);
      return;
    }
    // The epoch was explicitly invalidated while this operation was in flight. Drop the
    // post-invalidation placeholder if no operation has joined it.
    if (entry.refs <= 0) epochs.delete(key);
  }

  private isEpochCurrent(
    epochs: Map<string, CacheEpochEntry>,
    key: string,
    epoch: CacheEpoch
  ): boolean {
    return epochs.get(key)?.epoch === epoch;
  }

  private invalidateEpoch(epochs: Map<string, CacheEpochEntry>, key: string): void {
    const existing = epochs.get(key);
    if (!existing) return;
    existing.epoch = nextCacheEpoch();
    existing.refs = 0;
  }

  private recordTokenInvalidation(state: IsolateCacheState, cacheKey: string): void {
    state.tokenInvalidationSeq++;
    state.tokenInvalidations.delete(cacheKey);
    while (state.tokenInvalidations.size >= ISOLATE_TOKEN_CACHE_MAX_ENTRIES) {
      const oldest = state.tokenInvalidations.entries().next().value;
      if (oldest === undefined) break;
      const [oldestKey, oldestSeq] = oldest;
      state.tokenInvalidations.delete(oldestKey);
      if (oldestSeq > state.tokenInvalidationEvictedSeq) {
        state.tokenInvalidationEvictedSeq = oldestSeq;
      }
    }
    state.tokenInvalidations.set(cacheKey, state.tokenInvalidationSeq);
  }

  private enqueueKeyMutation(
    mutations: Map<string, Promise<void>>,
    key: string,
    op: () => Promise<void>
  ): Promise<void> {
    const previous = mutations.get(key);
    const run = (previous ? previous.catch(() => {}) : Promise.resolve()).then(op);
    const tail = run.catch(() => {});
    mutations.set(key, tail);
    void tail.finally(() => {
      if (mutations.get(key) === tail) mutations.delete(key);
    });
    return run;
  }

  private waitForCapacitySlot(waiters: Map<string, Set<() => void>>, key: string): Promise<void> {
    return new Promise<void>(resolve => {
      let keyWaiters = waiters.get(key);
      if (!keyWaiters) {
        keyWaiters = new Set();
        waiters.set(key, keyWaiters);
      }
      keyWaiters.add(resolve);
    });
  }

  private notifyCapacityKey(waiters: Map<string, Set<() => void>>, key: string): void {
    const keyWaiters = waiters.get(key);
    if (!keyWaiters) return;
    waiters.delete(key);
    for (const resolve of keyWaiters) resolve();
  }

  private notifyNextCapacityKey(waiters: Map<string, Set<() => void>>): void {
    const nextKey = waiters.keys().next().value;
    if (nextKey === undefined) return;
    this.notifyCapacityKey(waiters, nextKey);
  }

  private getCachedL1Permissions(
    state: IsolateCacheState,
    key: string
  ): SessionRepositoryPermissions | null {
    const entry = state.permissionsL1.get(key);
    if (!entry) return null;
    if (Date.now() >= entry.cachedUntil) {
      state.permissionsL1.delete(key);
      return null;
    }
    return { ...entry.permissions };
  }

  private setL1Permissions(
    state: IsolateCacheState,
    key: string,
    permissions: SessionRepositoryPermissions,
    expiresAt: number,
    epoch?: CacheEpoch
  ): void {
    if (epoch && !this.isEpochCurrent(state.permissionEpochs, key, epoch)) return;
    const now = Date.now();
    const cachedUntil = Math.min(expiresAt, now + PERMISSION_CACHE_TTL_MS);
    if (cachedUntil <= now) return;
    setBoundedMapEntry(
      state.permissionsL1,
      key,
      { permissions: { ...permissions }, cachedUntil },
      ISOLATE_TOKEN_CACHE_MAX_ENTRIES
    );
    this.notifyCapacityKey(state.permissionCapacityWaiters, key);
  }

  private parseCachedPermissions(
    cached: unknown
  ): { permissions: SessionRepositoryPermissions; expiresAt: number } | null {
    if (cached === null || typeof cached !== 'object') return null;
    const record = cached as Record<string, unknown>;
    if (
      typeof record.expiresAt !== 'number' ||
      !Number.isFinite(record.expiresAt) ||
      !('permissions' in record)
    ) {
      return null;
    }
    const rawPermissions =
      record.permissions !== null && typeof record.permissions === 'object'
        ? (record.permissions as Record<string, unknown>)
        : null;
    const permissions = narrowSessionRepositoryPermissions(rawPermissions);
    if (!permissions || record.expiresAt <= Date.now()) return null;
    return { permissions, expiresAt: record.expiresAt };
  }

  private async resolveCachedInstallationPermissions(
    numericId: number,
    installationId: string,
    appType: GitHubAppType
  ): Promise<SessionRepositoryPermissions> {
    const cache = this.env.TOKEN_CACHE;
    const state = this.isolateCacheState();
    if (!cache || !state) {
      return this.fetchInstallationPermissions(numericId, appType);
    }
    const key = this.permissionCacheKey(installationId, appType);
    const initialL1 = this.getCachedL1Permissions(state, key);
    if (initialL1) return initialL1;
    const runFill = async (): Promise<SessionRepositoryPermissions> => {
      const epoch = this.acquireEpoch(state.permissionEpochs, key);
      try {
        const hadPendingInvalidation = (state.permissionPendingInvalidations.get(key) ?? 0) > 0;
        const cached = await cache.get(key, 'json');
        const parsed = this.parseCachedPermissions(cached);
        if (parsed) {
          if (
            !hadPendingInvalidation &&
            (state.permissionPendingInvalidations.get(key) ?? 0) === 0
          ) {
            this.setL1Permissions(state, key, parsed.permissions, parsed.expiresAt, epoch);
          }
          return { ...parsed.permissions };
        }
        const permissions = await this.fetchInstallationPermissions(numericId, appType);
        if (!this.isEpochCurrent(state.permissionEpochs, key, epoch)) return { ...permissions };
        const expiresAt = Date.now() + PERMISSION_CACHE_TTL_MS;
        await this.enqueueKeyMutation(state.permissionMutations, key, async () => {
          if (!this.isEpochCurrent(state.permissionEpochs, key, epoch)) return;
          if (expiresAt <= Date.now()) return;
          await cache.put(key, JSON.stringify({ permissions, expiresAt }), {
            expirationTtl: PERMISSION_CACHE_TTL_SECONDS,
          });
          if (!this.isEpochCurrent(state.permissionEpochs, key, epoch)) return;
          this.setL1Permissions(state, key, permissions, expiresAt, epoch);
        });
        return { ...permissions };
      } finally {
        this.releaseEpoch(state.permissionEpochs, key, epoch);
      }
    };

    let waitedForSlot = false;
    while (true) {
      const l1 = this.getCachedL1Permissions(state, key);
      if (l1) {
        if (waitedForSlot && state.permissionsInFlight.size < ISOLATE_TOKEN_CACHE_MAX_ENTRIES) {
          this.notifyNextCapacityKey(state.permissionCapacityWaiters);
        }
        return l1;
      }

      const existing = state.permissionsInFlight.get(key);
      if (existing) {
        if (waitedForSlot && state.permissionsInFlight.size < ISOLATE_TOKEN_CACHE_MAX_ENTRIES) {
          this.notifyNextCapacityKey(state.permissionCapacityWaiters);
        }
        return { ...(await existing) };
      }

      if ((state.permissionPendingInvalidations.get(key) ?? 0) > 0) {
        if (waitedForSlot && state.permissionsInFlight.size < ISOLATE_TOKEN_CACHE_MAX_ENTRIES) {
          this.notifyNextCapacityKey(state.permissionCapacityWaiters);
        }
        return runFill();
      }

      if (state.permissionsInFlight.size >= ISOLATE_TOKEN_CACHE_MAX_ENTRIES) {
        await this.waitForCapacitySlot(state.permissionCapacityWaiters, key);
        waitedForSlot = true;
        continue;
      }

      const tracked: Promise<SessionRepositoryPermissions> = runFill().finally(() => {
        if (state.permissionsInFlight.get(key) === tracked) {
          state.permissionsInFlight.delete(key);
          this.notifyNextCapacityKey(state.permissionCapacityWaiters);
        }
      });
      tracked.catch(() => {});
      state.permissionsInFlight.set(key, tracked);
      this.notifyCapacityKey(state.permissionCapacityWaiters, key);
      return tracked.then(permissions => ({ ...permissions }));
    }
  }

  private async fetchInstallationPermissions(
    numericId: number,
    appType: GitHubAppType
  ): Promise<SessionRepositoryPermissions> {
    let installationPermissions: Record<string, unknown> | null;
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
    const { token } = await this.getOrMintToken(cacheKey, async () => {
      return this.generateToken(numericId, await this.getCredentials(appType), {
        ...selection,
        permissions,
      });
    });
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
    const { token } = await this.getOrMintToken(cacheKey, async () => {
      return this.generateToken(numericId, await this.getCredentials(appType), {
        repositoryIds: ids,
      });
    });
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
    const { token } = await this.getOrMintToken(
      cacheKey,
      async () => {
        const credentials = await this.getCredentials(appType);
        return this.generateToken(numericId, credentials, {
          signal,
          allowAuthenticationRecovery,
        });
      },
      { signal, allowAuthenticationRecovery }
    );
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

  async invalidateTokenCache(cacheKey: string): Promise<void> {
    const cache = this.env.TOKEN_CACHE;
    const state = this.isolateCacheState();
    if (!cache || !state) return;
    this.recordTokenInvalidation(state, cacheKey);
    this.invalidateEpoch(state.tokenEpochs, cacheKey);
    state.tokensL1.delete(cacheKey);
    if (state.tokensInFlight.delete(cacheKey)) {
      this.notifyNextCapacityKey(state.tokenCapacityWaiters);
    }
    const kvKey = `${CACHE_KEY_PREFIX}${cacheKey}`;
    state.tokenPendingInvalidations.set(
      cacheKey,
      (state.tokenPendingInvalidations.get(cacheKey) ?? 0) + 1
    );
    try {
      await this.enqueueKeyMutation(state.tokenMutations, cacheKey, () => cache.delete(kvKey));
    } finally {
      const remaining = (state.tokenPendingInvalidations.get(cacheKey) ?? 1) - 1;
      if (remaining <= 0) {
        state.tokenPendingInvalidations.delete(cacheKey);
      } else {
        state.tokenPendingInvalidations.set(cacheKey, remaining);
      }
    }
  }

  async invalidateInstallationPermissionsCache(
    installationId: string,
    appType: GitHubAppType = 'standard'
  ): Promise<void> {
    this.validateInstallationId(installationId);
    const cache = this.env.TOKEN_CACHE;
    const state = this.isolateCacheState();
    if (!cache || !state) return;
    const key = this.permissionCacheKey(installationId, appType);
    this.invalidateEpoch(state.permissionEpochs, key);
    state.permissionsL1.delete(key);
    if (state.permissionsInFlight.delete(key)) {
      this.notifyNextCapacityKey(state.permissionCapacityWaiters);
    }
    state.permissionPendingInvalidations.set(
      key,
      (state.permissionPendingInvalidations.get(key) ?? 0) + 1
    );
    try {
      await this.enqueueKeyMutation(state.permissionMutations, key, () => cache.delete(key));
    } finally {
      const remaining = (state.permissionPendingInvalidations.get(key) ?? 1) - 1;
      if (remaining <= 0) {
        state.permissionPendingInvalidations.delete(key);
      } else {
        state.permissionPendingInvalidations.set(key, remaining);
      }
    }
  }

  private getL1Token(cacheKey: string): TokenCacheResult | null {
    const state = this.isolateCacheState();
    if (!state) return null;
    const entry = state.tokensL1.get(cacheKey);
    if (!entry) return null;
    const now = Date.now();
    if (
      now >= entry.cachedUntil ||
      !hasGitHubTokenSafetyMargin(entry.expiresAt, now, { inclusive: false })
    ) {
      state.tokensL1.delete(cacheKey);
      return null;
    }
    return { token: entry.token, expiresAt: entry.expiresAt };
  }

  private setL1Token(
    cacheKey: string,
    token: string,
    expiresAt: number,
    guard?: { state: IsolateCacheState; epoch: CacheEpoch }
  ): void {
    const state = guard?.state ?? this.isolateCacheState();
    if (!state) return;
    if (guard && !this.isEpochCurrent(state.tokenEpochs, cacheKey, guard.epoch)) return;
    const now = Date.now();
    const cachedUntil = Math.min(
      now + ISOLATE_TOKEN_CACHE_MAX_TTL_MS,
      expiresAt - GITHUB_TOKEN_EXPIRY_BUFFER_MS
    );
    if (cachedUntil <= now) return;
    setBoundedMapEntry(
      state.tokensL1,
      cacheKey,
      { token, expiresAt, cachedUntil },
      ISOLATE_TOKEN_CACHE_MAX_ENTRIES
    );
    this.notifyCapacityKey(state.tokenCapacityWaiters, cacheKey);
  }

  private async getCachedTokenFromKV(
    cacheKey: string,
    state: IsolateCacheState,
    epoch: CacheEpoch
  ): Promise<TokenCacheResult | null> {
    if (!this.env.TOKEN_CACHE) {
      return null;
    }

    const hadPendingInvalidation = (state.tokenPendingInvalidations.get(cacheKey) ?? 0) > 0;
    const key = `${CACHE_KEY_PREFIX}${cacheKey}`;
    const cached = await this.env.TOKEN_CACHE.get(key, 'json');
    const parsed = Token.safeParse(cached);
    if (!parsed.success) {
      return null;
    }

    const entry = parsed.data;
    if (needsGitHubTokenRefresh(entry.expiresAt)) {
      return null;
    }

    if (!hadPendingInvalidation && (state.tokenPendingInvalidations.get(cacheKey) ?? 0) === 0) {
      this.setL1Token(cacheKey, entry.token, entry.expiresAt, { state, epoch });
    }
    return { token: entry.token, expiresAt: entry.expiresAt };
  }

  private async getOrMintToken(
    cacheKey: string,
    mint: () => Promise<MintedToken>,
    {
      signal,
      allowAuthenticationRecovery = false,
    }: { signal?: AbortSignal; allowAuthenticationRecovery?: boolean } = {}
  ): Promise<TokenCacheResult> {
    const cache = this.env.TOKEN_CACHE;
    if (!cache) {
      const minted = await mint();
      return { token: minted.token, expiresAt: minted.expiresAt, minted };
    }

    const l1 = this.getL1Token(cacheKey);
    if (l1) return l1;

    const state = this.isolateCacheState();
    if (!state) {
      const minted = await mint();
      return { token: minted.token, expiresAt: minted.expiresAt, minted };
    }

    const runFill = async (): Promise<TokenCacheResult> => {
      const epoch = this.acquireEpoch(state.tokenEpochs, cacheKey);
      try {
        const cached = await this.getCachedTokenFromKV(cacheKey, state, epoch);
        if (cached) return cached;
        const minted = await mint();
        await this.cacheToken(cacheKey, minted.token, minted.expiresAt, state, epoch);
        return { token: minted.token, expiresAt: minted.expiresAt, minted };
      } finally {
        this.releaseEpoch(state.tokenEpochs, cacheKey, epoch);
      }
    };

    const coalesce = signal === undefined && !allowAuthenticationRecovery;
    if (!coalesce) {
      return runFill();
    }

    let waitedForSlot = false;
    while (true) {
      const l1 = this.getL1Token(cacheKey);
      if (l1) {
        if (waitedForSlot && state.tokensInFlight.size < ISOLATE_TOKEN_CACHE_MAX_ENTRIES) {
          this.notifyNextCapacityKey(state.tokenCapacityWaiters);
        }
        return l1;
      }
      const existing = state.tokensInFlight.get(cacheKey);
      if (existing) {
        if (waitedForSlot && state.tokensInFlight.size < ISOLATE_TOKEN_CACHE_MAX_ENTRIES) {
          this.notifyNextCapacityKey(state.tokenCapacityWaiters);
        }
        return existing;
      }
      if ((state.tokenPendingInvalidations.get(cacheKey) ?? 0) > 0) {
        if (waitedForSlot && state.tokensInFlight.size < ISOLATE_TOKEN_CACHE_MAX_ENTRIES) {
          this.notifyNextCapacityKey(state.tokenCapacityWaiters);
        }
        return runFill();
      }

      if (state.tokensInFlight.size >= ISOLATE_TOKEN_CACHE_MAX_ENTRIES) {
        await this.waitForCapacitySlot(state.tokenCapacityWaiters, cacheKey);
        waitedForSlot = true;
        continue;
      }

      const tracked: Promise<TokenCacheResult> = runFill().finally(() => {
        if (state.tokensInFlight.get(cacheKey) === tracked) {
          state.tokensInFlight.delete(cacheKey);
          this.notifyNextCapacityKey(state.tokenCapacityWaiters);
        }
      });
      tracked.catch(() => {});
      state.tokensInFlight.set(cacheKey, tracked);
      this.notifyCapacityKey(state.tokenCapacityWaiters, cacheKey);
      return tracked;
    }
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
      // Fail closed: only return/cache a read-only token when the provider response proves
      // repositorySelection === 'selected', a single positive repository ID, exactly
      // {contents: 'read', metadata: 'read'}, and a non-empty, unexpired token. Any broader
      // or mis-scoped token is rejected rather than trusted.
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
          : (status === 403 && message === 'Resource not accessible by integration') ||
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

  private async cacheToken(
    cacheKey: string,
    token: string,
    expiresAt: number,
    state: IsolateCacheState,
    epoch: CacheEpoch
  ): Promise<void> {
    const cache = this.env.TOKEN_CACHE;
    if (!cache) {
      return;
    }

    const remainingSeconds = Math.floor((expiresAt - Date.now()) / 1000);
    if (remainingSeconds < MIN_TTL_SECONDS) {
      return;
    }

    if (!this.isEpochCurrent(state.tokenEpochs, cacheKey, epoch)) {
      return;
    }

    const entry = { token, expiresAt } satisfies Token;
    const maxTtlSeconds = Math.floor(CACHE_TTL_MS / 1000);
    const key = `${CACHE_KEY_PREFIX}${cacheKey}`;

    await this.enqueueKeyMutation(state.tokenMutations, cacheKey, async () => {
      if (!this.isEpochCurrent(state.tokenEpochs, cacheKey, epoch)) {
        return;
      }
      const currentRemainingSeconds = Math.floor((expiresAt - Date.now()) / 1000);
      if (currentRemainingSeconds < MIN_TTL_SECONDS) {
        return;
      }
      const ttlSeconds = Math.min(maxTtlSeconds, currentRemainingSeconds);
      await cache.put(key, JSON.stringify(entry), {
        expirationTtl: ttlSeconds,
      });
      if (!this.isEpochCurrent(state.tokenEpochs, cacheKey, epoch)) {
        return;
      }
      this.setL1Token(cacheKey, token, expiresAt, { state, epoch });
    });
  }
}
