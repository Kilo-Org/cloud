import {
  buildGitHubUserTokenAad,
  classifyEnvelope,
  decryptKeyedEnvelope,
  encryptKeyedEnvelope,
  EncryptionConfigurationError,
  GITHUB_USER_TOKEN_ENVELOPE_SCHEME,
  type EnvelopePrivateKeySlot,
  type GcpKmsDekCache,
} from '@kilocode/encryption';
import {
  buildGitHubAppGrantRevocationUrl,
  buildGitHubOAuthAccessTokenUrl,
  GitHubIdentityConflictError,
  GitHubUserTokenResponseSchema,
  type GitHubUserTokenResponse,
  lockGitHubGrant,
  lockGitHubIdentity,
  lockGitHubIdentityWrites,
} from '@kilocode/db/github-identity';
import { getWorkerDb } from '@kilocode/db/client';
import {
  github_signing_key_cleanups,
  user_github_app_tokens,
  user_github_forge_grants,
} from '@kilocode/db/schema';
import { createPrivateKey, createPublicKey } from 'node:crypto';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { KmsSigningEnv } from './github-commit-signing-kms.js';
import { decryptGitTokenKmsEnvelope, prepareGitTokenKmsSeals } from './kms-envelope.js';
import { readBoundedJsonBody } from './lib/bounded-read.js';
import { resolveGitHubApiBaseUrl } from './lib/github-api-url.js';
import { GITHUB_TOKEN_EXPIRY_BUFFER_MS as EXPIRY_MS } from './lib/github-token-expiry.js';
import {
  readDevRsaPrivateKey,
  readGitTokenServiceSecret,
  type DevRsaPrivateKeyEnv,
} from './secrets';
import { isPersonalCommitSigningEnabledForUser } from './github-personal-commit-signing.js';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  claimRefreshLease,
  newRefreshLeaseAttemptId,
  releaseRefreshLease,
} from './lib/oauth-refresh-lease.js';

const RefreshErrorResponseSchema = z.object({ error: z.literal('bad_refresh_token') });

const DEFAULT_GITHUB_KMS_DEK_CACHE_MAX_ENTRIES = 1000;
const DEFAULT_GITHUB_KMS_DEK_CACHE_TTL_MS = 5 * 60 * 1000;

export type GitHubKmsDekCacheOptions = {
  maxEntries?: number;
  ttlMs?: number;
  /** Test seam; production uses the monotonic `performance.now()`. */
  now?: () => number;
};

export type GitHubKmsDekCache = {
  get(key: string): Uint8Array<ArrayBuffer> | undefined;
  set(key: string, dek: Uint8Array<ArrayBuffer>, authorizationId?: string): void;
  invalidateAuthorization(authorizationId: string): void;
  clear(): void;
};

/**
 * Bounded per-isolate DEK cache. Expiry is lazy against a monotonic clock, so it
 * needs no timers and runs unchanged in Cloudflare Workers. Keys are cryptographic
 * identities supplied by the KMS decrypter; entries carry the authorization that
 * populated them so refresh, revocation, and deletion can clear them.
 *
 * Revocation window: a warm hit skips Cloud KMS entirely, so disabling or
 * destroying a CryptoKeyVersion, or revoking the Worker's decrypt permission,
 * takes effect in a given isolate only once the cached entry expires (at most
 * `ttlMs`, 5 minutes by default) or is evicted. Row-level revocation, refresh,
 * and deletion invalidate the matching authorization's entries immediately;
 * recycling the isolate or deploying new code clears the whole cache.
 */
export function createGitHubKmsDekCache(options: GitHubKmsDekCacheOptions = {}): GitHubKmsDekCache {
  const maxEntries = Math.max(
    1,
    Math.floor(options.maxEntries ?? DEFAULT_GITHUB_KMS_DEK_CACHE_MAX_ENTRIES)
  );
  const ttlMs = Math.max(0, options.ttlMs ?? DEFAULT_GITHUB_KMS_DEK_CACHE_TTL_MS);
  const now = options.now ?? (() => performance.now());
  const entries = new Map<
    string,
    { dek: Uint8Array<ArrayBuffer>; expiresAt: number; authorizationId?: string }
  >();

  function drop(key: string): void {
    const entry = entries.get(key);
    if (!entry) return;
    entry.dek.fill(0);
    entries.delete(key);
  }

  function sweepExpired(current: number): void {
    for (const [key, entry] of entries) {
      if (entry.expiresAt <= current) drop(key);
    }
  }

  return {
    get(key) {
      const entry = entries.get(key);
      if (!entry) return undefined;
      if (entry.expiresAt <= now()) {
        drop(key);
        return undefined;
      }
      // Refresh recency without extending the insertion-based expiry.
      entries.delete(key);
      entries.set(key, entry);
      return entry.dek.slice();
    },
    set(key, dek, authorizationId) {
      drop(key);
      const current = now();
      sweepExpired(current);
      while (entries.size >= maxEntries) {
        const oldest = entries.keys().next();
        if (oldest.done) break;
        drop(oldest.value);
      }
      entries.set(key, {
        dek: dek.slice(),
        expiresAt: current + ttlMs,
        ...(authorizationId === undefined ? {} : { authorizationId }),
      });
    },
    invalidateAuthorization(authorizationId) {
      for (const [key, entry] of entries) {
        if (entry.authorizationId === authorizationId) drop(key);
      }
    },
    clear() {
      for (const key of entries.keys()) drop(key);
      entries.clear();
    },
  };
}

