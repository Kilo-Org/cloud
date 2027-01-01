import { createPrivateKey, createPublicKey } from 'node:crypto';
import { classifyEnvelope, decryptKeyedEnvelope, encryptKeyedEnvelope } from '@kilocode/encryption';
import { getWorkerDb } from '@kilocode/db/client';
import {
  kilocode_users,
  organization_memberships,
  organizations,
  platform_integrations,
  platform_oauth_credentials,
} from '@kilocode/db/schema';
import {
  BITBUCKET_OAUTH_CREDENTIAL_ENVELOPE_SCHEME,
  BitbucketIntegrationMetadataSchema,
  BitbucketOAuthCredentialRowSchema,
  buildBitbucketOAuthCredentialAad,
  normalizeBitbucketOAuthScopes,
  type BitbucketOAuthCredentialRow,
  type BitbucketWorkspace,
} from '@kilocode/worker-utils/bitbucket-workspace-access-token';
import { and, eq, exists, isNull, lte, or, sql } from 'drizzle-orm';
import { availableAccountCondition } from './account-availability.js';
import {
  decryptGitTokenKmsEnvelope,
  gitTokenKmsDekCacheScope,
  gitTokenKmsDekCacheStoreFor,
  invalidateGitTokenKmsDekCacheScope,
  prepareGitTokenKmsSeals,
} from './kms-envelope.js';
import { readBoundedJsonBody } from './lib/bounded-read.js';
import {
  readDevRsaPrivateKey,
  readGitTokenServiceSecret,
  type DevRsaPrivateKeyEnv,
} from './secrets';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { z } from 'zod';
import {
  claimRefreshLease,
  newRefreshLeaseAttemptId,
  releaseRefreshLease,
} from './lib/oauth-refresh-lease.js';
import { isLastUsedAtFresh, lastUsedAtStaleBefore } from './lib/last-used-at.js';

const BITBUCKET_PLATFORM = 'bitbucket';
export const BITBUCKET_API_MINIMUM_VALIDITY_MS = 5 * 60 * 1000;
export const BITBUCKET_CLOUD_AGENT_MINIMUM_VALIDITY_MS = 55 * 60 * 1000;

const RefreshResponseSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1),
  token_type: z
    .string()
    .transform(value => value.toLowerCase())
    .pipe(z.literal('bearer')),
  expires_in: z
    .number()
    .int()
    .positive()
    .max(24 * 60 * 60),
  scope: z.string(),
});
const RefreshErrorSchema = z.object({ error: z.string() });

export type BitbucketAuthorizationOwner = {
  userId: string;
  orgId?: string;
};
export type BitbucketWorkspaceIdentity = BitbucketWorkspace;
export type BitbucketAuthorizationResult =
  | {
      status: 'available';
      token: string;
      integrationId: string;
      credentialId: string;
      workspace: BitbucketWorkspaceIdentity;
    }
  | { status: 'not_connected' }
  | { status: 'workspace_selection_required' }
  | { status: 'reconnect_required' }
  | { status: 'temporarily_unavailable' };

type WorkerDb = ReturnType<typeof getWorkerDb>;
type WorkerTransaction = Parameters<Parameters<WorkerDb['transaction']>[0]>[0];
type BitbucketAuthorizationEnv = Pick<CloudflareEnv, 'HYPERDRIVE' | 'STS' | 'BITBUCKET_CLIENT_ID'> &
  DevRsaPrivateKeyEnv & {
    BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_KEY_ID?: string;
    BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_PUBLIC_KEY?: string;
  };

export type ActiveAuthorization = {
  credential: BitbucketOAuthCredentialRow;
  integrationId: string;
  owner: BitbucketAuthorizationOwner;
  scopes: string[] | null;
  workspace: BitbucketWorkspaceIdentity;
};

const BITBUCKET_OAUTH_TOKEN_TIMEOUT_MS = 10_000;

type BitbucketRefreshOutcome =
  | { status: 'available'; authorization: ActiveAuthorization; accessToken?: string }
  | Exclude<BitbucketAuthorizationResult, { status: 'available' }>;

type CredentialKind = 'access' | 'refresh';

/**
 * Seals one refresh's tokens. It is prepared before the provider exchange, so a Cloud
 * KMS failure never spends Bitbucket's refresh token; `seal` then runs with no network
 * call. `aads` is the row identity it is bound to.
 */
