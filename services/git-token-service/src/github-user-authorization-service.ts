import { getWorkerDb } from '@kilocode/db/client';
import {
  kilocode_users,
  user_github_app_tokens,
  user_github_forge_grants,
} from '@kilocode/db/schema';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  GitHubIdentityConflictError,
  isExpiredProvidedToken,
  lockGitHubIdentity,
  lockGitHubGrant,
  type GitHubIdentityPrecondition,
} from '@kilocode/db/github-identity';
import { and, eq, exists, getTableColumns, isNull, lte, or, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { readBoundedJsonBody } from './lib/bounded-read.js';
import { buildGitHubRepositoryApiUrl, resolveGitHubApiBaseUrl } from './lib/github-api-url.js';
import { GITHUB_TOKEN_EXPIRY_BUFFER_MS as EXPIRY_MS } from './lib/github-token-expiry.js';
import { isLastUsedAtFresh, lastUsedAtStaleBefore } from './lib/last-used-at.js';
import {
  claimRefreshLease,
  newGitHubDisconnectReservationId,
  releaseRefreshLease,
} from './lib/oauth-refresh-lease.js';
import {
  GITHUB_LEASE_COMMIT_WAIT_BUDGET_MS,
  GitHubAppCredentialLifecycle,
  CredentialSelectionError,
  GitHubCredentialTemporaryError,
  type AuthorizationRow,
  type GitHubAppCredentials,
  type GitHubUserAuthorizationEnv,
} from './github-app-credential-lifecycle.js';
import {
  parseOpenSshEd25519PrivateKey,
  signGitCommitSshSig,
  validateGitCommitForSigning,
  type GitCommitValidationFailureReason,
  type ParsedOpenSshEd25519PrivateKey,
} from '@kilocode/encryption/ssh-signing';
import type {
  GitHubUserAccessTokenOp,
  GitHubUserAccessTokenResponse,
} from '@kilocode/worker-utils/github-authorization';
import { availableAccountCondition } from './account-availability.js';
import {
  COMMIT_SIGNING_KMS_BUDGET_MS,
  KmsCommitSigningError,
  createGitHubCommitSignerFromEnv,
  type KmsCommitSigner,
} from './github-commit-signing-kms.js';
import { logPersonalCommitSigningAllowlistUnavailable } from './github-personal-commit-signing.js';
import {
  buildPersonalCommitSigningMembershipQuery,
  resolveGitHubPersonalCommitSigningAllowlist,
} from '@kilocode/worker-utils/personal-commit-signing';

export type GitAuthorConfig = {
  name: string;
  email: string;
};

/** The public half of a stored signing key, with the exact committer address it signs for. */
export type GitHubCommitSigningGrant = {
  authorizationId: string;
  githubUserId: string;
  connectionGeneration: string;
  signingKeyVersion: number;
  publicKey: string;
  email: string;
};

export type GitHubCommitSigningFailureReason =
  | 'not_connected'
  | 'stale_grant'
  | 'feature_disabled'
  | 'key_unavailable'
  | 'key_mismatch'
  | 'sign_failed'
  | 'signing_unavailable'
  | GitCommitValidationFailureReason;

export type GitHubCommitSigningResult =
  | { ok: true; signature: string }
  | { ok: false; reason: GitHubCommitSigningFailureReason };

export type ManagedGitHubFallbackReason =
  | 'no_user_authorization'
  | 'revoked'
  | 'refresh_failed'
  | 'insufficient_user_access'
  | 'credential_unreadable'
  | 'credential_configuration_error';

/** Validated repository identity from the push-permission probe. */
export type GitHubProbedRepositoryMetadata = {
  id: number;
  nodeId: string;
};

export type UserAuthorizationSelection =
  | {
      selected: true;
      token: string;
      gitAuthor: GitAuthorConfig;
      credentialSource: 'github_app' | 'provided_token';
      /** Validated repository identity from the push-permission probe, when present. */
      repository?: GitHubProbedRepositoryMetadata;
      /** Present only for a non-task-scoped personal grant with a stored signing key. */
      gitSigning?: GitHubCommitSigningGrant;
    }
  | { selected: false; reason: ManagedGitHubFallbackReason };

export type { GitHubUserAccessTokenOp };
export type GitHubUserAccessTokenResult = GitHubUserAccessTokenResponse;

export type GitHubUserAccessTokenTransientReason = 'temporarily_unavailable';

const GITHUB_USER_AUTHORIZATION_REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_REPO_PUSH_PERMISSION_CACHE_MAX_ENTRIES = 1000;
const DEFAULT_REPO_PUSH_PERMISSION_CACHE_TTL_MS = 60_000;
const RepositoryAccessSchema = z.object({
  full_name: z.string().min(1),
  permissions: z.object({ push: z.boolean() }),
  id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  node_id: z.string().min(1).optional(),
});

type WorkerDb = ReturnType<typeof getWorkerDb>;

function availableKiloAccount(db: Pick<WorkerDb, 'select'>, userId: string) {
  return exists(
    db
      .select({ id: kilocode_users.id })
      .from(kilocode_users)
      .where(and(eq(kilocode_users.id, userId), availableAccountCondition()))
  );
}

function personalCommitSigningAllowlistForUser(
  env: GitHubUserAuthorizationEnv,
  kiloUserId: string
) {
  return resolveGitHubPersonalCommitSigningAllowlist({
    enabledUserIds: env.GITHUB_PERSONAL_COMMIT_SIGNING_ENABLED_USER_IDS,
    enabledOrganizationIds: env.GITHUB_PERSONAL_COMMIT_SIGNING_ENABLED_ORG_IDS,
    kiloUserId,
  });
}

function personalCommitSigningMembershipExists(
  db: Pick<WorkerDb, 'select'>,
  kiloUserId: string,
  organizationIds: readonly string[]
) {
  return exists(buildPersonalCommitSigningMembershipQuery(db, kiloUserId, organizationIds));
}

function personalCommitSigningMembershipSelection(
  db: Pick<WorkerDb, 'select'>,
  kiloUserId: string,
  organizationIds: readonly string[],
  guarded: boolean
) {
  const membership = personalCommitSigningMembershipExists(db, kiloUserId, organizationIds);
  if (!guarded) return sql<boolean>`${membership}`.as('personal_commit_signing_member');
  return sql<boolean>`case when ${user_github_app_tokens.signing_public_key} is not null
    and (${user_github_app_tokens.signing_key_encrypted} is not null
      or ${user_github_app_tokens.signing_key_kms_key_arn} is not null)
    and ${user_github_app_tokens.signing_key_version} > 0
    and ${user_github_app_tokens.connection_generation} is not null
    then ${membership}
    else false end`.as('personal_commit_signing_member');
}

export type GitHubRepoPushPermissionProbeResult =
  | { ok: true; repository?: GitHubProbedRepositoryMetadata }
  | { ok: false; selection: Extract<UserAuthorizationSelection, { selected: false }> };

export type GitHubRepoPushPermissionCache = {
  get(key: string): boolean;
  getRepository(key: string): GitHubProbedRepositoryMetadata | undefined;
  set(key: string, authorizationId: string, repository?: GitHubProbedRepositoryMetadata): void;
  invalidateAuthorization(authorizationId: string): void;
  clear(): void;
  getOrProbe?(
    key: string,
    authorizationId: string,
    probe: () => Promise<GitHubRepoPushPermissionProbeResult>
  ): Promise<GitHubRepoPushPermissionProbeResult>;
};

export function createGitHubRepoPushPermissionCache(
  options: { maxEntries?: number; ttlMs?: number } = {}
): GitHubRepoPushPermissionCache {
  const maxEntries = Math.max(
    1,
    Math.floor(options.maxEntries ?? DEFAULT_REPO_PUSH_PERMISSION_CACHE_MAX_ENTRIES)
  );
  const ttlMs = Math.max(0, options.ttlMs ?? DEFAULT_REPO_PUSH_PERMISSION_CACHE_TTL_MS);
  const entries = new Map<
    string,
    { authorizationId: string; expiresAt: number; repository?: GitHubProbedRepositoryMetadata }
  >();
  const inFlight = new Map<
    string,
    { authorizationId: string; promise: Promise<GitHubRepoPushPermissionProbeResult> }
  >();

  function getLiveEntry(key: string, refreshRecency: boolean) {
    const entry = entries.get(key);
    if (!entry) return undefined;
    if (Date.now() >= entry.expiresAt) {
      entries.delete(key);
      return undefined;
    }
    if (refreshRecency) {
      // Refresh recency without extending the insertion-based expiry.
      entries.delete(key);
      entries.set(key, entry);
    }
    return entry;
  }

  function setEntry(
    key: string,
    authorizationId: string,
    repository: GitHubProbedRepositoryMetadata | undefined
  ) {
    entries.delete(key);
    entries.set(key, {
      authorizationId,
      expiresAt: Date.now() + ttlMs,
      ...(repository === undefined ? {} : { repository }),
    });
    while (entries.size > maxEntries) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      entries.delete(oldest);
    }
  }

  return {
    get(key) {
      return getLiveEntry(key, true) !== undefined;
    },
    getRepository(key) {
      return getLiveEntry(key, false)?.repository;
    },
    set(key, authorizationId, repository) {
      setEntry(key, authorizationId, repository);
    },
    async getOrProbe(key, authorizationId, probe) {
      const cached = getLiveEntry(key, true);
      if (cached) {
        return cached.repository === undefined
          ? { ok: true }
          : { ok: true, repository: cached.repository };
      }
      const existing = inFlight.get(key);
      if (existing?.authorizationId === authorizationId) {
        return existing.promise;
      }
      if (existing !== undefined || inFlight.size >= maxEntries) {
        // Overflow probes are untracked, so they must not write cache entries:
        // another probe for the same key may start later and complete first.
        return probe();
      }
      const entry = { authorizationId } as {
        authorizationId: string;
        promise: Promise<GitHubRepoPushPermissionProbeResult>;
      };
      entry.promise = (async () => {
        // Yield before invoking the probe so the entry is visible to concurrent callers.
        await Promise.resolve();
        try {
          const result = await probe();
          if (result.ok && ttlMs > 0 && inFlight.get(key) === entry) {
            setEntry(key, authorizationId, result.repository);
          }
          return result;
        } finally {
          if (inFlight.get(key) === entry) inFlight.delete(key);
        }
      })();
      inFlight.set(key, entry);
      return entry.promise;
    },
    invalidateAuthorization(authorizationId) {
      for (const [key, entry] of entries) {
        if (entry.authorizationId === authorizationId) entries.delete(key);
      }
      for (const [key, entry] of inFlight) {
        if (entry.authorizationId === authorizationId) inFlight.delete(key);
      }
    },
    clear() {
      entries.clear();
      inFlight.clear();
    },
  };
}