const defaultGitHubKmsDekCache = createGitHubKmsDekCache();

export function invalidateGitHubKmsDekCacheForAuthorization(authorizationId: string): void {
  defaultGitHubKmsDekCache.invalidateAuthorization(authorizationId);
}

/** Operational kill switch for the per-isolate cache; tests also call it between cases. */
export function clearGitHubKmsDekCache(): void {
  defaultGitHubKmsDekCache.clear();
}

export type AuthorizationRow = typeof user_github_app_tokens.$inferSelect;
type WorkerDb = ReturnType<typeof getWorkerDb>;
type WorkerTransaction = Parameters<Parameters<WorkerDb['transaction']>[0]>[0];
export type GitHubUserAuthorizationEnv = CloudflareEnv &
  KmsSigningEnv &
  DevRsaPrivateKeyEnv & {
    USER_GITHUB_APP_TOKEN_ACTIVE_KEY_ID?: string;
    USER_GITHUB_APP_TOKEN_ACTIVE_PUBLIC_KEY?: string;
    GITHUB_APP_CLIENT_ID?: string;
    GITHUB_APP_CLIENT_SECRET?: string;
    GITHUB_OAUTH_BASE_URL?: string;
    // Dev-only override that points the REST API at a local stub; absent in
    // production, where the probe uses real api.github.com.
    GITHUB_API_BASE_URL?: string;
    /** Comma-separated Kilo user ids allowed to use personal commit signing; `*` is every user. */
    GITHUB_PERSONAL_COMMIT_SIGNING_ENABLED_USER_IDS?: string;
    /** Comma-separated Kilo organization ids whose members may use personal commit signing. */
    GITHUB_PERSONAL_COMMIT_SIGNING_ENABLED_ORG_IDS?: string;
  };
type GitHubCredentialKind = 'access' | 'refresh' | 'signing_key';
type RefreshedCredentialKind = 'access' | 'refresh';

/**
 * Seals one refresh's access and refresh tokens. It is prepared before the provider
 * exchange, so a Cloud KMS failure never spends GitHub's single-use refresh token;
 * `seal` then runs with no network call. `aads` is the row identity it is bound to.
 */
export type GitHubCredentialWriter = {
  readonly aads: Readonly<Record<RefreshedCredentialKind, string>>;
  seal(kind: RefreshedCredentialKind, value: string): Promise<string>;
  wipe(): void;
};
/**
 * A writer prepared before any transaction, or the failure that prevented it. A
 * failure is kept rather than thrown so a disconnect that needs no refresh still
 * revokes; it surfaces only when a refresh would need the writer.
 */
export type PreparedGitHubCredentialWriter =
  | { status: 'prepared'; writer: GitHubCredentialWriter }
  | { status: 'failed'; error: unknown };
/**
 * A stored credential opened before any lock or lease, bound to the ciphertext it
 * opened. A failure is kept and surfaces only where the plaintext is needed.
 */
export type PreopenedGitHubCredential = {
  ciphertext: string | null;
  result: { status: 'available'; token: string } | { status: 'failed'; error: unknown };
};
type RevokeResult = 'revoked' | 'token_invalid';
/**
 * The refreshed row and the plaintext access token it sealed, so the revocation
 * that follows needs no Cloud KMS unwrap under its locks.
 */
type DisconnectRefreshResult =
  | { authorization: AuthorizationRow; accessToken: string }
  | 'terminal_refresh_token'
  | 'already_removed'
  | 'busy'
  | null;
type RefreshResult = 'refreshed' | 'transient_failure' | 'terminal_rejection';

export type GitHubAppCredentials = { clientId: string; clientSecret: string };

const GITHUB_USER_AUTHORIZATION_REQUEST_TIMEOUT_MS = 10_000;
/**
 * Lease headroom beyond the provider request budget for a GitHub commit
 * transaction: a fresh Worker DB connection may wait up to 15s to connect, and
 * the transaction may wait on up to two bounded 10s locks before releasing the
 * lease (matching packages/db/src/client.ts transaction bounds).
 */
export const GITHUB_LEASE_COMMIT_WAIT_BUDGET_MS = 15_000 + 2 * 10_000;

type AuthorizationRefreshInputs = {
  authorization: AuthorizationRow;
  clientId: string;
  clientSecret: string;
  refreshToken: string;
};

type GitHubProviderRefreshResult =
  | { status: 'available'; data: GitHubUserTokenResponse }
  | { status: 'terminal_rejection' }
  | { status: 'transient_failure' };

export class CredentialSelectionError extends Error {
  constructor(readonly reason: 'credential_unreadable' | 'credential_configuration_error') {
    super(reason);
    this.name = 'CredentialSelectionError';
  }
}

/**
 * A stored credential cannot be opened right now (Cloud KMS outage or
 * misconfiguration). It is not a verdict on the credential, so callers must not
 * fall back, revoke, or report the key as gone. The message stays
 * `temporarily_unavailable`, which the token route answers with a 503.
 */
export class GitHubCredentialTemporaryError extends Error {
  constructor() {
    super('temporarily_unavailable');
    this.name = 'GitHubCredentialTemporaryError';
  }
}