type BitbucketCredentialWriter = {
  readonly aads: Readonly<Record<CredentialKind, string>>;
  seal(kind: CredentialKind, value: string): Promise<string>;
  wipe(): void;
};

type DecryptedCredential =
  | { status: 'available'; token: string }
  | { status: 'unreadable' }
  | { status: 'temporarily_unavailable' };

type BitbucketRefreshInputs = {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
};

type BitbucketClientCredentials = { clientId: string; clientSecret: string };

type ResolvedBitbucketClientCredentials =
  | { status: 'resolved'; credentials: BitbucketClientCredentials | null }
  | { status: 'failed'; error: unknown }
  | { status: 'deferred' };

type BitbucketProviderRefreshResult =
  | {
      status: 'available';
      accessToken: string;
      refreshToken: string;
      expiresIn: number;
      scopes: string[];
    }
  | { status: 'invalid_grant' }
  | { status: 'temporarily_unavailable' };

function hasRequiredStoredScopes(scopes: string[] | null): boolean {
  if (!scopes) return false;
  return normalizeBitbucketOAuthScopes(scopes.join(' ')).status === 'valid';
}

function ownerCondition(owner: BitbucketAuthorizationOwner) {
  return owner.orgId
    ? and(
        eq(platform_integrations.owned_by_organization_id, owner.orgId),
        isNull(platform_integrations.owned_by_user_id)
      )
    : and(
        eq(platform_integrations.owned_by_user_id, owner.userId),
        isNull(platform_integrations.owned_by_organization_id)
      );
}

export function buildLiveBitbucketOAuthParentCondition(
  db: WorkerDb | WorkerTransaction,
  owner: BitbucketAuthorizationOwner,
  integrationId: string
) {
  const baseConditions = [
    eq(platform_integrations.id, integrationId),
    ownerCondition(owner),
    eq(platform_integrations.platform, BITBUCKET_PLATFORM),
    eq(platform_integrations.integration_status, 'active'),
    isNull(platform_integrations.suspended_at),
    isNull(platform_integrations.auth_invalid_at),
  ];

  if (owner.orgId) {
    return exists(
      db
        .select({ id: platform_integrations.id })
        .from(platform_integrations)
        .innerJoin(
          kilocode_users,
          and(eq(kilocode_users.id, owner.userId), availableAccountCondition())
        )
        .innerJoin(
          organizations,
          eq(organizations.id, platform_integrations.owned_by_organization_id)
        )
        .innerJoin(
          organization_memberships,
          and(
            eq(
              organization_memberships.organization_id,
              platform_integrations.owned_by_organization_id
            ),
            eq(organization_memberships.kilo_user_id, owner.userId)
          )
        )
        .where(and(...baseConditions, isNull(organizations.deleted_at)))
    );
  }

  return exists(
    db
      .select({ id: platform_integrations.id })
      .from(platform_integrations)
      .innerJoin(
        kilocode_users,
        and(eq(kilocode_users.id, owner.userId), availableAccountCondition())
      )
      .where(and(...baseConditions))
  );
}

function liveCredentialFence(
  db: WorkerDb | WorkerTransaction,
  owner: BitbucketAuthorizationOwner,
  integrationId: string,
  credentialId: string,
  credentialVersion: number
) {
  return and(
    eq(platform_oauth_credentials.id, credentialId),
    eq(platform_oauth_credentials.platform_integration_id, integrationId),
    eq(platform_oauth_credentials.credential_version, credentialVersion),
    isNull(platform_oauth_credentials.revoked_at),
    buildLiveBitbucketOAuthParentCondition(db, owner, integrationId)
  );
}

export function buildBitbucketOAuthCredentialUpdateCondition(
  db: WorkerDb | WorkerTransaction,
  owner: BitbucketAuthorizationOwner,
  integrationId: string,
  credentialId: string,
  credentialVersion: number,
  staleBefore: string
) {
  return and(
    liveCredentialFence(db, owner, integrationId, credentialId, credentialVersion),
    or(
      isNull(platform_oauth_credentials.last_used_at),
      lte(platform_oauth_credentials.last_used_at, staleBefore)
    )
  );
}