const defaultGitHubRepoPushPermissionCache = createGitHubRepoPushPermissionCache();

export function invalidateGitHubRepoPushPermissionCacheForAuthorization(
  authorizationId: string
): void {
  defaultGitHubRepoPushPermissionCache.invalidateAuthorization(authorizationId);
}

export function clearGitHubRepoPushPermissionCache(): void {
  defaultGitHubRepoPushPermissionCache.clear();
}

export type GitHubUserAuthorizationDependencies = {
  /** Test seam: a simulated KMS commit signer. */
  kmsCommitSigner?: KmsCommitSigner;
  /** Test seam: override the shared KMS deadline budget (defaults to 10 seconds). */
  kmsSignBudgetMs?: number;
  /** Test seam: override the shared repository push-permission cache. */
  repoPushPermissionCache?: GitHubRepoPushPermissionCache;
};

async function lockGitHubIdentityAndGrant(
  tx: Parameters<typeof lockGitHubIdentity>[0],
  kiloUserId: string,
  expected: GitHubIdentityPrecondition
): Promise<AuthorizationRow | undefined> {
  let authorization = await lockGitHubIdentity(tx, kiloUserId, expected);
  if (!authorization) return undefined;
  await lockGitHubGrant(tx, authorization.github_user_id);
  authorization = await lockGitHubIdentity(tx, kiloUserId, expected);
  if (!authorization) throw new GitHubIdentityConflictError();
  return authorization;
}