export class GitHubAppCredentialLifecycle {
  constructor(
    protected env: GitHubUserAuthorizationEnv,
    protected readonly ctx?: SecretsExecutionContext
  ) {}

  protected invalidateRepoPushPermissionCache(_authorizationId: string): void {}

  protected invalidateCredentialCaches(authorizationId: string): void {
    this.invalidateRepoPushPermissionCache(authorizationId);
    invalidateGitHubKmsDekCacheForAuthorization(authorizationId);
  }

  protected getDatabase(): WorkerDb {
    if (!this.env.HYPERDRIVE) {
      throw new EncryptionConfigurationError('GitHub authorization database is not configured');
    }
    return getWorkerDb(this.env.HYPERDRIVE.connectionString, { statement_timeout: 10_000 });
  }

  /**
   * The rollout allowlist, including organization membership. Pass the caller's
   * open connection so one request never opens a second one.
   */
  protected personalCommitSigningEnabledFor(
    kiloUserId: string,
    db?: Pick<WorkerDb, 'select'>
  ): Promise<boolean> {
    return isPersonalCommitSigningEnabledForUser(this.env, kiloUserId, db);
  }

  protected getGitHubOAuthAccessTokenUrl(): string {
    return buildGitHubOAuthAccessTokenUrl(this.env.GITHUB_OAUTH_BASE_URL);
  }

  private storedCiphertext(
    authorization: AuthorizationRow,
    kind: GitHubCredentialKind
  ): string | null {
    return kind === 'access'
      ? authorization.access_token_encrypted
      : kind === 'refresh'
        ? authorization.refresh_token_encrypted
        : authorization.signing_key_encrypted;
  }

  /** Opens a credential outside any lock or lease; the caller matches it to the locked row. */
  protected async preopenCredential(
    authorization: AuthorizationRow,
    kind: GitHubCredentialKind
  ): Promise<PreopenedGitHubCredential> {
    const ciphertext = this.storedCiphertext(authorization, kind);
    try {
      return {
        ciphertext,
        result: { status: 'available', token: await this.decryptCredential(authorization, kind) },
      };
    } catch (error) {
      return { ciphertext, result: { status: 'failed', error } };
    }
  }

  /**
   * The pre-opened plaintext when the locked row still stores the ciphertext it opened.
   * Only a row that changed concurrently is opened again here.
   */
  protected async openPreopened(
    preopened: PreopenedGitHubCredential | null,
    authorization: AuthorizationRow,
    kind: GitHubCredentialKind
  ): Promise<string> {
    if (preopened && preopened.ciphertext === this.storedCiphertext(authorization, kind)) {
      if (preopened.result.status === 'failed') throw preopened.result.error;
      return preopened.result.token;
    }
    return this.decryptCredential(authorization, kind);
  }

  protected async decryptCredential(
    authorization: AuthorizationRow,
    kind: GitHubCredentialKind
  ): Promise<string> {
    const encrypted = this.storedCiphertext(authorization, kind);
    if (encrypted !== null && classifyEnvelope(encrypted) === 'gcp-kms') {
      return this.decryptKmsCredential(encrypted, authorization, kind);
    }
    if (this.env.KMS_GCP) throw new CredentialSelectionError('credential_unreadable');

    let keys: Parameters<typeof decryptKeyedEnvelope>[2];
    try {
      keys = await this.getDecryptionKeys();
    } catch {
      throw new CredentialSelectionError('credential_configuration_error');
    }

    try {
      if (encrypted === null) throw new CredentialSelectionError('credential_unreadable');
      return decryptKeyedEnvelope(
        encrypted,
        GITHUB_USER_TOKEN_ENVELOPE_SCHEME,
        keys,
        this.getCredentialAad(authorization, kind)
      );
    } catch {
      throw new CredentialSelectionError('credential_unreadable');
    }
  }

  /**
   * A KMS row never loads the RSA keys. Neither a Cloud KMS outage nor a KMS
   * misconfiguration (missing binding, refused identity, wrong CryptoKey) is a
   * verdict on the credential, so both surface as `GitHubCredentialTemporaryError`:
   * a `CredentialSelectionError` would silently fall back to the managed
   * installation token.
   */
  private async decryptKmsCredential(
    encrypted: string,
    authorization: AuthorizationRow,
    kind: GitHubCredentialKind
  ): Promise<string> {
    const result = await decryptGitTokenKmsEnvelope(
      this.env,
      encrypted,
      this.getCredentialAad(authorization, kind),
      { dekCacheStore: this.kmsDekCacheStoreFor(authorization.id) }
    );
    switch (result.status) {
      case 'available':
        return result.plaintext;
      case 'configuration_error':
      case 'temporarily_unavailable':
        throw new GitHubCredentialTemporaryError();
      case 'unreadable':
        throw new CredentialSelectionError('credential_unreadable');
    }
  }

  private kmsDekCacheStoreFor(authorizationId: string): GcpKmsDekCache {
    return {
      get: key => defaultGitHubKmsDekCache.get(key),
      set: (key, dek) => defaultGitHubKmsDekCache.set(key, dek, authorizationId),
    };
  }