export function buildBitbucketAuthorizationQuery(
  db: WorkerDb | WorkerTransaction,
  owner: BitbucketAuthorizationOwner
) {
  const currentOrganizationMembership = owner.orgId
    ? exists(
        db
          .select({ id: organization_memberships.id })
          .from(organization_memberships)
          .innerJoin(organizations, eq(organizations.id, organization_memberships.organization_id))
          .where(
            and(
              eq(organization_memberships.organization_id, owner.orgId),
              eq(organization_memberships.kilo_user_id, owner.userId),
              isNull(organizations.deleted_at)
            )
          )
      )
    : undefined;

  return db
    .select({
      credential: platform_oauth_credentials,
      integrationId: platform_integrations.id,
      integrationStatus: platform_integrations.integration_status,
      suspendedAt: platform_integrations.suspended_at,
      authInvalidAt: platform_integrations.auth_invalid_at,
      installationId: platform_integrations.platform_installation_id,
      accountId: platform_integrations.platform_account_id,
      accountLogin: platform_integrations.platform_account_login,
      scopes: platform_integrations.scopes,
      metadata: platform_integrations.metadata,
    })
    .from(platform_integrations)
    .leftJoin(
      platform_oauth_credentials,
      eq(platform_oauth_credentials.platform_integration_id, platform_integrations.id)
    )
    .innerJoin(
      kilocode_users,
      and(eq(kilocode_users.id, owner.userId), availableAccountCondition())
    )
    .where(
      and(
        ownerCondition(owner),
        eq(platform_integrations.platform, BITBUCKET_PLATFORM),
        currentOrganizationMembership
      )
    )
    .limit(1);
}

export type BitbucketAuthorizationRow = {
  credential: unknown;
  integrationId: string;
  integrationStatus: string | null;
  suspendedAt: string | null;
  authInvalidAt: string | null;
  installationId: string | null;
  accountId: string | null;
  accountLogin: string | null;
  scopes: string[] | null;
  metadata: unknown;
};

export function parseBitbucketAuthorizationRow(
  row: BitbucketAuthorizationRow | undefined,
  owner: BitbucketAuthorizationOwner
):
  | { status: 'available'; authorization: ActiveAuthorization }
  | Exclude<BitbucketAuthorizationResult, { status: 'available' }> {
  if (!row) return { status: 'not_connected' };
  const credential = BitbucketOAuthCredentialRowSchema.safeParse(row.credential);
  if (!credential.success || credential.data.revoked_at) {
    return { status: 'reconnect_required' };
  }

  const metadata = BitbucketIntegrationMetadataSchema.safeParse(row.metadata);
  if (!metadata.success) return { status: 'reconnect_required' };
  if (
    row.integrationStatus === 'pending' &&
    metadata.data.state === 'workspace_selection_required'
  ) {
    return { status: 'workspace_selection_required' };
  }
  if (
    row.integrationStatus !== 'active' ||
    row.suspendedAt != null ||
    row.authInvalidAt != null ||
    metadata.data.state !== 'active' ||
    row.installationId !== metadata.data.workspace.uuid ||
    row.accountId !== metadata.data.workspace.uuid ||
    row.accountLogin !== metadata.data.workspace.slug ||
    !hasRequiredStoredScopes(row.scopes)
  ) {
    return { status: 'reconnect_required' };
  }
  return {
    status: 'available',
    authorization: {
      credential: credential.data,
      integrationId: row.integrationId,
      owner,
      scopes: row.scopes,
      workspace: metadata.data.workspace,
    },
  };
}

function credentialAad(
  credential: BitbucketOAuthCredentialRow,
  owner: BitbucketAuthorizationOwner,
  kind: CredentialKind
): string {
  return buildBitbucketOAuthCredentialAad({
    credentialId: credential.id,
    integrationId: credential.platform_integration_id,
    owner: owner.orgId ? { type: 'org', id: owner.orgId } : { type: 'user', id: owner.userId },
    authorizedByUserId: credential.authorized_by_user_id,
    kind,
  });
}

class BitbucketRefreshParentInvalidatedError extends Error {}

export class BitbucketAuthorizationService {
  constructor(
    private env: BitbucketAuthorizationEnv,
    private readonly ctx?: SecretsExecutionContext
  ) {}