export class GitHubUserAuthorizationService extends GitHubAppCredentialLifecycle {
  constructor(
    env: GitHubUserAuthorizationEnv,
    ctx?: SecretsExecutionContext,
    private readonly dependencies?: GitHubUserAuthorizationDependencies
  ) {
    super(env, ctx);
  }

  async selectUserAuthorization(params: {
    userId: string;
    githubRepo: string;
    /** A v2 capability may carry signing; a task-scoped capability never does. */
    allowCommitSigning?: boolean;
  }): Promise<UserAuthorizationSelection> {
    if (!this.env.HYPERDRIVE) {
      return { selected: false, reason: 'refresh_failed' };
    }
    const repoParts = params.githubRepo.split('/');
    if (
      repoParts.length !== 2 ||
      repoParts.some(part => part.length === 0 || part === '.' || part === '..')
    ) {
      return { selected: false, reason: 'insufficient_user_access' };
    }
    const [owner, repo] = repoParts as [string, string];
    const allowlist = personalCommitSigningAllowlistForUser(this.env, params.userId);
    const membershipOrganizationIds =
      params.allowCommitSigning === true && allowlist.decision === 'organization_membership'
        ? allowlist.organizationIds
        : undefined;
    const db = getWorkerDb(this.env.HYPERDRIVE.connectionString, { statement_timeout: 10_000 });
    const baseAuthorizationSelection = getTableColumns(user_github_app_tokens);
    let membershipLookupFailed = false;
    // Membership lookup errors must only withhold the signing grant, never
    // fail the whole authorization selection (and its fallback path).
    const queryAuthorization = async (
      where: SQL | undefined
    ): Promise<
      Array<typeof user_github_app_tokens.$inferSelect & { personalCommitSigningMember?: boolean }>
    > => {
      if (membershipOrganizationIds !== undefined && !membershipLookupFailed) {
        try {
          return await db
            .select({
              ...baseAuthorizationSelection,
              personalCommitSigningMember: personalCommitSigningMembershipSelection(
                db,
                params.userId,
                membershipOrganizationIds,
                true
              ),
            })
            .from(user_github_app_tokens)
            .where(where)
            .limit(1);
        } catch {
          logPersonalCommitSigningAllowlistUnavailable('membership_lookup_failed');
          membershipLookupFailed = true;
        }
      }
      return db
        .select(baseAuthorizationSelection)
        .from(user_github_app_tokens)
        .where(where)
        .limit(1);
    };
    let [authorization] = await queryAuthorization(
      and(
        eq(user_github_app_tokens.kilo_user_id, params.userId),
        eq(user_github_app_tokens.github_app_type, 'standard'),
        availableKiloAccount(db, params.userId)
      )
    );
    if (!authorization) return { selected: false, reason: 'no_user_authorization' };
    if (
      authorization.revoked_at ||
      isExpiredProvidedToken(authorization.credential_source, authorization.access_token_expires_at)
    ) {
      this.invalidateCredentialCaches(authorization.id);
      return { selected: false, reason: 'revoked' };
    }

    let refreshedToken: string | undefined;
    try {
      if (
        authorization.credential_source === 'github_app' &&
        new Date(authorization.access_token_expires_at ?? 0).getTime() - Date.now() < EXPIRY_MS
      ) {
        const refreshResult = await this.refreshAuthorizationWithLock(db, authorization);
        if (refreshResult === 'terminal_rejection') {
          await this.revokeCurrentGeneration(db, authorization, 'github_token_rejected');
          return { selected: false, reason: 'revoked' };
        }
        if (refreshResult === 'transient_failure') {
          return { selected: false, reason: 'refresh_failed' };
        }
        const [reloaded] = await queryAuthorization(
          and(
            eq(user_github_app_tokens.id, authorization.id),
            availableKiloAccount(db, params.userId)
          )
        );
        if (!reloaded || reloaded.revoked_at) {
          this.invalidateCredentialCaches(authorization.id);
          return { selected: false, reason: 'no_user_authorization' };
        }
        if (
          typeof refreshResult === 'object' &&
          reloaded.id === refreshResult.authorization.id &&
          reloaded.credential_version === refreshResult.authorization.credential_version
        ) {
          refreshedToken = refreshResult.accessToken;
        }
        authorization = reloaded;
      }

      const token = refreshedToken ?? (await this.decryptCredential(authorization, 'access'));
      // Same base override the PR-review client honors (apps/web), so a dev
      // stub serving api.github.com is probed through the stub instead of
      // rejecting the stub token against real GitHub and revoking the row. An
      // empty override counts as unset — `.dev.vars.example` ships
      // `GITHUB_API_BASE_URL=`, and `??` would keep it, making the probe target
      // a relative URL.
      const apiBaseUrl = resolveGitHubApiBaseUrl(this.env.GITHUB_API_BASE_URL);
      const pushPermissionCache = this.repoPushPermissionCache();
      const pushPermissionCacheKey = JSON.stringify([
        apiBaseUrl,
        authorization.id,
        authorization.credential_version,
        authorization.connection_generation ?? '',
        authorization.credential_source,
        authorization.github_user_id,
        `${owner}/${repo}`.toLowerCase(),
      ]);
      const probePushPermission = async (): Promise<GitHubRepoPushPermissionProbeResult> => {
        const endpoint = buildGitHubRepositoryApiUrl(owner, repo, apiBaseUrl);
        let response: Response;
        try {
          response = await fetch(endpoint, {
            redirect: 'manual',
            signal: AbortSignal.timeout(GITHUB_USER_AUTHORIZATION_REQUEST_TIMEOUT_MS),
            headers: {
              Accept: 'application/vnd.github+json',
              Authorization: `Bearer ${token}`,
              'User-Agent': 'Kilo-Git-Token-Service',
            },
          });
        } catch {
          return {
            ok: false,
            selection: { selected: false, reason: 'insufficient_user_access' },
          };
        }
        if (response.status === 401) {
          await this.revokeCurrentGeneration(db, authorization, 'github_token_rejected');
          try {
            await response.body?.cancel();
          } catch {
            // A failed body cancellation must not change the revocation outcome.
          }
          return { ok: false, selection: { selected: false, reason: 'revoked' } };
        }
        if (response.status !== 200) {
          try {
            await response.body?.cancel();
          } catch {
            // A failed body cancellation still fails closed.
          }
          return {
            ok: false,
            selection: { selected: false, reason: 'insufficient_user_access' },
          };
        }

        let repositoryBody: unknown;
        try {
          repositoryBody = response.body && (await readBoundedJsonBody(response.body, 64 * 1024));
        } catch {
          return {
            ok: false,
            selection: { selected: false, reason: 'insufficient_user_access' },
          };
        }
        const repositoryAccess = RepositoryAccessSchema.safeParse(repositoryBody);
        if (
          !repositoryAccess.success ||
          !repositoryAccess.data.permissions.push ||
          repositoryAccess.data.full_name.toLowerCase() !== `${owner}/${repo}`.toLowerCase()
        ) {
          return {
            ok: false,
            selection: { selected: false, reason: 'insufficient_user_access' },
          };
        }
        const repository =
          repositoryAccess.data.id !== undefined && repositoryAccess.data.node_id !== undefined
            ? { id: repositoryAccess.data.id, nodeId: repositoryAccess.data.node_id }
            : undefined;
        return repository === undefined ? { ok: true } : { ok: true, repository };
      };
      let probedRepository: GitHubProbedRepositoryMetadata | undefined;
      if (pushPermissionCache.getOrProbe) {
        const probeResult = await pushPermissionCache.getOrProbe(
          pushPermissionCacheKey,
          authorization.id,
          probePushPermission
        );
        if (!probeResult.ok) return probeResult.selection;
        probedRepository = probeResult.repository;
      } else if (pushPermissionCache.get(pushPermissionCacheKey)) {
        probedRepository = pushPermissionCache.getRepository(pushPermissionCacheKey);
      } else {
        const probeResult = await probePushPermission();
        if (!probeResult.ok) return probeResult.selection;
        probedRepository = probeResult.repository;
        pushPermissionCache.set(pushPermissionCacheKey, authorization.id, probedRepository);
      }

      const now = Date.now();
      if (!isLastUsedAtFresh(authorization.last_used_at, now)) {
        const staleBefore = lastUsedAtStaleBefore(now);
        await db
          .update(user_github_app_tokens)
          .set({ last_used_at: new Date(now).toISOString() })
          .where(
            and(
              eq(user_github_app_tokens.id, authorization.id),
              or(
                isNull(user_github_app_tokens.last_used_at),
                lte(user_github_app_tokens.last_used_at, staleBefore)
              )
            )
          );
      }
      const email = `${authorization.github_user_id}+${authorization.github_login}@users.noreply.github.com`;
      const membershipAllowsSigning =
        allowlist.decision === 'enabled' ||
        (allowlist.decision === 'organization_membership' &&
          (authorization as { personalCommitSigningMember?: boolean })
            .personalCommitSigningMember === true);
      let gitSigning: GitHubCommitSigningGrant | undefined;
      if (
        params.allowCommitSigning === true &&
        authorization.signing_public_key !== null &&
        (authorization.signing_key_encrypted !== null ||
          authorization.signing_key_kms_key_arn !== null) &&
        authorization.signing_key_version > 0 &&
        authorization.connection_generation !== null &&
        membershipAllowsSigning
      ) {
        gitSigning = {
          authorizationId: authorization.id,
          githubUserId: authorization.github_user_id,
          connectionGeneration: authorization.connection_generation,
          signingKeyVersion: authorization.signing_key_version,
          publicKey: authorization.signing_public_key,
          email,
        };
      }
      return {
        selected: true,
        token,
        credentialSource: authorization.credential_source,
        ...(probedRepository === undefined ? {} : { repository: probedRepository }),
        gitAuthor: {
          name: authorization.github_login,
          email,
        },
        ...(gitSigning ? { gitSigning } : {}),
      };
    } catch (error) {
      if (error instanceof CredentialSelectionError) {
        return { selected: false, reason: error.reason };
      }
      throw error;
    }
  }