  private async getDecryptionKeys(): Promise<Parameters<typeof decryptKeyedEnvelope>[2]> {
    const activeKeyId = this.env.USER_GITHUB_APP_TOKEN_ACTIVE_KEY_ID;
    const activePrivateKeyEncoded = await readDevRsaPrivateKey(
      this.env,
      'USER_GITHUB_APP_TOKEN_ACTIVE_PRIVATE_KEY'
    );
    if (!activeKeyId || !activePrivateKeyEncoded) {
      throw new EncryptionConfigurationError(
        'Active GitHub user-token private key is not configured'
      );
    }
    const activePrivateKey = this.decodePemKey(activePrivateKeyEncoded);
    this.validatePrivateKey(activePrivateKey);

    return {
      active: { keyId: activeKeyId, privateKeyPem: activePrivateKey },
      decrypt: await this.getPreviousDecryptionKeys(),
    };
  }

  /**
   * Decrypt-only slots for wrapping keys that are no longer active. A key
   * rotation keeps every envelope written under the previous key readable for
   * as long as the slot is provisioned. An unconfigured or unparsable ring
   * yields no slots; the active key still serves every current envelope.
   */
  private async getPreviousDecryptionKeys(): Promise<EnvelopePrivateKeySlot[]> {
    let encoded: string;
    try {
      encoded = await readDevRsaPrivateKey(this.env, 'USER_GITHUB_APP_TOKEN_DECRYPT_PRIVATE_KEYS');
    } catch {
      return [];
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(encoded);
    } catch {
      return [];
    }
    const slots = z
      .array(z.object({ keyId: z.string().min(1), privateKey: z.string().min(1) }))
      .max(4)
      .safeParse(parsed);
    if (!slots.success) return [];
    const result: EnvelopePrivateKeySlot[] = [];
    for (const slot of slots.data) {
      try {
        const privateKeyPem = this.decodePemKey(slot.privateKey);
        this.validatePrivateKey(privateKeyPem);
        result.push({ keyId: slot.keyId, privateKeyPem });
      } catch {
        // One unusable slot must not disable the rest of the ring.
      }
    }
    return result;
  }

  /**
   * With the production `KMS_GCP` binding, wraps both DEKs under `scm-oauth` now and
   * never loads an RSA key; a KMS failure is a `GitHubCredentialTemporaryError` with no
   * RSA fallback. Without the binding (dev, local), the legacy RSA writer runs, and a
   * missing RSA key fails here too, before any refresh token is spent.
   */
  protected async prepareCredentialWriter(
    authorization: AuthorizationRow
  ): Promise<GitHubCredentialWriter> {
    const aads = {
      access: this.getCredentialAad(authorization, 'access'),
      refresh: this.getCredentialAad(authorization, 'refresh'),
    };
    if (this.env.KMS_GCP) {
      const prepared = await prepareGitTokenKmsSeals(this.env, aads);
      if (prepared.status !== 'prepared') throw new GitHubCredentialTemporaryError();
      return { aads, seal: prepared.seals.seal, wipe: prepared.seals.wipe };
    }
    const key = this.requireActiveEncryptionKey();
    return {
      aads,
      async seal(kind, value) {
        try {
          return encryptKeyedEnvelope(value, GITHUB_USER_TOKEN_ENVELOPE_SCHEME, key, aads[kind]);
        } catch {
          throw new CredentialSelectionError('credential_configuration_error');
        }
      },
      wipe() {},
    };
  }

  /** Prepares outside any lock; the owner wipes a prepared writer in its `finally`. */
  protected async tryPrepareCredentialWriter(
    authorization: AuthorizationRow
  ): Promise<PreparedGitHubCredentialWriter> {
    try {
      return { status: 'prepared', writer: await this.prepareCredentialWriter(authorization) };
    } catch (error) {
      return { status: 'failed', error };
    }
  }

  private requireActiveEncryptionKey(): { keyId: string; publicKeyPem: string } {
    const keyId = this.env.USER_GITHUB_APP_TOKEN_ACTIVE_KEY_ID;
    const publicKeyEncoded = this.env.USER_GITHUB_APP_TOKEN_ACTIVE_PUBLIC_KEY;
    if (!keyId || !publicKeyEncoded) {
      throw new CredentialSelectionError('credential_configuration_error');
    }
    try {
      const publicKeyPem = this.decodePemKey(publicKeyEncoded);
      const publicKey = createPublicKey(publicKeyPem);
      if (publicKey.asymmetricKeyType !== 'rsa') {
        throw new EncryptionConfigurationError('Active GitHub user-token public key must be RSA');
      }
      return { keyId, publicKeyPem };
    } catch {
      throw new CredentialSelectionError('credential_configuration_error');
    }
  }

  private async persistRefreshedCredentials(
    tx: WorkerTransaction,
    authorization: AuthorizationRow,
    data: GitHubUserTokenResponse,
    writer: GitHubCredentialWriter
  ): Promise<
    | { status: 'updated'; authorization: AuthorizationRow }
    | { status: 'sealing_failed' }
    | { status: 'conflict' }
  > {
    let access: string;
    let refresh: string;
    try {
      // Local AES-GCM only: no Cloud KMS call runs under the identity or grant lock.
      [access, refresh] = await Promise.all([
        writer.seal('access', data.access_token),
        writer.seal('refresh', data.refresh_token),
      ]);
    } catch {
      return { status: 'sealing_failed' };
    }
    const now = Date.now();
    const [updated] = await tx
      .update(user_github_app_tokens)
      .set({
        access_token_encrypted: access,
        access_token_expires_at: new Date(now + data.expires_in * 1000).toISOString(),
        refresh_token_encrypted: refresh,
        refresh_token_expires_at: new Date(
          now + data.refresh_token_expires_in * 1000
        ).toISOString(),
        credential_version: sql`${user_github_app_tokens.credential_version} + 1`,
        last_used_at: new Date().toISOString(),
      })
      .where(
        and(
          eq(user_github_app_tokens.id, authorization.id),
          eq(user_github_app_tokens.credential_version, authorization.credential_version),
          isNull(user_github_app_tokens.revoked_at)
        )
      )
      .returning();
    if (!updated) {
      this.invalidateCredentialCaches(authorization.id);
      return { status: 'conflict' };
    }
    return { status: 'updated', authorization: updated };
  }