  async getAuthorization(
    owner: BitbucketAuthorizationOwner,
    minimumValidityMs = BITBUCKET_API_MINIMUM_VALIDITY_MS
  ): Promise<BitbucketAuthorizationResult> {
    if (!this.env.HYPERDRIVE) return { status: 'temporarily_unavailable' };
    const db = getWorkerDb(this.env.HYPERDRIVE.connectionString, { statement_timeout: 10_000 });
    const loaded = await this.loadAuthorization(db, owner);
    if (loaded.status !== 'available') return loaded;
    return this.authorizeLoaded(db, owner, loaded.authorization, minimumValidityMs);
  }

  async authorizePreloadedRow(
    db: WorkerDb,
    owner: BitbucketAuthorizationOwner,
    row: BitbucketAuthorizationRow,
    minimumValidityMs = BITBUCKET_API_MINIMUM_VALIDITY_MS
  ): Promise<BitbucketAuthorizationResult> {
    if (!this.env.HYPERDRIVE) return { status: 'temporarily_unavailable' };
    const loaded = parseBitbucketAuthorizationRow(row, owner);
    if (loaded.status !== 'available') return loaded;
    return this.authorizeLoaded(db, owner, loaded.authorization, minimumValidityMs);
  }

  private async authorizeLoaded(
    db: WorkerDb,
    owner: BitbucketAuthorizationOwner,
    loadedAuthorization: ActiveAuthorization,
    minimumValidityMs: number
  ): Promise<BitbucketAuthorizationResult> {
    let authorization = loadedAuthorization;
    const accessTokenExpiresAt = authorization.credential.access_token_expires_at;
    if (!accessTokenExpiresAt) return { status: 'reconnect_required' };
    if (new Date(accessTokenExpiresAt).getTime() - Date.now() < minimumValidityMs) {
      const refreshed = await this.refreshWithLock(db, authorization, minimumValidityMs);
      if (refreshed.status !== 'available') return refreshed;
      authorization = refreshed.authorization;
      if (refreshed.accessToken !== undefined) {
        return {
          status: 'available',
          token: refreshed.accessToken,
          integrationId: authorization.integrationId,
          credentialId: authorization.credential.id,
          workspace: authorization.workspace,
        };
      }
    }

    const decrypted = await this.decryptCredential(authorization, 'access');
    if (decrypted.status === 'temporarily_unavailable') return decrypted;
    if (decrypted.status === 'unreadable' || !decrypted.token) {
      return { status: 'reconnect_required' };
    }
    const token = decrypted.token;
    const release = (): BitbucketAuthorizationResult => ({
      status: 'available',
      token,
      integrationId: authorization.integrationId,
      credentialId: authorization.credential.id,
      workspace: authorization.workspace,
    });
    const now = Date.now();
    if (isLastUsedAtFresh(authorization.credential.last_used_at, now)) {
      const [live] = await db
        .select({ id: platform_oauth_credentials.id })
        .from(platform_oauth_credentials)
        .where(
          liveCredentialFence(
            db,
            owner,
            authorization.integrationId,
            authorization.credential.id,
            authorization.credential.credential_version
          )
        )
        .limit(1);
      if (!live) {
        const reloaded = await this.loadAuthorization(db, owner);
        return reloaded.status === 'available' ? { status: 'temporarily_unavailable' } : reloaded;
      }
      return release();
    }
    const [marked] = await db
      .update(platform_oauth_credentials)
      .set({ last_used_at: new Date(now).toISOString() })
      .where(
        buildBitbucketOAuthCredentialUpdateCondition(
          db,
          owner,
          authorization.integrationId,
          authorization.credential.id,
          authorization.credential.credential_version,
          lastUsedAtStaleBefore(now)
        )
      )
      .returning({ id: platform_oauth_credentials.id });
    if (!marked) {
      const reloaded = await this.loadAuthorization(db, owner);
      if (reloaded.status !== 'available') return reloaded;
      const current = reloaded.authorization;
      if (
        current.credential.id === authorization.credential.id &&
        current.integrationId === authorization.integrationId &&
        current.credential.credential_version === authorization.credential.credential_version &&
        isLastUsedAtFresh(current.credential.last_used_at)
      ) {
        return release();
      }
      return { status: 'temporarily_unavailable' };
    }
    return release();
  }

