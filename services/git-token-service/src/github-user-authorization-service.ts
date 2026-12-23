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
import { and, eq, exists, isNull, lt, or } from 'drizzle-orm';
import { z } from 'zod';
import { readBoundedJsonBody } from './lib/bounded-read.js';
import {
  GitHubAppCredentialLifecycle,
  CredentialSelectionError,
  GitHubCredentialTemporaryError,
  type AuthorizationRow,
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

export type UserAuthorizationSelection =
  | {
      selected: true;
      token: string;
      gitAuthor: GitAuthorConfig;
      credentialSource: 'github_app' | 'provided_token';
      /** Present only for a non-task-scoped personal grant with a stored signing key. */
      gitSigning?: GitHubCommitSigningGrant;
    }
  | { selected: false; reason: ManagedGitHubFallbackReason };

export type { GitHubUserAccessTokenOp };
export type GitHubUserAccessTokenResult = GitHubUserAccessTokenResponse;

export type GitHubUserAccessTokenTransientReason = 'temporarily_unavailable';

const EXPIRY_BUFFER_MS = 5 * 60 * 1000;
const GITHUB_USER_AUTHORIZATION_REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_GITHUB_API_BASE_URL = 'https://api.github.com';
const DEFAULT_REPO_PUSH_PERMISSION_CACHE_MAX_ENTRIES = 1000;
const DEFAULT_REPO_PUSH_PERMISSION_CACHE_TTL_MS = 60_000;
const DEFAULT_LAST_USED_WRITE_THROTTLE_MAX_ENTRIES = 1000;
const DEFAULT_LAST_USED_WRITE_THROTTLE_TTL_MS = 5 * 60 * 1000;
const RepositoryAccessSchema = z.object({
  full_name: z.string().min(1),
  permissions: z.object({ push: z.boolean() }),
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

type AuthorizationScopedCache = {
  get(key: string): boolean;
  set(key: string, authorizationId: string): void;
  invalidateAuthorization(authorizationId: string): void;
  clear(): void;
};

export type GitHubRepoPushPermissionCache = AuthorizationScopedCache;
export type GitHubLastUsedWriteThrottle = AuthorizationScopedCache;

function createAuthorizationScopedCache(
  options: { maxEntries?: number; ttlMs?: number },
  defaults: { maxEntries: number; ttlMs: number }
): AuthorizationScopedCache {
  const maxEntries = Math.max(1, Math.floor(options.maxEntries ?? defaults.maxEntries));
  const ttlMs = Math.max(0, options.ttlMs ?? defaults.ttlMs);
  const entries = new Map<string, { authorizationId: string; expiresAt: number }>();
  return {
    get(key) {
      const entry = entries.get(key);
      if (!entry) return false;
      if (Date.now() >= entry.expiresAt) {
        entries.delete(key);
        return false;
      }
      // Refresh recency without extending the insertion-based expiry.
      entries.delete(key);
      entries.set(key, entry);
      return true;
    },
    set(key, authorizationId) {
      entries.delete(key);
      entries.set(key, { authorizationId, expiresAt: Date.now() + ttlMs });
      while (entries.size > maxEntries) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }
    },
    invalidateAuthorization(authorizationId) {
      for (const [key, entry] of entries) {
        if (entry.authorizationId === authorizationId) entries.delete(key);
      }
    },
    clear() {
      entries.clear();
    },
  };
}

export function createGitHubRepoPushPermissionCache(
  options: { maxEntries?: number; ttlMs?: number } = {}
): GitHubRepoPushPermissionCache {
  return createAuthorizationScopedCache(options, {
    maxEntries: DEFAULT_REPO_PUSH_PERMISSION_CACHE_MAX_ENTRIES,
    ttlMs: DEFAULT_REPO_PUSH_PERMISSION_CACHE_TTL_MS,
  });
}

export function createGitHubLastUsedWriteThrottle(
  options: { maxEntries?: number; ttlMs?: number } = {}
): GitHubLastUsedWriteThrottle {
  return createAuthorizationScopedCache(options, {
    maxEntries: DEFAULT_LAST_USED_WRITE_THROTTLE_MAX_ENTRIES,
    ttlMs: DEFAULT_LAST_USED_WRITE_THROTTLE_TTL_MS,
  });
}

const defaultGitHubRepoPushPermissionCache = createGitHubRepoPushPermissionCache();
const defaultGitHubLastUsedWriteThrottle = createGitHubLastUsedWriteThrottle();

export function invalidateGitHubRepoPushPermissionCacheForAuthorization(
  authorizationId: string
): void {
  defaultGitHubRepoPushPermissionCache.invalidateAuthorization(authorizationId);
}

export function clearGitHubRepoPushPermissionCache(): void {
  defaultGitHubRepoPushPermissionCache.clear();
}

export function invalidateGitHubLastUsedWriteThrottleForAuthorization(
  authorizationId: string
): void {
  defaultGitHubLastUsedWriteThrottle.invalidateAuthorization(authorizationId);
}

export function clearGitHubLastUsedWriteThrottle(): void {
  defaultGitHubLastUsedWriteThrottle.clear();
}

export type GitHubUserAuthorizationDependencies = {
  /** Test seam: a simulated KMS commit signer. */
  kmsCommitSigner?: KmsCommitSigner;
  /** Test seam: override the shared KMS deadline budget (defaults to 10 seconds). */
  kmsSignBudgetMs?: number;
  /** Test seam: override the shared repository push-permission cache. */
  repoPushPermissionCache?: GitHubRepoPushPermissionCache;
  /** Test seam: override the shared last-used write throttle. */
  lastUsedWriteThrottle?: GitHubLastUsedWriteThrottle;
};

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
    const db = getWorkerDb(this.env.HYPERDRIVE.connectionString, { statement_timeout: 10_000 });
    let [authorization] = await db
      .select()
      .from(user_github_app_tokens)
      .where(
        and(
          eq(user_github_app_tokens.kilo_user_id, params.userId),
          eq(user_github_app_tokens.github_app_type, 'standard'),
          availableKiloAccount(db, params.userId)
        )
      )
      .limit(1);
    if (!authorization) return { selected: false, reason: 'no_user_authorization' };
    if (
      authorization.revoked_at ||
      isExpiredProvidedToken(authorization.credential_source, authorization.access_token_expires_at)
    ) {
      this.invalidateRepoPushPermissionCache(authorization.id);
      this.invalidateLastUsedWriteThrottle(authorization.id);
      return { selected: false, reason: 'revoked' };
    }

    try {
      if (
        authorization.credential_source === 'github_app' &&
        new Date(authorization.access_token_expires_at ?? 0).getTime() - Date.now() <
          EXPIRY_BUFFER_MS
      ) {
        const refreshResult = await this.refreshAuthorizationWithLock(db, authorization);
        if (refreshResult === 'terminal_rejection') {
          await this.revokeCurrentGeneration(db, authorization, 'github_token_rejected');
          return { selected: false, reason: 'revoked' };
        }
        if (refreshResult === 'transient_failure') {
          return { selected: false, reason: 'refresh_failed' };
        }
        const [reloaded] = await db
          .select()
          .from(user_github_app_tokens)
          .where(
            and(
              eq(user_github_app_tokens.id, authorization.id),
              availableKiloAccount(db, params.userId)
            )
          )
          .limit(1);
        if (!reloaded || reloaded.revoked_at) {
          this.invalidateRepoPushPermissionCache(authorization.id);
          this.invalidateLastUsedWriteThrottle(authorization.id);
          return { selected: false, reason: 'no_user_authorization' };
        }
        authorization = reloaded;
      }

      const token = await this.decryptCredential(authorization, 'access');
      // Same base override the PR-review client honors (apps/web), so a dev
      // stub serving api.github.com is probed through the stub instead of
      // rejecting the stub token against real GitHub and revoking the row. An
      // empty override counts as unset — `.dev.vars.example` ships
      // `GITHUB_API_BASE_URL=`, and `??` would keep it, making the probe target
      // a relative URL.
      const apiBaseUrl = (
        this.env.GITHUB_API_BASE_URL?.trim() || DEFAULT_GITHUB_API_BASE_URL
      ).replace(/\/+$/, '');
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
      if (!pushPermissionCache.get(pushPermissionCacheKey)) {
        const endpoint = `${apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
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
          return { selected: false, reason: 'insufficient_user_access' };
        }
        if (response.status === 401) {
          await this.revokeCurrentGeneration(db, authorization, 'github_token_rejected');
          try {
            await response.body?.cancel();
          } catch {
            // A failed body cancellation must not change the revocation outcome.
          }
          return { selected: false, reason: 'revoked' };
        }
        if (response.status !== 200) {
          try {
            await response.body?.cancel();
          } catch {
            // A failed body cancellation still fails closed.
          }
          return { selected: false, reason: 'insufficient_user_access' };
        }

        let repositoryBody: unknown;
        try {
          repositoryBody = response.body && (await readBoundedJsonBody(response.body, 64 * 1024));
        } catch {
          return { selected: false, reason: 'insufficient_user_access' };
        }
        const repositoryAccess = RepositoryAccessSchema.safeParse(repositoryBody);
        if (
          !repositoryAccess.success ||
          !repositoryAccess.data.permissions.push ||
          repositoryAccess.data.full_name.toLowerCase() !== `${owner}/${repo}`.toLowerCase()
        ) {
          return { selected: false, reason: 'insufficient_user_access' };
        }
        pushPermissionCache.set(pushPermissionCacheKey, authorization.id);
      }

      const email = `${authorization.github_user_id}+${authorization.github_login}@users.noreply.github.com`;
      // The row conditions are cheap and go first, so an account without a
      // stored key never reads organization membership.
      let gitSigning: GitHubCommitSigningGrant | undefined;
      if (
        params.allowCommitSigning === true &&
        authorization.signing_public_key !== null &&
        (authorization.signing_key_encrypted !== null ||
          authorization.signing_key_kms_key_arn !== null) &&
        authorization.signing_key_version > 0 &&
        authorization.connection_generation !== null &&
        (await this.personalCommitSigningEnabledFor(params.userId, db))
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
      await this.recordLastUsedAt(db, authorization);
      return {
        selected: true,
        token,
        credentialSource: authorization.credential_source,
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

  protected override invalidateLastUsedWriteThrottle(authorizationId: string): void {
    this.lastUsedWriteThrottle().invalidateAuthorization(authorizationId);
  }

  private repoPushPermissionCache(): GitHubRepoPushPermissionCache {
    return this.dependencies?.repoPushPermissionCache ?? defaultGitHubRepoPushPermissionCache;
  }

  private lastUsedWriteThrottle(): GitHubLastUsedWriteThrottle {
    return this.dependencies?.lastUsedWriteThrottle ?? defaultGitHubLastUsedWriteThrottle;
  }

  /**
   * Off the token-selection critical path, throttle duplicate last_used_at writes,
   * and guard the SQL update so concurrent isolates never move the timestamp back.
   */
  private async recordLastUsedAt(db: WorkerDb, authorization: AuthorizationRow): Promise<void> {
    const nowMs = Date.now();
    const cutoffMs = nowMs - DEFAULT_LAST_USED_WRITE_THROTTLE_TTL_MS;
    const lastUsedMs = authorization.last_used_at ? Date.parse(authorization.last_used_at) : NaN;
    if (Number.isFinite(lastUsedMs) && lastUsedMs >= cutoffMs) return;

    const throttle = this.lastUsedWriteThrottle();
    const throttleKey = `${authorization.id}:${authorization.credential_version}`;
    if (throttle.get(throttleKey)) return;
    throttle.set(throttleKey, authorization.id);

    const cutoffIso = new Date(cutoffMs).toISOString();
    const write = this.persistLastUsedAt(db, authorization, nowMs, cutoffIso);
    if (typeof this.ctx?.waitUntil === 'function') {
      try {
        this.ctx.waitUntil(write);
        return;
      } catch {
        // A partial ctx stub must not break selection; fall back to a best-effort await.
      }
    }
    await write;
  }

  private async persistLastUsedAt(
    db: WorkerDb,
    authorization: AuthorizationRow,
    nowMs: number,
    cutoffIso: string
  ): Promise<void> {
    try {
      await db
        .update(user_github_app_tokens)
        .set({ last_used_at: new Date(nowMs).toISOString() })
        .where(
          and(
            eq(user_github_app_tokens.id, authorization.id),
            isNull(user_github_app_tokens.revoked_at),
            or(
              isNull(user_github_app_tokens.last_used_at),
              lt(user_github_app_tokens.last_used_at, cutoffIso)
            )
          )
        );
    } catch (error) {
      this.lastUsedWriteThrottle().invalidateAuthorization(authorization.id);
      console.warn(
        JSON.stringify({
          logTag: 'github_user_authorization_last_used_update_failed',
          authorizationId: authorization.id,
          errorName: error instanceof Error ? error.name : 'UnknownError',
        })
      );
    }
  }

  /**
   * Re-reads the authorization row and signs untouched commit bytes only when
   * every sealed value still matches. The capability is the sole source of the
   * identity tuple: the caller supplies no user, authorization, or revision.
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
          kiloUserId: params.kiloUserId,
        })
      );
      return { ok: false, reason };
    };

    // The rollout check and the row read share one connection when the Worker
    // has one. A missing binding still fails closed: the allowlist refuses an
    // organization check it cannot run, and an enabled user then fails on the
    // read below.
    const db = this.env.HYPERDRIVE ? this.getDatabase() : undefined;
    if (!(await this.personalCommitSigningEnabledFor(params.kiloUserId, db))) {
      return deny('feature_disabled');
    }

    const database = db ?? this.getDatabase();
    const [authorization] = await database
      .select()
      .from(user_github_app_tokens)
      .where(
        and(
          eq(user_github_app_tokens.kilo_user_id, params.kiloUserId),
          eq(user_github_app_tokens.github_app_type, 'standard'),
          availableKiloAccount(database, params.kiloUserId)
        )
      )
      .limit(1);
    if (!authorization) return deny('not_connected');
    if (
      authorization.revoked_at !== null ||
      isExpiredProvidedToken(authorization.credential_source, authorization.access_token_expires_at)
    ) {
      this.invalidateRepoPushPermissionCache(authorization.id);
      this.invalidateLastUsedWriteThrottle(authorization.id);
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
    const [authorization] = await db
      .select()
      .from(user_github_app_tokens)
      .where(connection)
      .limit(1);
    if (!authorization) {
      return grantId === undefined
        ? { connected: false, reason: 'not_connected' }
        : 'grant_not_bound';
    }
    if (grantId === undefined && authorization.connection_generation !== null) {
      // STS fallback: the credential is released only while the connection carries no grant
      // binding for its live generation. An enrollment, reconnect or replacement that lands
      // between the Web read and this dispatch closes the fallback here.
      const [bound] = await db
        .select({ id: user_github_forge_grants.grant_id })
        .from(user_github_forge_grants)
        .where(
          and(
            eq(user_github_forge_grants.authorization_id, authorization.id),
            eq(user_github_forge_grants.connection_generation, authorization.connection_generation)
          )
        )
        .limit(1);
      if (bound) return 'grant_not_bound';
    }
    if (
      authorization.revoked_at ||
      isExpiredProvidedToken(authorization.credential_source, authorization.access_token_expires_at)
    ) {
      this.invalidateRepoPushPermissionCache(authorization.id);
      this.invalidateLastUsedWriteThrottle(authorization.id);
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
        new Date(authorization.access_token_expires_at ?? 0).getTime() - Date.now() <
          EXPIRY_BUFFER_MS)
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
      const [reloaded] = await db
        .select()
        .from(user_github_app_tokens)
        .where(
          and(
            eq(user_github_app_tokens.id, authorization.id),
            grantId === undefined ? availableKiloAccount(db, kiloUserId) : connection
          )
        )
        .limit(1);
      if (!reloaded && grantId !== undefined) {
        this.invalidateRepoPushPermissionCache(authorization.id);
        this.invalidateLastUsedWriteThrottle(authorization.id);
        return 'grant_not_bound';
      }
      if (!reloaded || reloaded.revoked_at) {
        this.invalidateRepoPushPermissionCache(authorization.id);
        this.invalidateLastUsedWriteThrottle(authorization.id);
        return { connected: false, reason: 'not_connected' };
      }
      if (grantId === undefined && reloaded.connection_generation !== null) {
        // A reconnect may commit while the refresh is in flight. Recheck the reloaded generation
        // so an enrollment that bounded it meanwhile refuses instead of releasing its token.
        const [boundAfterRefresh] = await db
          .select({ id: user_github_forge_grants.grant_id })
          .from(user_github_forge_grants)
          .where(
            and(
              eq(user_github_forge_grants.authorization_id, reloaded.id),
              eq(user_github_forge_grants.connection_generation, reloaded.connection_generation)
            )
          )
          .limit(1);
        if (boundAfterRefresh) return 'grant_not_bound';
      }
      return this.toConnectedResult(reloaded);
    }

    return this.toConnectedResult(authorization);
  }

  private async toConnectedResult(
    authorization: AuthorizationRow
  ): Promise<GitHubUserAccessTokenResult> {
    const token = await this.decryptCredential(authorization, 'access');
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

  async disconnectUserAuthorization(
    kiloUserId: string,
    expected: GitHubIdentityPrecondition
  ): Promise<void> {
    const db = this.getDatabase();
    // Every Cloud KMS call of a disconnect runs before its transaction, from an unlocked
    // read: wrapping the DEKs for the refresh of an expired grant, and unwrapping the
    // stored access and refresh tokens. Under the identity and grant locks the locked
    // row is matched against them; only a row that changed since is opened again.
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
    let refreshed: { authorization: AuthorizationRow; accessToken: string | null } | null;
    try {
      refreshed = await db.transaction(async tx => {
        let authorization = await lockGitHubIdentity(tx, kiloUserId, expected);
        if (!authorization) return null;
        await lockGitHubGrant(tx, authorization.github_user_id);
        authorization = await lockGitHubIdentity(tx, kiloUserId, expected);
        if (!authorization) throw new GitHubIdentityConflictError();
        if (authorization.credential_source === 'provided_token' || authorization.revoked_at) {
          await this.deleteCurrentAuthorization(tx, authorization);
          return null;
        }
        const accessTokenExpired =
          new Date(authorization.access_token_expires_at ?? 0).getTime() <= Date.now();
        if (
          !accessTokenExpired &&
          (await this.revokeAuthorizationOnGitHub(
            await this.openPreopened(preopenedAccess, authorization, 'access')
          )) === 'revoked'
        ) {
          await this.deleteCurrentAuthorization(tx, authorization);
          return null;
        }
        const result = await this.refreshAuthorizationForDisconnect(
          tx,
          authorization,
          prepared,
          preopenedRefresh
        );
        if (result === 'terminal_refresh_token' && accessTokenExpired) {
          await this.deleteCurrentAuthorization(tx, authorization);
          return null;
        }
        if (!result || result === 'terminal_refresh_token') {
          throw new Error('GitHub authorization grant could not be revoked');
        }
        return result;
      });
    } finally {
      if (prepared?.status === 'prepared') prepared.writer.wipe();
    }
    if (!refreshed) return;
    const rotated = refreshed;
    // Commit rotated secrets before revocation. A provider failure must not roll
    // back to the refresh token that GitHub already consumed.
    await db.transaction(async tx => {
      const refreshedExpected = {
        authorizationId: rotated.authorization.id,
        credentialVersion: rotated.authorization.credential_version,
      };
      let authorization = await lockGitHubIdentity(tx, kiloUserId, refreshedExpected);
      await lockGitHubGrant(tx, rotated.authorization.github_user_id);
      authorization = await lockGitHubIdentity(tx, kiloUserId, refreshedExpected);
      if (!authorization) throw new GitHubIdentityConflictError();
      // The refresh above holds the new access token in plaintext; only a generation
      // another writer stored instead is unwrapped here.
      const accessToken =
        rotated.accessToken !== null &&
        authorization.access_token_encrypted === rotated.authorization.access_token_encrypted
          ? rotated.accessToken
          : await this.decryptCredential(authorization, 'access');
      if ((await this.revokeAuthorizationOnGitHub(accessToken)) !== 'revoked') {
        throw new Error('GitHub authorization grant could not be revoked');
      }
      await this.deleteCurrentAuthorization(tx, authorization);
    });
  }
}