  private writerMatches(writer: GitHubCredentialWriter, authorization: AuthorizationRow): boolean {
    return (
      writer.aads.access === this.getCredentialAad(authorization, 'access') &&
      writer.aads.refresh === this.getCredentialAad(authorization, 'refresh')
    );
  }

  private getCredentialAad(authorization: AuthorizationRow, kind: GitHubCredentialKind): string {
    return buildGitHubUserTokenAad(
      authorization.kilo_user_id,
      authorization.github_app_type,
      authorization.github_user_id,
      kind
    );
  }

  protected decodePemKey(encodedKey: string): string {
    const pemKey = Buffer.from(encodedKey, 'base64').toString('utf8');
    if (!pemKey) {
      throw new EncryptionConfigurationError('GitHub user-token key is invalid');
    }
    return pemKey;
  }

  protected validatePrivateKey(privateKeyPem: string): void {
    try {
      const privateKey = createPrivateKey(privateKeyPem);
      if (privateKey.asymmetricKeyType !== 'rsa') {
        throw new Error('Private key must be RSA');
      }
    } catch (error) {
      throw new EncryptionConfigurationError('GitHub user-token private key is invalid', {
        cause: error,
      });
    }
  }

  protected async refreshAuthorizationWithLock(
    db: WorkerDb,
    candidate: AuthorizationRow,
    options: { force?: boolean } = {}
  ): Promise<RefreshResult> {
    // Every Cloud KMS call runs before the exchange lease is claimed: wrapping the new
    // DEKs (GitHub refresh tokens are single-use, so a failure after the exchange would
    // discard the rotated grant) and unwrapping the stored refresh token. KMS latency
    // inside the lease would eat the window the exchange needs.
    const [prepared, refreshToken] = await Promise.all([
      this.tryPrepareCredentialWriter(candidate),
      this.preopenCredential(candidate, 'refresh'),
    ]);
    if (prepared.status === 'failed') {
      if (prepared.error instanceof GitHubCredentialTemporaryError) return 'transient_failure';
      throw prepared.error;
    }
    const writer = prepared.writer;
    try {
      const attemptId = newRefreshLeaseAttemptId();
      const decision = await db.transaction(tx =>
        this.readRefreshDecision(tx, candidate, attemptId, options, refreshToken)
      );
      if (typeof decision !== 'object') return decision;
      const refreshed = await this.requestAuthorizationRefresh(decision.inputs);
      const result = await db.transaction(tx =>
        this.commitRefresh(tx, candidate, refreshed, attemptId, writer)
      );
      if (result === 'refreshed') this.invalidateCredentialCaches(candidate.id);
      return result;
    } finally {
      writer.wipe();
    }
  }

  protected async readRefreshDecision(
    tx: WorkerTransaction,
    candidate: AuthorizationRow,
    attemptId: string,
    options: { force?: boolean },
    refreshToken: PreopenedGitHubCredential
  ): Promise<{ status: 'refresh'; inputs: AuthorizationRefreshInputs } | RefreshResult> {
    const lease = { kind: 'user-github-app-token' as const, credentialId: candidate.id };
    const initial = await this.selectAuthorizationForRefresh(tx, candidate, options);
    if (typeof initial !== 'object') return initial;

    const clientId = this.env.GITHUB_APP_CLIENT_ID;
    const clientSecret = await readGitTokenServiceSecret(
      this.env,
      'GITHUB_APP_CLIENT_SECRET',
      this.ctx
    );
    if (!clientId || !clientSecret) return 'transient_failure';
    // Only the attempt that holds the exchange lease may use the refresh token:
    // a second concurrent exchange would make one of the two attempts look like
    // a rejected credential.
    const claimed = await claimRefreshLease(tx, {
      ...lease,
      attemptId,
      providerRequestBudgetMs: GITHUB_USER_AUTHORIZATION_REQUEST_TIMEOUT_MS,
      commitWaitBudgetMs: GITHUB_LEASE_COMMIT_WAIT_BUDGET_MS,
    });
    if (!claimed) return 'transient_failure';

    // The claim can wait for a holder that then commits, so re-read the row this
    // exchange will use and give the lease back when it is no longer the row to
    // refresh.
    const current = await this.selectAuthorizationForRefresh(tx, candidate, options);
    if (typeof current !== 'object') {
      await releaseRefreshLease(tx, { ...lease, attemptId });
      return current;
    }
    // The refresh token was opened before the lease; a row that now stores another one
    // changed concurrently, so give the lease back rather than unwrap inside it.
    if (refreshToken.ciphertext !== current.authorization.refresh_token_encrypted) {
      await releaseRefreshLease(tx, { ...lease, attemptId });
      return 'transient_failure';
    }
    if (refreshToken.result.status === 'failed') {
      await releaseRefreshLease(tx, { ...lease, attemptId });
      throw refreshToken.result.error;
    }

    return {
      status: 'refresh',
      inputs: {
        authorization: current.authorization,
        clientId,
        clientSecret,
        refreshToken: refreshToken.result.token,
      },
    };
  }