  private async loadAuthorization(
    db: WorkerDb | WorkerTransaction,
    owner: BitbucketAuthorizationOwner
  ): Promise<
    | { status: 'available'; authorization: ActiveAuthorization }
    | Exclude<BitbucketAuthorizationResult, { status: 'available' }>
  > {
    const [row] = await buildBitbucketAuthorizationQuery(db, owner);
    return parseBitbucketAuthorizationRow(row, owner);
  }

  private async refreshWithLock(
    db: WorkerDb,
    candidate: ActiveAuthorization,
    minimumValidityMs: number
  ): Promise<BitbucketRefreshOutcome> {
    // Every Cloud KMS call runs before the exchange lease is claimed: wrapping the new
    // DEKs (a failure after the exchange would discard Bitbucket's rotated refresh token)
    // and unwrapping the stored refresh token. KMS latency inside the lease would eat
    // the window the exchange needs.
    const [writer, refreshToken] = await Promise.all([
      this.prepareCredentialWriter(candidate),
      this.decryptCredential(candidate, 'refresh'),
    ]);
    if (!writer) return { status: 'temporarily_unavailable' };
    try {
      const credentials: ResolvedBitbucketClientCredentials =
        refreshToken.status === 'available' && refreshToken.token
          ? await readGitTokenServiceSecret(this.env, 'BITBUCKET_CLIENT_SECRET', this.ctx).then(
              (clientSecret): ResolvedBitbucketClientCredentials => {
                const clientId = this.env.BITBUCKET_CLIENT_ID;
                return {
                  status: 'resolved',
                  credentials: clientId && clientSecret ? { clientId, clientSecret } : null,
                };
              },
              (error: unknown): ResolvedBitbucketClientCredentials => ({
                status: 'failed',
                error,
              })
            )
          : { status: 'deferred' };
      const attemptId = newRefreshLeaseAttemptId();
      const decision = await db.transaction(tx =>
        this.readRefreshDecision(
          tx,
          candidate,
          attemptId,
          minimumValidityMs,
          refreshToken,
          credentials
        )
      );
      if (decision.status !== 'refresh') return decision;
      const refreshed = await this.requestRefreshToken(decision.inputs);
      try {
        return await db.transaction(tx =>
          this.commitRefresh(tx, candidate, decision.inputs, refreshed, attemptId, writer)
        );
      } catch (error) {
        if (error instanceof BitbucketRefreshParentInvalidatedError) {
          const reloaded = await this.loadAuthorization(db, candidate.owner);
          return reloaded.status === 'available' ? { status: 'temporarily_unavailable' } : reloaded;
        }
        throw error;
      }
    } finally {
      writer.wipe();
    }
  }

  private needsRefresh(
    authorization: ActiveAuthorization,
    candidate: ActiveAuthorization,
    minimumValidityMs: number
  ): boolean {
    const expiresAt = authorization.credential.access_token_expires_at;
    if (!expiresAt) return false;
    return (
      authorization.credential.credential_version === candidate.credential.credential_version &&
      new Date(expiresAt).getTime() - Date.now() < minimumValidityMs
    );
  }