  protected override invalidateRepoPushPermissionCache(authorizationId: string): void {
    this.repoPushPermissionCache().invalidateAuthorization(authorizationId);
  }

  private repoPushPermissionCache(): GitHubRepoPushPermissionCache {
    return this.dependencies?.repoPushPermissionCache ?? defaultGitHubRepoPushPermissionCache;
  }

  /**
   * Re-reads the authorization row and signs untouched commit bytes only when
   * every supplied identity value still matches. The caller passes the identity
   * tuple (kilo user, GitHub user, authorization, connection generation, and signing key version);
   * `GitCommitSigningRPCEntrypoint` decodes the sealed capability and derives
   * that tuple before calling this method.
   */
  async signCommitForUser(params: {
    kiloUserId: string;
    githubUserId: string;
    authorizationId: string;
    connectionGeneration: string;
    signingKeyVersion: number;
    commitBytes: Uint8Array;
    nowMs?: number;
  }): Promise<GitHubCommitSigningResult> {
    const deny = (reason: GitHubCommitSigningFailureReason): GitHubCommitSigningResult => {
      console.warn(
        JSON.stringify({
          logTag: 'github_user_commit_sign_denied',
          reason,
        })
      );
      return { ok: false, reason };
    };

    const allowlist = personalCommitSigningAllowlistForUser(this.env, params.kiloUserId);
    if (allowlist.decision === 'disabled') {
      return deny('feature_disabled');
    }
    const membershipOrganizationIds =
      allowlist.decision === 'organization_membership' ? allowlist.organizationIds : undefined;

    // The rollout check and the row read share one connection when the Worker
    // has one. A missing binding still fails closed: the allowlist refuses an
    // organization check it cannot run, and an enabled user then fails on the
    // read below.
    const db = this.env.HYPERDRIVE ? this.getDatabase() : undefined;
    if (membershipOrganizationIds !== undefined && db === undefined) {
      logPersonalCommitSigningAllowlistUnavailable('database_not_configured');
      return deny('feature_disabled');
    }

    const database = db ?? this.getDatabase();
    const authorizationSelection = {
      ...getTableColumns(user_github_app_tokens),
      ...(membershipOrganizationIds === undefined
        ? {}
        : {
            personalCommitSigningMember: personalCommitSigningMembershipSelection(
              database,
              params.kiloUserId,
              membershipOrganizationIds,
              false
            ),
          }),
    };
    let authorization: typeof user_github_app_tokens.$inferSelect | undefined;
    try {
      [authorization] = await database
        .select(authorizationSelection)
        .from(user_github_app_tokens)
        .where(
          and(
            eq(user_github_app_tokens.kilo_user_id, params.kiloUserId),
            eq(user_github_app_tokens.github_app_type, 'standard'),
            availableKiloAccount(database, params.kiloUserId)
          )
        )
        .limit(1);
    } catch (error) {
      if (membershipOrganizationIds !== undefined) {
        logPersonalCommitSigningAllowlistUnavailable('membership_lookup_failed');
        return deny('feature_disabled');
      }
      throw error;
    }
    if (!authorization) return deny('not_connected');
    if (
      membershipOrganizationIds !== undefined &&
      (authorization as { personalCommitSigningMember?: boolean }).personalCommitSigningMember !==
        true
    ) {
      return deny('feature_disabled');
    }
    if (
      authorization.revoked_at !== null ||
      isExpiredProvidedToken(authorization.credential_source, authorization.access_token_expires_at)
    ) {
      this.invalidateCredentialCaches(authorization.id);
      return deny('not_connected');
    }
    const hasLegacyKey = authorization.signing_key_encrypted !== null;
    const hasKmsKey = authorization.signing_key_kms_key_arn !== null;
    if (
      authorization.id !== params.authorizationId ||
      authorization.connection_generation !== params.connectionGeneration ||
      authorization.signing_key_version !== params.signingKeyVersion ||
      authorization.github_user_id !== params.githubUserId ||
      authorization.signing_public_key === null ||
      hasLegacyKey === hasKmsKey
    ) {
      return deny('stale_grant');
    }

    const expectedEmail = `${authorization.github_user_id}+${authorization.github_login}@users.noreply.github.com`;
    const validation = validateGitCommitForSigning(params.commitBytes, {
      expectedEmail,
      nowMs: params.nowMs ?? Date.now(),
    });
    if (!validation.ok) return deny(validation.reason);

    if (hasLegacyKey) {
      let parsed: ParsedOpenSshEd25519PrivateKey;
      try {
        const privateKeyPem = await this.decryptCredential(authorization, 'signing_key');
        parsed = await parseOpenSshEd25519PrivateKey(privateKeyPem);
      } catch (error) {
        // A KMS outage is the retryable `signing_unavailable` (503), never a missing key.
        const temporary = error instanceof GitHubCredentialTemporaryError;
        return deny(temporary ? 'signing_unavailable' : 'key_unavailable');
      }
      if (parsed.publicKey !== authorization.signing_public_key) return deny('key_mismatch');

      try {
        return { ok: true, signature: await signGitCommitSshSig(parsed, params.commitBytes) };
      } catch {
        return deny('sign_failed');
      }
    }

    if (authorization.signing_key_kms_key_arn === null) return deny('stale_grant');
    const kmsBudgetMs = Math.max(
      1,
      Math.floor(this.dependencies?.kmsSignBudgetMs ?? COMMIT_SIGNING_KMS_BUDGET_MS)
    );
    const deadline = AbortSignal.timeout(kmsBudgetMs);
    try {
      const kmsSigner =
        this.dependencies?.kmsCommitSigner ?? createGitHubCommitSignerFromEnv(this.env);
      const signature = await kmsSigner.signCommit(
        {
          keyArn: authorization.signing_key_kms_key_arn,
          publicKey: authorization.signing_public_key,
          commitBytes: params.commitBytes,
        },
        { signal: deadline }
      );
      return { ok: true, signature };
    } catch (error) {
      if (error instanceof KmsCommitSigningError) {
        console.warn(
          JSON.stringify({
            logTag: 'github_user_commit_sign_kms_error',
            reason: error.reason,
            errorCode: error.errorCode,
          })
        );
        return deny(error.reason);
      }
      console.warn(
        JSON.stringify({
          logTag: 'github_user_commit_sign_kms_error',
          reason: 'signing_unavailable',
          errorCode: 'UnexpectedSigningError',
        })
      );
      return deny('signing_unavailable');
    }
  }