  protected async selectAuthorizationForRefresh(
    tx: WorkerTransaction,
    candidate: AuthorizationRow,
    options: { force?: boolean }
  ): Promise<{ authorization: AuthorizationRow } | RefreshResult> {
    const [authorization] = await tx
      .select()
      .from(user_github_app_tokens)
      .where(eq(user_github_app_tokens.id, candidate.id))
      .limit(1);
    if (!authorization) {
      this.invalidateCredentialCaches(candidate.id);
      return 'transient_failure';
    }
    if (authorization.revoked_at) {
      this.invalidateCredentialCaches(candidate.id);
      return 'terminal_rejection';
    }
    if (authorization.credential_source !== 'github_app') return 'refreshed';
    if (authorization.credential_version !== candidate.credential_version) {
      // Another request already refreshed/rotated this grant. The current row is
      // healthy (present and not revoked), so accept the concurrent winner's
      // credential rather than failing: the caller re-reads the current row.
      return 'refreshed';
    }
    if (
      !options.force &&
      new Date(authorization.access_token_expires_at ?? 0).getTime() - Date.now() >= EXPIRY_MS
    ) {
      return 'refreshed';
    }
    return { authorization };
  }

  protected async requestAuthorizationRefresh(
    inputs: AuthorizationRefreshInputs
  ): Promise<GitHubProviderRefreshResult> {
    let response: Response;
    try {
      response = await fetch(this.getGitHubOAuthAccessTokenUrl(), {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_id: inputs.clientId,
          client_secret: inputs.clientSecret,
          grant_type: 'refresh_token',
          refresh_token: inputs.refreshToken,
        }),
        // Bounded deadline for the provider token request.
        signal: AbortSignal.timeout(GITHUB_USER_AUTHORIZATION_REQUEST_TIMEOUT_MS),
      });
    } catch {
      return { status: 'transient_failure' };
    }

    const stream = response.body;
    if (!stream) return { status: 'transient_failure' };
    let responseBody: unknown;
    try {
      responseBody = await readBoundedJsonBody(stream, 64 * 1024);
    } catch {
      return { status: 'transient_failure' };
    }
    if (RefreshErrorResponseSchema.safeParse(responseBody).success) {
      return { status: 'terminal_rejection' };
    }
    if (!response.ok) return { status: 'transient_failure' };
    const parsed = GitHubUserTokenResponseSchema.safeParse(responseBody);
    return parsed.success
      ? { status: 'available', data: parsed.data }
      : { status: 'transient_failure' };
  }

  protected async commitRefresh(
    tx: WorkerTransaction,
    candidate: AuthorizationRow,
    refreshed: GitHubProviderRefreshResult,
    attemptId: string,
    writer: GitHubCredentialWriter
  ): Promise<RefreshResult> {
    await lockGitHubGrant(tx, candidate.github_user_id);
    // Losing the lease means it expired mid-exchange and another attempt owns
    // the provider exchange, so this answer describes a generation that may no
    // longer be current: neither persist it nor report it as a rejection.
    const holdsLease = await releaseRefreshLease(tx, {
      kind: 'user-github-app-token',
      credentialId: candidate.id,
      attemptId,
    });
    if (!holdsLease) return 'transient_failure';
    const [authorization] = await tx
      .select()
      .from(user_github_app_tokens)
      .where(eq(user_github_app_tokens.id, candidate.id))
      .limit(1);
    if (!authorization) {
      this.invalidateCredentialCaches(candidate.id);
      return 'transient_failure';
    }
    if (authorization.revoked_at) {
      this.invalidateCredentialCaches(candidate.id);
      return 'terminal_rejection';
    }
    if (authorization.credential_source !== 'github_app') return 'refreshed';
    if (authorization.credential_version !== candidate.credential_version) {
      // A concurrent refresh committed the new secrets while this request
      // waited on the token endpoint: its credential is current and healthy.
      return 'refreshed';
    }
    if (refreshed.status !== 'available') return refreshed.status;
    if (!this.writerMatches(writer, authorization)) return 'transient_failure';

    const persisted = await this.persistRefreshedCredentials(
      tx,
      authorization,
      refreshed.data,
      writer
    );
    // The lease release above commits and a sealing failure leaves the stored
    // generation untouched.
    if (persisted.status === 'sealing_failed') return 'transient_failure';
    if (persisted.status === 'updated') return 'refreshed';

    const [winner] = await tx
      .select()
      .from(user_github_app_tokens)
      .where(eq(user_github_app_tokens.id, authorization.id))
      .limit(1);
    if (winner && !winner.revoked_at) return 'refreshed';
    return 'transient_failure';
  }

  /**
   * Reads the long-lived App credentials from STS. Disconnect callers resolve
   * them before claiming a reservation, so a cold-start secret read cannot
   * outlast the lease it protects.
   */
  protected async readGitHubAppCredentials(): Promise<GitHubAppCredentials | null> {
    const clientId = this.env.GITHUB_APP_CLIENT_ID;
    const clientSecret = await readGitTokenServiceSecret(
      this.env,
      'GITHUB_APP_CLIENT_SECRET',
      this.ctx
    );
    if (!clientId || !clientSecret) return null;
    return { clientId, clientSecret };
  }

  protected async requireGitHubAppCredentials(): Promise<GitHubAppCredentials> {
    const credentials = await this.readGitHubAppCredentials();
    if (!credentials) {
      throw new EncryptionConfigurationError(
        'GitHub App revocation credentials are not configured'
      );
    }
    return credentials;
  }

  protected async revokeAuthorizationOnGitHub(
    accessToken: string,
    credentials?: GitHubAppCredentials
  ): Promise<RevokeResult> {
    const { clientId, clientSecret } = credentials ?? (await this.requireGitHubAppCredentials());
    const basicAuth = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
    const response = await fetch(
      buildGitHubAppGrantRevocationUrl(
        clientId,
        resolveGitHubApiBaseUrl(this.env.GITHUB_API_BASE_URL)
      ),
      {
        method: 'DELETE',
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Basic ${basicAuth}`,
          'Content-Type': 'application/json',
          'User-Agent': 'Kilo-Git-Token-Service',
        },
        body: JSON.stringify({ access_token: accessToken }),
        // Bounded deadline for the provider revocation request.
        signal: AbortSignal.timeout(GITHUB_USER_AUTHORIZATION_REQUEST_TIMEOUT_MS),
      }
    );
    try {
      if (response.ok || response.status === 404) return 'revoked';
      if (response.status === 401 || response.status === 403 || response.status === 422) {
        return 'token_invalid';
      }
      throw new Error(`GitHub authorization revocation failed (${response.status})`);
    } finally {
      await response.body?.cancel().catch(() => undefined);
    }
  }

  /**
   * `prepared` was built before any transaction, so no Cloud KMS or STS call runs
   * inside the claim or commit transaction. The lease is committed before the
   * provider exchange and released in a separate short transaction afterward.
   * The caller owns and wipes `prepared`.
   */
  protected async refreshAuthorizationForDisconnect(
    db: WorkerDb,
    authorization: AuthorizationRow,
    prepared: PreparedGitHubCredentialWriter | null,
    preopenedRefresh: PreopenedGitHubCredential | null,
    credentials?: GitHubAppCredentials
  ): Promise<DisconnectRefreshResult> {
    const resolved = credentials ?? (await this.readGitHubAppCredentials());
    if (!resolved) return null;
    const { clientId, clientSecret } = resolved;
    if (new Date(authorization.refresh_token_expires_at ?? 0).getTime() <= Date.now()) {
      return 'terminal_refresh_token';
    }
    // Fail before the exchange: a Cloud KMS outage, or a grant that changed identity
    // since the writer was prepared, must not spend GitHub's single-use refresh token.
    if (prepared?.status === 'failed') throw prepared.error;
    if (!prepared || !this.writerMatches(prepared.writer, authorization)) {
      throw new GitHubCredentialTemporaryError();
    }
    const writer = prepared.writer;
    // Opened before any transaction; only a row that changed since the caller's
    // read is opened here, and still before the lease is claimed.
    const refreshToken = await this.openPreopened(preopenedRefresh, authorization, 'refresh');
    // Only an attempt that holds the provider exchange lease may use the stored
    // refresh credential, for the same reason the session refresh path
    // documents: exchanges are serialized so each attempt sees a consistent
    // provider answer.
    const attemptId = newRefreshLeaseAttemptId();
    const lease = { kind: 'user-github-app-token' as const, credentialId: authorization.id };
    const expected = {
      authorizationId: authorization.id,
      credentialVersion: authorization.credential_version,
    };
    // Claim and commit the exchange lease in a short transaction, before any
    // provider network call, so the lease never stays uncommitted across it.
    const claimed = await db.transaction(async tx => {
      const initial = await lockGitHubIdentity(tx, authorization.kilo_user_id, expected);
      if (!initial) return { status: 'conflict' } as const;
      await lockGitHubGrant(tx, initial.github_user_id);
      const current = await lockGitHubIdentity(tx, authorization.kilo_user_id, expected);
      if (!current) return { status: 'conflict' } as const;
      if (current.revoked_at) {
        await this.deleteCurrentAuthorization(tx, current);
        return { status: 'already_removed' } as const;
      }
      if (
        current.credential_source !== 'github_app' ||
        current.github_user_id !== authorization.github_user_id ||
        current.refresh_token_encrypted !== authorization.refresh_token_encrypted
      ) {
        return { status: 'conflict' } as const;
      }
      const ownsLease = await claimRefreshLease(tx, {
        ...lease,
        attemptId,
        providerRequestBudgetMs: GITHUB_USER_AUTHORIZATION_REQUEST_TIMEOUT_MS,
        commitWaitBudgetMs: GITHUB_LEASE_COMMIT_WAIT_BUDGET_MS,
      });
      return ownsLease ? ({ status: 'claimed' } as const) : ({ status: 'busy' } as const);
    });
    if (claimed.status === 'already_removed') return 'already_removed';
    if (claimed.status === 'busy') return 'busy';
    if (claimed.status === 'conflict') throw new GitHubIdentityConflictError();
    const refreshed = await this.requestAuthorizationRefresh({
      authorization,
      clientId,
      clientSecret,
      refreshToken,
    });
    // Release the lease and persist in a separate short transaction. A changed
    // credential generation is a conflict, never adopted as this disconnect's.
    const committed = await db.transaction(async tx => {
      await lockGitHubIdentityWrites(tx, authorization.kilo_user_id);
      await lockGitHubGrant(tx, authorization.github_user_id);
      const holdsLease = await releaseRefreshLease(tx, { ...lease, attemptId });
      if (!holdsLease) return { status: 'failed' } as const;
      if (refreshed.status === 'terminal_rejection') {
        return { status: 'terminal' } as const;
      }
      if (refreshed.status !== 'available') return { status: 'failed' } as const;
      const [current] = await tx
        .select()
        .from(user_github_app_tokens)
        .where(eq(user_github_app_tokens.id, authorization.id))
        .limit(1);
      if (!current) {
        this.invalidateCredentialCaches(authorization.id);
        return { status: 'absent' } as const;
      }
      if (
        current.revoked_at ||
        current.credential_source !== 'github_app' ||
        current.credential_version !== authorization.credential_version ||
        current.github_user_id !== authorization.github_user_id ||
        current.refresh_token_encrypted !== authorization.refresh_token_encrypted
      ) {
        this.invalidateCredentialCaches(authorization.id);
        return { status: 'conflict' } as const;
      }
      const data = refreshed.data;
      const persisted = await this.persistRefreshedCredentials(tx, authorization, data, writer);
      if (persisted.status === 'sealing_failed') return { status: 'failed' } as const;
      if (persisted.status === 'conflict') return { status: 'conflict' } as const;
      this.invalidateCredentialCaches(authorization.id);
      return {
        status: 'refreshed',
        authorization: persisted.authorization,
        accessToken: data.access_token,
      } as const;
    });
    if (committed.status === 'terminal') return 'terminal_refresh_token';
    if (committed.status === 'conflict') throw new GitHubIdentityConflictError();
    if (committed.status !== 'refreshed') return null;
    return {
      authorization: committed.authorization,
      accessToken: committed.accessToken,
    };
  }

  protected async deleteCurrentAuthorization(
    db: WorkerTransaction,
    authorization: AuthorizationRow
  ): Promise<void> {
    this.invalidateCredentialCaches(authorization.id);
    const [current] = await db
      .select({ kmsKeyArn: user_github_app_tokens.signing_key_kms_key_arn })
      .from(user_github_app_tokens)
      .where(eq(user_github_app_tokens.id, authorization.id))
      .for('update');
    const deleted = await db
      .delete(user_github_app_tokens)
      .where(
        and(
          eq(user_github_app_tokens.id, authorization.id),
          eq(user_github_app_tokens.credential_version, authorization.credential_version)
        )
      )
      .returning({ id: user_github_app_tokens.id });
    if (deleted.length === 0) {
      const [remaining] = await db
        .select()
        .from(user_github_app_tokens)
        .where(eq(user_github_app_tokens.id, authorization.id))
        .limit(1);
      if (remaining) throw new Error('GitHub authorization changed during disconnect');
      return;
    }
    await db
      .update(user_github_forge_grants)
      .set({ next_retire_attempt_at: sql`now()` })
      .where(
        and(
          eq(user_github_forge_grants.authorization_id, authorization.id),
          eq(user_github_forge_grants.next_retire_attempt_at, sql`'infinity'::timestamptz`)
        )
      );
    if (current?.kmsKeyArn) {
      await db
        .insert(github_signing_key_cleanups)
        .values({ kms_key_arn: current.kmsKeyArn, reason: 'disconnected' })
        .onConflictDoNothing();
    }
  }

  protected async revokeCurrentGeneration(
    db: WorkerDb,
    authorization: AuthorizationRow,
    reason: string
  ): Promise<void> {
    this.invalidateCredentialCaches(authorization.id);
    await db.transaction(async tx => {
      const [current] = await tx
        .select({ kmsKeyArn: user_github_app_tokens.signing_key_kms_key_arn })
        .from(user_github_app_tokens)
        .where(eq(user_github_app_tokens.id, authorization.id))
        .for('update');
      const revoked = await tx
        .update(user_github_app_tokens)
        .set({
          revoked_at: new Date().toISOString(),
          revocation_reason: reason,
          // A later same-account reconnect must not silently reactivate the old key.
          signing_key_encrypted: null,
          signing_key_kms_key_arn: null,
          signing_public_key: null,
          signing_key_updated_at: null,
          signing_key_version: sql`${user_github_app_tokens.signing_key_version} + 1`,
        })
        .where(
          and(
            eq(user_github_app_tokens.id, authorization.id),
            eq(user_github_app_tokens.credential_version, authorization.credential_version),
            isNull(user_github_app_tokens.revoked_at)
          )
        )
        .returning({ id: user_github_app_tokens.id });
      if (revoked.length > 0) {
        await tx
          .update(user_github_forge_grants)
          .set({ next_retire_attempt_at: sql`now()` })
          .where(
            and(
              eq(user_github_forge_grants.authorization_id, authorization.id),
              eq(user_github_forge_grants.next_retire_attempt_at, sql`'infinity'::timestamptz`)
            )
          );
      }
      if (revoked.length > 0 && current?.kmsKeyArn) {
        await tx
          .insert(github_signing_key_cleanups)
          .values({ kms_key_arn: current.kmsKeyArn, reason: 'revoked' })
          .onConflictDoNothing();
      }
    });
  }
}