  private async readRefreshDecision(
    tx: WorkerTransaction,
    candidate: ActiveAuthorization,
    attemptId: string,
    minimumValidityMs: number,
    decryptedRefresh: DecryptedCredential,
    resolvedCredentials: ResolvedBitbucketClientCredentials
  ): Promise<{ status: 'refresh'; inputs: BitbucketRefreshInputs } | BitbucketRefreshOutcome> {
    const lease = {
      kind: 'platform-oauth-credential' as const,
      credentialId: candidate.credential.id,
    };
    const loaded = await this.loadAuthorization(tx, candidate.owner);
    if (loaded.status !== 'available') return loaded;
    if (!loaded.authorization.credential.access_token_expires_at) {
      return { status: 'reconnect_required' };
    }
    if (!this.needsRefresh(loaded.authorization, candidate, minimumValidityMs)) return loaded;
    if (resolvedCredentials.status === 'resolved' && !resolvedCredentials.credentials) {
      return { status: 'temporarily_unavailable' };
    }

    // Only the attempt that holds the exchange lease may use the refresh token:
    // a second concurrent exchange would make one of the two attempts look like
    // a rejected credential.
    const claimed = await claimRefreshLease(tx, {
      ...lease,
      attemptId,
      providerRequestBudgetMs: BITBUCKET_OAUTH_TOKEN_TIMEOUT_MS,
    });
    if (!claimed) return { status: 'temporarily_unavailable' };

    // The claim can wait for a holder that then commits, so re-read the row this
    // exchange will use and give the lease back when it is no longer the row to
    // refresh.
    const current = await this.loadAuthorization(tx, candidate.owner);
    if (current.status !== 'available') {
      await releaseRefreshLease(tx, { ...lease, attemptId });
      return current;
    }
    if (!current.authorization.credential.access_token_expires_at) {
      await releaseRefreshLease(tx, { ...lease, attemptId });
      return { status: 'reconnect_required' };
    }
    if (!this.needsRefresh(current.authorization, candidate, minimumValidityMs)) {
      await releaseRefreshLease(tx, { ...lease, attemptId });
      return current;
    }

    // The refresh token was opened before the lease; a row that now stores another one
    // changed concurrently, so give the lease back rather than unwrap inside it.
    if (
      current.authorization.credential.refresh_token_encrypted !==
      candidate.credential.refresh_token_encrypted
    ) {
      await releaseRefreshLease(tx, { ...lease, attemptId });
      return { status: 'temporarily_unavailable' };
    }

    if (decryptedRefresh.status !== 'available' || !decryptedRefresh.token) {
      await releaseRefreshLease(tx, { ...lease, attemptId });
      return decryptedRefresh.status === 'temporarily_unavailable'
        ? decryptedRefresh
        : { status: 'reconnect_required' };
    }
    if (resolvedCredentials.status === 'failed') {
      await releaseRefreshLease(tx, { ...lease, attemptId });
      throw resolvedCredentials.error;
    }
    if (resolvedCredentials.status !== 'resolved' || !resolvedCredentials.credentials) {
      await releaseRefreshLease(tx, { ...lease, attemptId });
      return { status: 'temporarily_unavailable' };
    }
    return {
      status: 'refresh',
      inputs: {
        clientId: resolvedCredentials.credentials.clientId,
        clientSecret: resolvedCredentials.credentials.clientSecret,
        refreshToken: decryptedRefresh.token,
      },
    };
  }