  /**
   * `binding` is present for a UTS caller: the credential is released only while its workflow
   * grant is the one bound to this authorization (the connect's consent). The binding is read in
   * the same statement as the authorization, so a reconnect or disconnect between them cannot
   * pair one connection's grant with another's credential.
   *
   * When `binding` is omitted (an unbound caller), the call also returns `'grant_not_bound'` if
   * the current connection generation has a live row in `user_github_forge_grants`. This check
   * applies both on the initial read and on the reload after a token refresh.
   */
  getUserAccessToken(
    kiloUserId: string,
    op: GitHubUserAccessTokenOp
  ): Promise<GitHubUserAccessTokenResult>;
  getUserAccessToken(
    kiloUserId: string,
    op: GitHubUserAccessTokenOp,
    binding: { grantId: string | null }
  ): Promise<GitHubUserAccessTokenResult | 'grant_not_bound'>;
  async getUserAccessToken(
    kiloUserId: string,
    op: GitHubUserAccessTokenOp,
    binding?: { grantId: string | null }
  ): Promise<GitHubUserAccessTokenResult | 'grant_not_bound'> {
    const grantId = binding?.grantId;
    if (grantId === null) return 'grant_not_bound';
    const db = this.getDatabase();
    const connection = and(
      eq(user_github_app_tokens.kilo_user_id, kiloUserId),
      eq(user_github_app_tokens.github_app_type, 'standard'),
      availableKiloAccount(db, kiloUserId),
      grantId === undefined
        ? undefined
        : exists(
            db
              .select({ id: user_github_forge_grants.authorization_id })
              .from(user_github_forge_grants)
              .where(
                and(
                  eq(user_github_forge_grants.authorization_id, user_github_app_tokens.id),
                  eq(
                    user_github_forge_grants.connection_generation,
                    user_github_app_tokens.connection_generation
                  ),
                  eq(user_github_forge_grants.grant_id, grantId)
                )
              )
          )
    );
    const [authorization] = await (grantId === undefined
      ? db
          .select({
            ...getTableColumns(user_github_app_tokens),
            liveGrantId: user_github_forge_grants.grant_id,
          })
          .from(user_github_app_tokens)
          .leftJoin(
            user_github_forge_grants,
            and(
              eq(user_github_forge_grants.authorization_id, user_github_app_tokens.id),
              eq(
                user_github_forge_grants.connection_generation,
                user_github_app_tokens.connection_generation
              )
            )
          )
          .where(connection)
          .limit(1)
      : db.select().from(user_github_app_tokens).where(connection).limit(1));
    if (!authorization) {
      return grantId === undefined
        ? { connected: false, reason: 'not_connected' }
        : 'grant_not_bound';
    }
    if (
      grantId === undefined &&
      'liveGrantId' in authorization &&
      authorization.liveGrantId !== null
    ) {
      return 'grant_not_bound';
    }
    if (
      authorization.revoked_at ||
      isExpiredProvidedToken(authorization.credential_source, authorization.access_token_expires_at)
    ) {
      this.invalidateCredentialCaches(authorization.id);
      return { connected: false, reason: 'revoked' };
    }

    if (op.op === 'reportRejected') {
      if (
        authorization.id !== op.authorizationId ||
        authorization.credential_version !== op.credentialVersion
      ) {
        return this.toConnectedResult(authorization);
      }
      await this.revokeCurrentGeneration(db, authorization, 'github_token_rejected');
      return { connected: false, reason: 'revoked' };
    }

    let forceRefresh = false;
    if (op.op === 'rotate') {
      if (
        authorization.id !== op.staleAuthorizationId ||
        authorization.credential_version !== op.staleCredentialVersion
      ) {
        return this.toConnectedResult(authorization);
      }
      if (authorization.credential_source === 'provided_token') {
        await this.revokeCurrentGeneration(db, authorization, 'github_token_rejected');
        return { connected: false, reason: 'revoked' };
      }
      forceRefresh = true;
    }

    if (
      authorization.credential_source === 'github_app' &&
      (forceRefresh ||
        new Date(authorization.access_token_expires_at ?? 0).getTime() - Date.now() < EXPIRY_MS)
    ) {
      const refreshResult = await this.refreshAuthorizationWithLock(db, authorization, {
        force: forceRefresh,
      });
      if (refreshResult === 'terminal_rejection') {
        await this.revokeCurrentGeneration(db, authorization, 'github_token_rejected');
        return { connected: false, reason: 'revoked' };
      }
      if (refreshResult === 'transient_failure') {
        throw new Error('temporarily_unavailable');
      }
      const [reloaded] = await (grantId === undefined
        ? db
            .select({
              ...getTableColumns(user_github_app_tokens),
              liveGrantId: user_github_forge_grants.grant_id,
            })
            .from(user_github_app_tokens)
            .leftJoin(
              user_github_forge_grants,
              and(
                eq(user_github_forge_grants.authorization_id, user_github_app_tokens.id),
                eq(
                  user_github_forge_grants.connection_generation,
                  user_github_app_tokens.connection_generation
                )
              )
            )
            .where(
              and(
                eq(user_github_app_tokens.id, authorization.id),
                availableKiloAccount(db, kiloUserId)
              )
            )
            .limit(1)
        : db
            .select()
            .from(user_github_app_tokens)
            .where(and(eq(user_github_app_tokens.id, authorization.id), connection))
            .limit(1));
      if (!reloaded && grantId !== undefined) {
        this.invalidateCredentialCaches(authorization.id);
        return 'grant_not_bound';
      }
      if (!reloaded || reloaded.revoked_at) {
        this.invalidateCredentialCaches(authorization.id);
        return { connected: false, reason: 'not_connected' };
      }
      if (grantId === undefined && 'liveGrantId' in reloaded && reloaded.liveGrantId !== null) {
        return 'grant_not_bound';
      }
      const preDecryptedToken =
        typeof refreshResult === 'object' &&
        reloaded.id === refreshResult.authorization.id &&
        reloaded.credential_version === refreshResult.authorization.credential_version
          ? refreshResult.accessToken
          : undefined;
      return this.toConnectedResult(reloaded, preDecryptedToken);
    }

    return this.toConnectedResult(authorization);
  }