  private async requestRefreshToken(
    inputs: BitbucketRefreshInputs
  ): Promise<BitbucketProviderRefreshResult> {
    let response: Response;
    try {
      response = await fetch('https://bitbucket.org/site/oauth2/access_token', {
        method: 'POST',
        redirect: 'manual',
        headers: {
          Accept: 'application/json',
          Authorization: `Basic ${Buffer.from(`${inputs.clientId}:${inputs.clientSecret}`).toString('base64')}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: inputs.refreshToken,
        }).toString(),
        // Bounded deadline for the provider token request.
        signal: AbortSignal.timeout(BITBUCKET_OAUTH_TOKEN_TIMEOUT_MS),
      });
    } catch {
      return { status: 'temporarily_unavailable' };
    }

    const stream = response.body;
    if (!stream) return { status: 'temporarily_unavailable' };
    let responseBody: unknown;
    try {
      responseBody = await readBoundedJsonBody(stream, 64 * 1024);
    } catch {
      return { status: 'temporarily_unavailable' };
    }
    if (!response.ok) {
      const error = RefreshErrorSchema.safeParse(responseBody);
      return error.success && error.data.error === 'invalid_grant'
        ? { status: 'invalid_grant' }
        : { status: 'temporarily_unavailable' };
    }

    const parsed = RefreshResponseSchema.safeParse(responseBody);
    if (!parsed.success) return { status: 'temporarily_unavailable' };
    const normalizedScopes = normalizeBitbucketOAuthScopes(parsed.data.scope);
    if (normalizedScopes.status !== 'valid') return { status: 'temporarily_unavailable' };
    return {
      status: 'available',
      accessToken: parsed.data.access_token,
      refreshToken: parsed.data.refresh_token,
      expiresIn: parsed.data.expires_in,
      scopes: normalizedScopes.scopes,
    };
  }

  private async commitRefresh(
    tx: WorkerTransaction,
    candidate: ActiveAuthorization,
    inputs: BitbucketRefreshInputs,
    refreshed: BitbucketProviderRefreshResult,
    attemptId: string,
    writer: BitbucketCredentialWriter
  ): Promise<BitbucketRefreshOutcome> {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${`bitbucket-oauth-credential:${candidate.credential.id}`}, 0))`
    );
    // Losing the lease means it expired mid-exchange and another attempt owns
    // the provider exchange, so this answer describes a generation that may no
    // longer be current: neither persist it nor revoke on it.
    const holdsLease = await releaseRefreshLease(tx, {
      kind: 'platform-oauth-credential',
      credentialId: candidate.credential.id,
      attemptId,
    });
    if (!holdsLease) {
      // The credential row may have been deleted while this exchange ran, which
      // also removed its lease: report that rather than a retry loop.
      const reloaded = await this.loadAuthorization(tx, candidate.owner);
      return reloaded.status === 'available' ? { status: 'temporarily_unavailable' } : reloaded;
    }
    const current = await this.loadAuthorization(tx, candidate.owner);
    if (current.status !== 'available') return current;
    const authorization = current.authorization;
    if (authorization.credential.credential_version !== candidate.credential.credential_version) {
      // A concurrent refresh committed new secrets while this request waited on
      // the token endpoint. Its credential is current and healthy, so return it.
      return current;
    }

    const liveParent = buildLiveBitbucketOAuthParentCondition(
      tx,
      authorization.owner,
      authorization.integrationId
    );

    if (refreshed.status === 'invalid_grant') {
      await tx
        .update(platform_oauth_credentials)
        .set({
          revoked_at: new Date().toISOString(),
          revocation_reason: 'refresh_token_rejected',
        })
        .where(
          and(
            eq(platform_oauth_credentials.id, authorization.credential.id),
            eq(platform_oauth_credentials.platform_integration_id, authorization.integrationId),
            eq(
              platform_oauth_credentials.credential_version,
              authorization.credential.credential_version
            ),
            isNull(platform_oauth_credentials.revoked_at),
            liveParent
          )
        )
        .returning({ id: platform_oauth_credentials.id });
      invalidateGitTokenKmsDekCacheScope(
        gitTokenKmsDekCacheScope('bitbucket-oauth', authorization.credential.id)
      );
      return { status: 'reconnect_required' };
    }
    if (refreshed.status !== 'available') return { status: 'temporarily_unavailable' };

    const boundTo = (kind: CredentialKind) =>
      credentialAad(authorization.credential, authorization.owner, kind);
    if (writer.aads.access !== boundTo('access') || writer.aads.refresh !== boundTo('refresh')) {
      return { status: 'temporarily_unavailable' };
    }
    let accessTokenEncrypted: string;
    let refreshTokenEncrypted: string;
    try {
      // Local AES-GCM only: no Cloud KMS call runs under the credential lock.
      [accessTokenEncrypted, refreshTokenEncrypted] = await Promise.all([
        writer.seal('access', refreshed.accessToken),
        writer.seal('refresh', refreshed.refreshToken),
      ]);
    } catch {
      // The lease release above commits; the stored generation stays untouched.
      return { status: 'temporarily_unavailable' };
    }

    const [updated] = await tx
      .update(platform_oauth_credentials)
      .set({
        access_token_encrypted: accessTokenEncrypted,
        access_token_expires_at: new Date(Date.now() + refreshed.expiresIn * 1000).toISOString(),
        refresh_token_encrypted: refreshTokenEncrypted,
        credential_version: sql`${platform_oauth_credentials.credential_version} + 1`,
        last_used_at: new Date().toISOString(),
      })
      .where(
        and(
          eq(platform_oauth_credentials.id, authorization.credential.id),
          eq(platform_oauth_credentials.platform_integration_id, authorization.integrationId),
          eq(
            platform_oauth_credentials.credential_version,
            authorization.credential.credential_version
          ),
          isNull(platform_oauth_credentials.revoked_at),
          liveParent
        )
      )
      .returning();
    if (!updated) return this.loadAuthorization(tx, authorization.owner);
    const credential = BitbucketOAuthCredentialRowSchema.safeParse(updated);
    if (!credential.success) return { status: 'reconnect_required' };

    const [updatedIntegration] = await tx
      .update(platform_integrations)
      .set({ scopes: refreshed.scopes, updated_at: new Date().toISOString() })
      .where(and(eq(platform_integrations.id, authorization.integrationId), liveParent))
      .returning({ id: platform_integrations.id });
    if (!updatedIntegration) {
      throw new BitbucketRefreshParentInvalidatedError();
    }
    invalidateGitTokenKmsDekCacheScope(
      gitTokenKmsDekCacheScope('bitbucket-oauth', authorization.credential.id)
    );
    return {
      status: 'available',
      authorization: { ...authorization, credential: credential.data, scopes: refreshed.scopes },
      accessToken: refreshed.accessToken,
    };
  }

  /**
   * `unreadable` asks for a reconnect. A KMS row never loads the RSA key, and a
   * Cloud KMS outage or refused identity is `temporarily_unavailable`, never a
   * reconnect verdict.
   */
  private async decryptCredential(
    authorization: ActiveAuthorization,
    kind: 'access' | 'refresh'
  ): Promise<DecryptedCredential> {
    const encrypted =
      kind === 'access'
        ? authorization.credential.access_token_encrypted
        : authorization.credential.refresh_token_encrypted;
    const aad = credentialAad(authorization.credential, authorization.owner, kind);
    if (classifyEnvelope(encrypted) === 'gcp-kms') {
      const result = await decryptGitTokenKmsEnvelope(this.env, encrypted, aad, {
        dekCacheStore: gitTokenKmsDekCacheStoreFor(
          gitTokenKmsDekCacheScope('bitbucket-oauth', authorization.credential.id)
        ),
      });
      if (result.status === 'available') return { status: 'available', token: result.plaintext };
      if (result.status === 'unreadable') return { status: 'unreadable' };
      return { status: 'temporarily_unavailable' };
    }

    if (this.env.KMS_GCP) return { status: 'unreadable' };

    try {
      const keyId = this.env.BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_KEY_ID;
      const encodedPrivateKey = await readDevRsaPrivateKey(
        this.env,
        'BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_PRIVATE_KEY'
      );
      if (!keyId || !encodedPrivateKey) return { status: 'unreadable' };
      const privateKeyPem = Buffer.from(encodedPrivateKey, 'base64').toString('utf8');
      const privateKey = createPrivateKey(privateKeyPem);
      if (privateKey.asymmetricKeyType !== 'rsa') return { status: 'unreadable' };
      return {
        status: 'available',
        token: decryptKeyedEnvelope(
          encrypted,
          BITBUCKET_OAUTH_CREDENTIAL_ENVELOPE_SCHEME,
          { active: { keyId, privateKeyPem } },
          aad
        ),
      };
    } catch {
      return { status: 'unreadable' };
    }
  }

  /**
   * Null means a refresh cannot be sealed now, so the caller must not exchange. With
   * the production `KMS_GCP` binding both DEKs are wrapped under `scm-oauth` without
   * loading an RSA key, and a KMS failure is null, never an RSA fallback. Without the
   * binding the RSA writer runs.
   */
  private async prepareCredentialWriter(
    authorization: ActiveAuthorization
  ): Promise<BitbucketCredentialWriter | null> {
    const aads = {
      access: credentialAad(authorization.credential, authorization.owner, 'access'),
      refresh: credentialAad(authorization.credential, authorization.owner, 'refresh'),
    };
    if (this.env.KMS_GCP) {
      const prepared = await prepareGitTokenKmsSeals(this.env, aads);
      if (prepared.status !== 'prepared') return null;
      return { aads, seal: prepared.seals.seal, wipe: prepared.seals.wipe };
    }
    let key: { keyId: string; publicKeyPem: string };
    try {
      const keyId = this.env.BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_KEY_ID;
      const encodedPublicKey = this.env.BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_PUBLIC_KEY;
      if (!keyId || !encodedPublicKey) return null;
      const publicKeyPem = Buffer.from(encodedPublicKey, 'base64').toString('utf8');
      const publicKey = createPublicKey(publicKeyPem);
      if (publicKey.asymmetricKeyType !== 'rsa') return null;
      key = { keyId, publicKeyPem };
    } catch {
      return null;
    }
    return {
      aads,
      seal: async (kind, value) =>
        encryptKeyedEnvelope(value, BITBUCKET_OAUTH_CREDENTIAL_ENVELOPE_SCHEME, key, aads[kind]),
      wipe() {},
    };
  }
}