  private async toConnectedResult(
    authorization: AuthorizationRow,
    preDecryptedToken?: string
  ): Promise<GitHubUserAccessTokenResult> {
    const token = preDecryptedToken ?? (await this.decryptCredential(authorization, 'access'));
    return {
      connected: true,
      token,
      expiresAtEpochMs: authorization.access_token_expires_at
        ? new Date(authorization.access_token_expires_at).getTime()
        : null,
      credentialSource: authorization.credential_source,
      refreshSupported: authorization.credential_source === 'github_app',
      githubLogin: authorization.github_login,
      authorizationId: authorization.id,
      credentialVersion: authorization.credential_version,
    };
  }

  private async deleteAuthorizationUnderLocks(
    db: WorkerDb,
    kiloUserId: string,
    expected: GitHubIdentityPrecondition
  ): Promise<void> {
    await db.transaction(async tx => {
      const authorization = await lockGitHubIdentityAndGrant(tx, kiloUserId, expected);
      if (!authorization) return;
      await this.deleteCurrentAuthorization(tx, authorization);
    });
  }

  private async releaseRevocationReservation(
    db: WorkerDb,
    authorizationId: string,
    attemptId: string
  ): Promise<void> {
    await db.transaction(tx =>
      releaseRefreshLease(tx, {
        kind: 'user-github-app-token',
        credentialId: authorizationId,
        attemptId,
      })
    );
  }

  /**
   * Commits a bounded reservation on the credential row before any provider
   * revocation request. Competing identity writers reject while it is live, so
   * a sign-in cannot commit a credential for a grant that is being revoked.
   */
  private async claimRevocationReservation(
    db: WorkerDb,
    kiloUserId: string,
    expected: GitHubIdentityPrecondition
  ): Promise<
    | { status: 'claimed'; authorization: AuthorizationRow; attemptId: string }
    | { status: 'deleted' }
    | { status: 'busy' }
  > {
    const attemptId = newGitHubDisconnectReservationId();
    return db.transaction(async tx => {
      const authorization = await lockGitHubIdentityAndGrant(tx, kiloUserId, expected);
      if (!authorization) return { status: 'deleted' } as const;
      if (authorization.credential_source === 'provided_token' || authorization.revoked_at) {
        await this.deleteCurrentAuthorization(tx, authorization);
        return { status: 'deleted' } as const;
      }
      const claimed = await claimRefreshLease(tx, {
        kind: 'user-github-app-token',
        credentialId: authorization.id,
        attemptId,
        providerRequestBudgetMs: GITHUB_USER_AUTHORIZATION_REQUEST_TIMEOUT_MS,
        commitWaitBudgetMs: GITHUB_LEASE_COMMIT_WAIT_BUDGET_MS,
      });
      if (!claimed) return { status: 'busy' } as const;
      return { status: 'claimed', authorization, attemptId } as const;
    });
  }

  private async finalizeDisconnectRevocation(
    db: WorkerDb,
    kiloUserId: string,
    reservation: { authorization: AuthorizationRow; attemptId: string }
  ): Promise<'deleted' | 'conflict' | 'lease_lost'> {
    const expected = {
      authorizationId: reservation.authorization.id,
      credentialVersion: reservation.authorization.credential_version,
    };
    const lease = {
      kind: 'user-github-app-token' as const,
      credentialId: reservation.authorization.id,
      attemptId: reservation.attemptId,
    };
    return db.transaction(async tx => {
      let authorization: AuthorizationRow | undefined;
      try {
        authorization = await lockGitHubIdentityAndGrant(tx, kiloUserId, expected);
      } catch (error) {
        if (!(error instanceof GitHubIdentityConflictError)) throw error;
        await releaseRefreshLease(tx, lease);
        return 'conflict';
      }
      if (
        !authorization ||
        authorization.github_user_id !== reservation.authorization.github_user_id
      ) {
        await releaseRefreshLease(tx, lease);
        return 'conflict';
      }
      const holdsLease = await releaseRefreshLease(tx, lease);
      if (!holdsLease) return 'lease_lost';
      await this.deleteCurrentAuthorization(tx, authorization);
      return 'deleted';
    });
  }

  private async revokeReservedAuthorization(
    db: WorkerDb,
    kiloUserId: string,
    reservation: { authorization: AuthorizationRow; attemptId: string },
    accessToken: string,
    credentials: GitHubAppCredentials
  ): Promise<'revoked' | 'token_invalid'> {
    let result: 'revoked' | 'token_invalid';
    try {
      result = await this.revokeAuthorizationOnGitHub(accessToken, credentials);
    } catch (error) {
      await this.releaseRevocationReservation(
        db,
        reservation.authorization.id,
        reservation.attemptId
      ).catch(() => undefined);
      throw error;
    }
    if (result !== 'revoked') {
      await this.releaseRevocationReservation(
        db,
        reservation.authorization.id,
        reservation.attemptId
      );
      return result;
    }
    let finalized: 'deleted' | 'conflict' | 'lease_lost';
    try {
      finalized = await this.finalizeDisconnectRevocation(db, kiloUserId, reservation);
    } catch (error) {
      await this.releaseRevocationReservation(
        db,
        reservation.authorization.id,
        reservation.attemptId
      ).catch(() => undefined);
      throw error;
    }
    if (finalized === 'deleted') return 'revoked';
    if (finalized === 'conflict') throw new GitHubIdentityConflictError();
    throw new Error('GitHub authorization grant could not be revoked');
  }

  async disconnectUserAuthorization(
    kiloUserId: string,
    expected: GitHubIdentityPrecondition
  ): Promise<void> {
    const db = this.getDatabase();
    // Every Cloud KMS call of a disconnect runs before its transactions, from an
    // unlocked read: wrapping the DEKs for the refresh of an expired grant, and
    // unwrapping the stored access and refresh tokens. Under the identity and grant
    // locks the locked row is matched against them; only a row that changed since is
    // opened again, outside any transaction.
    const [observed] = await db
      .select()
      .from(user_github_app_tokens)
      .where(
        and(
          eq(user_github_app_tokens.kilo_user_id, kiloUserId),
          eq(user_github_app_tokens.github_app_type, 'standard')
        )
      )
      .limit(1);
    const [prepared, preopenedAccess, preopenedRefresh] =
      observed && observed.credential_source === 'github_app' && !observed.revoked_at
        ? await Promise.all([
            this.tryPrepareCredentialWriter(observed),
            this.preopenCredential(observed, 'access'),
            this.preopenCredential(observed, 'refresh'),
          ])
        : ([null, null, null] as const);
    let refreshed: { authorization: AuthorizationRow; accessToken: string } | null;
    let credentialsPromise: Promise<GitHubAppCredentials> | undefined;
    const loadCredentials = (): Promise<GitHubAppCredentials> => {
      credentialsPromise ??= this.requireGitHubAppCredentials();
      return credentialsPromise;
    };
    try {
      // Short locked transaction: validate the precondition and delete local-only
      // grants, but never hold the locks across provider or KMS calls.
      const validated = await db.transaction(async tx => {
        const authorization = await lockGitHubIdentityAndGrant(tx, kiloUserId, expected);
        if (!authorization) return null;
        if (authorization.credential_source === 'provided_token' || authorization.revoked_at) {
          await this.deleteCurrentAuthorization(tx, authorization);
          return null;
        }
        return authorization;
      });
      if (!validated) return;
      let authorization = validated;
      const accessTokenExpired =
        new Date(authorization.access_token_expires_at ?? 0).getTime() <= Date.now();
      if (!accessTokenExpired) {
        const accessToken = await this.openPreopened(preopenedAccess, authorization, 'access');
        // Resolve the App credentials before the reservation is claimed, so a
        // cold STS read cannot outlast the lease it protects.
        const credentials = await loadCredentials();
        const reservation = await this.claimRevocationReservation(db, kiloUserId, expected);
        if (reservation.status === 'deleted') return;
        if (reservation.status === 'busy') throw new GitHubIdentityConflictError();
        const revocation = await this.revokeReservedAuthorization(
          db,
          kiloUserId,
          reservation,
          accessToken,
          credentials
        );
        if (revocation === 'revoked') return;
        // The provider rejected the access token without revoking the grant, so
        // continue with the refresh path using the locked row it was claimed for.
        authorization = reservation.authorization;
      }
      const result = await this.refreshAuthorizationForDisconnect(
        db,
        authorization,
        prepared,
        preopenedRefresh,
        await loadCredentials()
      );
      if (result === 'already_removed') return;
      if (result === 'busy') throw new GitHubIdentityConflictError();
      if (result === 'terminal_refresh_token' && accessTokenExpired) {
        await this.deleteAuthorizationUnderLocks(db, kiloUserId, expected);
        return;
      }
      if (!result || result === 'terminal_refresh_token') {
        throw new Error('GitHub authorization grant could not be revoked');
      }
      refreshed = result;
    } finally {
      if (prepared?.status === 'prepared') prepared.writer.wipe();
    }
    if (!refreshed) return;
    const rotated = refreshed;
    const credentials = await loadCredentials();
    // Rotated secrets were committed before this provider call. A revocation
    // failure must not roll back to the refresh token GitHub already consumed.
    const reservation = await this.claimRevocationReservation(db, kiloUserId, {
      authorizationId: rotated.authorization.id,
      credentialVersion: rotated.authorization.credential_version,
    });
    if (reservation.status === 'deleted') return;
    if (reservation.status === 'busy') throw new GitHubIdentityConflictError();
    const revocation = await this.revokeReservedAuthorization(
      db,
      kiloUserId,
      reservation,
      rotated.accessToken,
      credentials
    );
    if (revocation !== 'revoked') {
      throw new Error('GitHub authorization grant could not be revoked');
    }
  }
}
