import { getWorkerDb } from '@kilocode/db/client';
import {
  kilocode_users,
  organization_memberships,
  organizations,
  platform_integrations,
  platform_oauth_credentials,
} from '@kilocode/db/schema';
import {
  GITLAB_OAUTH_CREDENTIAL_ENVELOPE_SCHEME,
  GitLabOAuthCredentialRowSchema,
  buildGitLabOAuthCredentialAad,
} from '@kilocode/worker-utils/gitlab-credential';
import { normalizeGitLabInstanceUrl } from '@kilocode/worker-utils/gitlab-url';
import { and, eq, exists, isNotNull, isNull, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { availableAccountCondition } from './account-availability.js';
import {
  GitLabCredentialCrypto,
  type GitLabCredentialCryptoEnv,
  type GitLabCredentialDecryptionResult,
  type GitLabCredentialSeals,
} from './gitlab-credential-crypto.js';
import type { GitLabOAuthCredentialRefresher as GitLabOAuthCredentialRefresherContract } from './gitlab-credential-service.js';
import { gitTokenKmsDekCacheScope, invalidateGitTokenKmsDekCacheScope } from './kms-envelope.js';
import { readBoundedJsonBody } from './lib/bounded-read.js';
import { fetchGitLabInstance } from './lib/gitlab-instance-fetch.js';
import { readGitTokenServiceSecret, type GitTokenServiceSecretsEnv } from './secrets';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  claimRefreshLease,
  liveRefreshLeaseExists,
  newRefreshLeaseAttemptId,
  releaseRefreshLease,
} from './lib/oauth-refresh-lease.js';

type GitLabOAuthCredentialRefresherEnv = GitLabCredentialCryptoEnv &
  GitTokenServiceSecretsEnv & {
    HYPERDRIVE?: Hyperdrive;
    GITLAB_CLIENT_ID?: string;
  };

type RefreshInput = Parameters<GitLabOAuthCredentialRefresherContract['refresh']>[0];
type RefreshResult = Awaited<ReturnType<GitLabOAuthCredentialRefresherContract['refresh']>>;

const OAuthRefreshResponseSchema = z
  .object({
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
    created_at: z.number().int().positive(),
    scope: z.string(),
  })
  .strict();

const OAuthRefreshErrorSchema = z.object({ error: z.string() });
const GitLabRefreshMetadataSchema = z
  .object({
    gitlab_instance_url: z.string().optional(),
    client_id: z.string().min(1).optional(),
  })
  .passthrough();

const REFRESH_BUFFER_MS = 5 * 60 * 1000;
const MAX_REFRESH_RESPONSE_BYTES = 64_000;
const GITLAB_OAUTH_REFRESH_TIMEOUT_MS = 10_000;

type WorkerDb = ReturnType<typeof getWorkerDb>;
type WorkerTransaction = Parameters<Parameters<WorkerDb['transaction']>[0]>[0];

type OAuthProviderRefreshResult =
  | { status: 'available'; data: z.infer<typeof OAuthRefreshResponseSchema> }
  | { status: 'invalid_grant' }
  | { status: 'temporarily_unavailable' };

type LoadedRefreshRow = {
  credential: z.infer<typeof GitLabOAuthCredentialRowSchema>;
  metadata: z.infer<typeof GitLabRefreshMetadataSchema>;
  instanceUrl: string;
  integrationId: string;
};

type RefreshInputs = {
  credential: LoadedRefreshRow['credential'];
  metadata: LoadedRefreshRow['metadata'];
  instanceUrl: string;
  clientId: string;
  clientSecret: string;
  refreshToken: string;
};

/**
 * The stored credential is current (fresh, or another attempt already refreshed it).
 * Its access token is unwrapped after the transaction, so no Cloud KMS call runs in it.
 */
type CurrentCredential = { status: 'current'; credential: LoadedRefreshRow['credential'] };
type RefreshPhase =
  | { status: 'refresh'; inputs: RefreshInputs }
  | CurrentCredential
  | RefreshResult;
type RefreshPrecheck =
  | { status: 'proceed' }
  | CurrentCredential
  | Exclude<RefreshResult, { status: 'available' }>;
/** Secrets of the candidate row, unwrapped before the exchange lease is claimed. */
type PreopenedSecrets = {
  refresh: GitLabCredentialDecryptionResult;
  clientSecret: GitLabCredentialDecryptionResult | null;
};
type OAuthSecretKind = 'access' | 'refresh' | 'oauth-client-secret';
const TOKEN_SECRET_KINDS: readonly OAuthSecretKind[] = ['access', 'refresh'];
const OAUTH_SECRET_KINDS: readonly OAuthSecretKind[] = [
  ...TOKEN_SECRET_KINDS,
  'oauth-client-secret',
];

async function readBoundedJson(response: Response): Promise<unknown> {
  const stream = response.body;
  if (!stream) throw new Error('invalid_response');
  const contentLength = response.headers.get('Content-Length');
  if (
    contentLength &&
    (!/^[0-9]+$/.test(contentLength) || Number(contentLength) > MAX_REFRESH_RESPONSE_BYTES)
  ) {
    throw new Error('invalid_response');
  }
  return readBoundedJsonBody(stream, MAX_REFRESH_RESPONSE_BYTES);
}

function ownsParent(
  row: {
    ownedByUserId: string | null;
    ownedByOrganizationId: string | null;
  },
  input: RefreshInput
): boolean {
  return input.owner.type === 'org'
    ? row.ownedByOrganizationId === input.owner.id && row.ownedByUserId === null
    : row.ownedByUserId === input.owner.id && row.ownedByOrganizationId === null;
}

type RefreshRowShape = {
  credential: unknown;
  integrationId: string;
  platform: string | null;
  integrationType: string | null;
  integrationStatus: string | null;
  suspendedAt: string | Date | null;
  authInvalidAt: string | Date | null;
  ownedByUserId: string | null;
  ownedByOrganizationId: string | null;
  organizationId: string | null;
  organizationDeletedAt: string | Date | null;
  membershipId: string | null;
  userBlockedAt: string | Date | null;
  userBlockedReason: string | null;
  accountId: string | null;
  accountLogin: string | null;
  metadata: unknown;
};

function parseRefreshRow(loaded: RefreshRowShape, input: RefreshInput): LoadedRefreshRow | null {
  const parsedCredential = GitLabOAuthCredentialRowSchema.safeParse(loaded.credential);
  const parsedMetadata = GitLabRefreshMetadataSchema.safeParse(loaded.metadata ?? {});
  if (!parsedCredential.success || !parsedMetadata.success) return null;
  const credential = parsedCredential.data;
  const metadata = parsedMetadata.data;
  const instanceUrl = normalizeGitLabInstanceUrl(
    metadata.gitlab_instance_url ?? 'https://gitlab.com'
  );
  if (
    !instanceUrl ||
    instanceUrl !== credential.provider_base_url ||
    loaded.platform !== 'gitlab' ||
    loaded.integrationType !== 'oauth' ||
    loaded.integrationStatus !== 'active' ||
    loaded.suspendedAt !== null ||
    loaded.authInvalidAt !== null ||
    loaded.userBlockedAt !== null ||
    loaded.userBlockedReason !== null ||
    credential.id !== input.credential.id ||
    loaded.integrationId !== credential.platform_integration_id ||
    loaded.accountId !== credential.provider_subject_id ||
    loaded.accountLogin !== credential.provider_subject_login ||
    credential.revoked_at !== null ||
    !ownsParent(loaded, input) ||
    (input.owner.type === 'org' &&
      (loaded.organizationId !== input.owner.id ||
        loaded.organizationDeletedAt !== null ||
        loaded.membershipId === null))
  ) {
    return null;
  }
  return { credential, metadata, instanceUrl, integrationId: loaded.integrationId };
}

function shouldRefreshCredential(
  credential: LoadedRefreshRow['credential'],
  input: RefreshInput,
  now: Date
): boolean {
  if (credential.credential_version !== input.credential.credential_version) return false;
  const expiresAt = credential.access_token_expires_at;
  return !expiresAt || new Date(expiresAt).getTime() - now.getTime() <= REFRESH_BUFFER_MS;
}

const refreshRowColumns = {
  credential: platform_oauth_credentials,
  integrationId: platform_integrations.id,
  platform: platform_integrations.platform,
  integrationType: platform_integrations.integration_type,
  integrationStatus: platform_integrations.integration_status,
  suspendedAt: platform_integrations.suspended_at,
  authInvalidAt: platform_integrations.auth_invalid_at,
  ownedByUserId: platform_integrations.owned_by_user_id,
  ownedByOrganizationId: platform_integrations.owned_by_organization_id,
  organizationId: organizations.id,
  organizationDeletedAt: organizations.deleted_at,
  membershipId: organization_memberships.id,
  userBlockedAt: kilocode_users.blocked_at,
  userBlockedReason: kilocode_users.blocked_reason,
  accountId: platform_integrations.platform_account_id,
  accountLogin: platform_integrations.platform_account_login,
  metadata: platform_integrations.metadata,
};

function buildRefreshRowQuery(
  db: WorkerDb | WorkerTransaction,
  input: Pick<RefreshInput, 'actor' | 'owner' | 'parent'>,
  selection: typeof refreshRowColumns | (typeof refreshRowColumns & { hasLiveLease: SQL<boolean> })
) {
  return db
    .select(selection)
    .from(platform_integrations)
    .innerJoin(
      platform_oauth_credentials,
      eq(platform_oauth_credentials.platform_integration_id, platform_integrations.id)
    )
    .innerJoin(
      kilocode_users,
      and(eq(kilocode_users.id, input.actor.userId), availableAccountCondition())
    )
    .leftJoin(organizations, eq(organizations.id, platform_integrations.owned_by_organization_id))
    .leftJoin(
      organization_memberships,
      and(
        eq(
          organization_memberships.organization_id,
          platform_integrations.owned_by_organization_id
        ),
        eq(organization_memberships.kilo_user_id, input.actor.userId)
      )
    )
    .where(
      and(
        eq(platform_integrations.id, input.parent.integrationId),
        eq(platform_integrations.platform, 'gitlab'),
        eq(platform_integrations.integration_type, 'oauth'),
        eq(platform_integrations.integration_status, 'active'),
        isNull(platform_integrations.suspended_at),
        isNull(platform_integrations.auth_invalid_at),
        input.owner.type === 'org'
          ? and(
              eq(platform_integrations.owned_by_organization_id, input.owner.id),
              isNull(platform_integrations.owned_by_user_id),
              isNotNull(organizations.id),
              isNull(organizations.deleted_at),
              isNotNull(organization_memberships.id)
            )
          : and(
              eq(platform_integrations.owned_by_user_id, input.owner.id),
              isNull(platform_integrations.owned_by_organization_id)
            )
      )
    )
    .limit(1);
}

export function buildGitLabOAuthRefreshRowQuery(
  db: WorkerDb | WorkerTransaction,
  input: Pick<RefreshInput, 'actor' | 'owner' | 'parent'>
) {
  return buildRefreshRowQuery(db, input, refreshRowColumns);
}

/**
 * Single autocommit read used to skip Cloud KMS work when the stored credential
 * is already current, invalidated, leased by another attempt, or changed
 * concurrently. Keeps the transactional reload query free of lease probes.
 */
export function buildGitLabOAuthRefreshPrecheckQuery(
  db: WorkerDb | WorkerTransaction,
  input: Pick<RefreshInput, 'actor' | 'owner' | 'parent' | 'credential'>
) {
  return buildRefreshRowQuery(db, input, {
    ...refreshRowColumns,
    hasLiveLease: liveRefreshLeaseExists({
      kind: 'platform-oauth-credential',
      credentialId: input.credential.id,
    }),
  });
}

export function buildLiveGitLabOAuthParentCondition(
  db: WorkerDb | WorkerTransaction,
  input: Pick<RefreshInput, 'actor' | 'owner' | 'parent'>
) {
  const baseConditions = [
    eq(platform_integrations.id, input.parent.integrationId),
    eq(platform_integrations.platform, 'gitlab'),
    eq(platform_integrations.integration_type, 'oauth'),
    eq(platform_integrations.integration_status, 'active'),
    isNull(platform_integrations.suspended_at),
    isNull(platform_integrations.auth_invalid_at),
  ];

  if (input.owner.type === 'org') {
    return exists(
      db
        .select({ id: platform_integrations.id })
        .from(platform_integrations)
        .innerJoin(
          kilocode_users,
          and(eq(kilocode_users.id, input.actor.userId), availableAccountCondition())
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
            eq(organization_memberships.kilo_user_id, input.actor.userId)
          )
        )
        .where(
          and(
            ...baseConditions,
            eq(platform_integrations.owned_by_organization_id, input.owner.id),
            isNull(platform_integrations.owned_by_user_id),
            isNull(organizations.deleted_at)
          )
        )
    );
  }

  return exists(
    db
      .select({ id: platform_integrations.id })
      .from(platform_integrations)
      .innerJoin(
        kilocode_users,
        and(eq(kilocode_users.id, input.actor.userId), availableAccountCondition())
      )
      .where(
        and(
          ...baseConditions,
          eq(platform_integrations.owned_by_user_id, input.owner.id),
          isNull(platform_integrations.owned_by_organization_id)
        )
      )
  );
}

class GitLabRefreshParentInvalidatedError extends Error {}

export class GitLabOAuthCredentialRefresher implements GitLabOAuthCredentialRefresherContract {
  private crypto: GitLabCredentialCrypto;

  constructor(
    private env: GitLabOAuthCredentialRefresherEnv,
    private dependencies: {
      crypto?: GitLabCredentialCrypto;
      fetch?: typeof fetch;
      now?: () => Date;
    } = {},
    private readonly ctx?: SecretsExecutionContext
  ) {
    this.crypto = dependencies.crypto ?? new GitLabCredentialCrypto(env);
  }

  /**
   * Reads and validates the stored credential, calls the provider token
   * endpoint with a bounded deadline, then persists the refreshed secrets in a
   * short transaction guarded by the per-integration lock and the credential
   * version fence.
   */
  async refresh(input: RefreshInput): Promise<RefreshResult> {
    if (!this.env.HYPERDRIVE) return { status: 'temporarily_unavailable' };
    const db = getWorkerDb(this.env.HYPERDRIVE.connectionString, { statement_timeout: 10_000 });
    const now = (this.dependencies.now ?? (() => new Date()))();
    const attemptId = newRefreshLeaseAttemptId();
    try {
      // A single autocommit read skips every Cloud KMS call when the stored
      // credential is already current, invalidated, leased by another attempt,
      // or changed concurrently.
      const precheck = await this.precheckRefresh(db, input, now);
      if (precheck.status === 'current') {
        return await this.readCurrentCredential(precheck.credential, input);
      }
      if (precheck.status !== 'proceed') return precheck;
      // Every Cloud KMS call runs before the exchange lease is claimed and outside any
      // transaction: wrapping the next generation's DEKs (GitLab rotates the refresh
      // token on use, so a failure after the exchange would discard the new grant) and
      // unwrapping the candidate's refresh token and custom client secret. KMS latency
      // inside the lease would eat the window the exchange needs.
      const candidate = input.credential;
      const [prepared, refresh, clientSecret] = await Promise.all([
        this.crypto.prepareSeals({
          scheme: GITLAB_OAUTH_CREDENTIAL_ENVELOPE_SCHEME,
          aads: this.nextVersionAads(
            candidate,
            input,
            candidate.oauth_client_secret_encrypted ? OAUTH_SECRET_KINDS : TOKEN_SECRET_KINDS
          ),
        }),
        this.decryptOAuthSecret(candidate, input, 'refresh'),
        candidate.oauth_client_secret_encrypted
          ? this.decryptOAuthSecret(candidate, input, 'oauth-client-secret')
          : null,
      ]);
      if (prepared.status !== 'available') return { status: 'temporarily_unavailable' };
      try {
        const phase = await db.transaction(tx =>
          this.readRefreshPhase(tx, input, now, attemptId, { refresh, clientSecret })
        );
        if (phase.status === 'current') {
          return await this.readCurrentCredential(phase.credential, input);
        }
        if (phase.status !== 'refresh') return phase;
        const refreshed = await this.requestOAuthRefresh({
          instanceUrl: phase.inputs.instanceUrl,
          clientId: phase.inputs.clientId,
          clientSecret: phase.inputs.clientSecret,
          refreshToken: phase.inputs.refreshToken,
        });
        const committed = await db.transaction(tx =>
          this.commitRefresh(tx, input, phase.inputs, refreshed, now, attemptId, prepared.seals)
        );
        return committed.status === 'current'
          ? await this.readCurrentCredential(committed.credential, input)
          : committed;
      } finally {
        prepared.seals.wipe();
      }
    } catch (error) {
      if (error instanceof GitLabRefreshParentInvalidatedError) {
        return { status: 'reconnect_required' };
      }
      return { status: 'temporarily_unavailable' };
    }
  }

  private async loadRefreshRow(
    db: WorkerDb | WorkerTransaction,
    input: RefreshInput
  ): Promise<LoadedRefreshRow | null> {
    const [loaded] = await buildGitLabOAuthRefreshRowQuery(db, input);
    return loaded ? parseRefreshRow(loaded, input) : null;
  }

  private async precheckRefresh(
    db: WorkerDb,
    input: RefreshInput,
    now: Date
  ): Promise<RefreshPrecheck> {
    const [loaded] = await buildGitLabOAuthRefreshPrecheckQuery(db, input);
    if (!loaded) return { status: 'reconnect_required' };
    const parsed = parseRefreshRow(loaded, input);
    if (!parsed) return { status: 'reconnect_required' };
    const { credential } = parsed;
    if (!shouldRefreshCredential(credential, input, now)) {
      return { status: 'current', credential };
    }
    const candidate = input.credential;
    if (
      credential.id !== candidate.id ||
      credential.credential_version !== candidate.credential_version ||
      credential.refresh_token_encrypted !== candidate.refresh_token_encrypted ||
      credential.oauth_client_secret_encrypted !== candidate.oauth_client_secret_encrypted
    ) {
      return { status: 'temporarily_unavailable' };
    }
    if ((loaded as { hasLiveLease?: boolean }).hasLiveLease) {
      return { status: 'temporarily_unavailable' };
    }
    if (parsed.metadata.client_id && !credential.oauth_client_secret_encrypted) {
      return { status: 'reconnect_required' };
    }
    return { status: 'proceed' };
  }

  private async readRefreshPhase(
    tx: WorkerTransaction,
    input: RefreshInput,
    now: Date,
    attemptId: string,
    preopened: PreopenedSecrets
  ): Promise<RefreshPhase> {
    const lease = {
      kind: 'platform-oauth-credential' as const,
      credentialId: input.credential.id,
    };
    const loaded = await this.loadRefreshRow(tx, input);
    if (!loaded) return { status: 'reconnect_required' };
    if (!shouldRefreshCredential(loaded.credential, input, now)) {
      return { status: 'current', credential: loaded.credential };
    }

    // Only the attempt that holds the exchange lease may use the refresh token:
    // a second concurrent exchange would make one of the two attempts look like
    // a rejected credential.
    const claimed = await claimRefreshLease(tx, {
      ...lease,
      attemptId,
      providerRequestBudgetMs: GITLAB_OAUTH_REFRESH_TIMEOUT_MS,
    });
    if (!claimed) return { status: 'temporarily_unavailable' };

    // The claim can wait for a holder that then commits, so re-read the row this
    // exchange will use and give the lease back when it is no longer the row to
    // refresh.
    const current = await this.loadRefreshRow(tx, input);
    if (!current || !shouldRefreshCredential(current.credential, input, now)) {
      await releaseRefreshLease(tx, { ...lease, attemptId });
      return current
        ? { status: 'current', credential: current.credential }
        : { status: 'reconnect_required' };
    }

    const { credential, metadata, instanceUrl } = current;
    // The secrets were unwrapped before the lease from the candidate row; a row that no
    // longer stores exactly those ciphertexts changed concurrently, so give the lease
    // back rather than unwrap inside it.
    const candidate = input.credential;
    if (
      credential.id !== candidate.id ||
      credential.credential_version !== candidate.credential_version ||
      credential.refresh_token_encrypted !== candidate.refresh_token_encrypted ||
      credential.oauth_client_secret_encrypted !== candidate.oauth_client_secret_encrypted
    ) {
      await releaseRefreshLease(tx, { ...lease, attemptId });
      return { status: 'temporarily_unavailable' };
    }
    const refreshToken = preopened.refresh;
    if (refreshToken.status !== 'available') {
      await releaseRefreshLease(tx, { ...lease, attemptId });
      return refreshToken.status === 'temporarily_unavailable'
        ? { status: 'temporarily_unavailable' }
        : { status: 'reconnect_required' };
    }

    const clientId = metadata.client_id ?? this.env.GITLAB_CLIENT_ID;
    let clientSecret: string | null;
    if (metadata.client_id) {
      if (!credential.oauth_client_secret_encrypted) {
        await releaseRefreshLease(tx, { ...lease, attemptId });
        return { status: 'reconnect_required' };
      }
      const customSecret = preopened.clientSecret;
      if (customSecret?.status !== 'available') {
        await releaseRefreshLease(tx, { ...lease, attemptId });
        return customSecret?.status === 'temporarily_unavailable'
          ? { status: 'temporarily_unavailable' }
          : { status: 'reconnect_required' };
      }
      clientSecret = customSecret.token;
    } else {
      clientSecret = await readGitTokenServiceSecret(this.env, 'GITLAB_CLIENT_SECRET', this.ctx);
    }
    if (!clientId || !clientSecret) {
      await releaseRefreshLease(tx, { ...lease, attemptId });
      return { status: 'temporarily_unavailable' };
    }

    return {
      status: 'refresh',
      inputs: {
        credential,
        metadata,
        instanceUrl,
        clientId,
        clientSecret,
        refreshToken: refreshToken.token,
      },
    };
  }

  private async commitRefresh(
    tx: WorkerTransaction,
    input: RefreshInput,
    inputs: RefreshInputs,
    refreshed: OAuthProviderRefreshResult,
    now: Date,
    attemptId: string,
    seals: GitLabCredentialSeals
  ): Promise<RefreshResult | CurrentCredential> {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${`gitlab-integration:${input.parent.integrationId}`}, 0))`
    );
    // Losing the lease means it expired mid-exchange and another attempt owns
    // the provider exchange, so this answer describes a generation that may no
    // longer be current: neither persist it nor revoke on it.
    const holdsLease = await releaseRefreshLease(tx, {
      kind: 'platform-oauth-credential',
      credentialId: inputs.credential.id,
      attemptId,
    });
    if (!holdsLease) {
      // The credential row may have been deleted while this exchange ran, which
      // also removed its lease: report reconnecting instead of a retry loop.
      const current = await this.loadRefreshRow(tx, input);
      return current ? { status: 'temporarily_unavailable' } : { status: 'reconnect_required' };
    }
    const loaded = await this.loadRefreshRow(tx, input);
    if (!loaded) return { status: 'reconnect_required' };
    const credential = loaded.credential;
    if (credential.credential_version !== inputs.credential.credential_version) {
      // A concurrent refresh committed new secrets while this request waited on
      // the token endpoint. Its credential is current and healthy, so return it
      // instead of racing the version fence below (its access token is unwrapped after
      // this transaction).
      return { status: 'current', credential };
    }

    const liveParent = buildLiveGitLabOAuthParentCondition(tx, input);

    if (refreshed.status === 'invalid_grant') {
      await tx
        .update(platform_oauth_credentials)
        .set({
          revoked_at: now.toISOString(),
          revocation_reason: 'refresh_token_rejected',
        })
        .where(
          and(
            eq(platform_oauth_credentials.id, credential.id),
            eq(platform_oauth_credentials.credential_version, credential.credential_version),
            isNull(platform_oauth_credentials.revoked_at),
            liveParent
          )
        );
      invalidateGitTokenKmsDekCacheScope(gitTokenKmsDekCacheScope('gitlab', credential.id));
      return { status: 'reconnect_required' };
    }
    if (refreshed.status !== 'available') return { status: 'temporarily_unavailable' };

    const nextVersion = credential.credential_version + 1;
    // Every secret this generation stores must have been prepared under the locked
    // row's identity; a seal prepared for a kind this write does not store goes unused.
    const expectedAads = this.nextVersionAads(
      credential,
      input,
      inputs.metadata.client_id ? OAUTH_SECRET_KINDS : TOKEN_SECRET_KINDS
    );
    if (Object.entries(expectedAads).some(([kind, aad]) => seals.aads[kind] !== aad)) {
      return { status: 'temporarily_unavailable' };
    }
    let accessTokenEncrypted: string;
    let refreshTokenEncrypted: string;
    let clientSecretEncrypted: string | null;
    try {
      // Local AES-GCM only: no Cloud KMS call runs under the integration lock.
      [accessTokenEncrypted, refreshTokenEncrypted, clientSecretEncrypted] = await Promise.all([
        seals.seal('access', refreshed.data.access_token),
        seals.seal('refresh', refreshed.data.refresh_token),
        inputs.metadata.client_id
          ? seals.seal('oauth-client-secret', inputs.clientSecret)
          : Promise.resolve(null),
      ]);
    } catch {
      // The lease release above commits; the stored generation stays untouched.
      return { status: 'temporarily_unavailable' };
    }
    const expiresAt = new Date(
      (refreshed.data.created_at + refreshed.data.expires_in) * 1000
    ).toISOString();
    const [updated] = await tx
      .update(platform_oauth_credentials)
      .set({
        access_token_encrypted: accessTokenEncrypted,
        access_token_expires_at: expiresAt,
        refresh_token_encrypted: refreshTokenEncrypted,
        ...(clientSecretEncrypted ? { oauth_client_secret_encrypted: clientSecretEncrypted } : {}),
        credential_version: nextVersion,
        last_used_at: now.toISOString(),
      })
      .where(
        and(
          eq(platform_oauth_credentials.id, credential.id),
          eq(platform_oauth_credentials.credential_version, credential.credential_version),
          isNull(platform_oauth_credentials.revoked_at),
          liveParent
        )
      )
      .returning({ id: platform_oauth_credentials.id });
    if (!updated) {
      const current = await this.loadRefreshRow(tx, input);
      return current ? { status: 'temporarily_unavailable' } : { status: 'reconnect_required' };
    }

    const [updatedIntegration] = await tx
      .update(platform_integrations)
      .set({
        integration_type: 'oauth',
        scopes: refreshed.data.scope.split(/\s+/).filter(Boolean),
        updated_at: now.toISOString(),
      })
      .where(and(eq(platform_integrations.id, loaded.integrationId), liveParent))
      .returning({ id: platform_integrations.id });
    if (!updatedIntegration) {
      throw new GitLabRefreshParentInvalidatedError();
    }
    invalidateGitTokenKmsDekCacheScope(gitTokenKmsDekCacheScope('gitlab', credential.id));
    return {
      status: 'available',
      token: refreshed.data.access_token,
      credentialVersion: nextVersion,
    };
  }

  private async readCurrentCredential(
    credential: LoadedRefreshRow['credential'],
    input: RefreshInput
  ): Promise<RefreshResult> {
    const decrypted = await this.decryptOAuthSecret(credential, input, 'access');
    if (decrypted.status === 'available') {
      return {
        status: 'available',
        token: decrypted.token,
        credentialVersion: credential.credential_version,
      };
    }
    return decrypted.status === 'temporarily_unavailable'
      ? { status: 'temporarily_unavailable' }
      : { status: 'reconnect_required' };
  }

  private async requestOAuthRefresh(input: {
    instanceUrl: string;
    clientId: string;
    clientSecret: string;
    refreshToken: string;
  }): Promise<OAuthProviderRefreshResult> {
    let response: Response;
    try {
      response = await fetchGitLabInstance(
        `${input.instanceUrl}/oauth/token`,
        {
          method: 'POST',
          headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
          body: JSON.stringify({
            client_id: input.clientId,
            client_secret: input.clientSecret,
            refresh_token: input.refreshToken,
            grant_type: 'refresh_token',
          }),
          // Bounded deadline for the token request; it covers the body read below,
          // which shares this signal.
          signal: AbortSignal.timeout(GITLAB_OAUTH_REFRESH_TIMEOUT_MS),
        },
        this.dependencies.fetch
      );
    } catch {
      return { status: 'temporarily_unavailable' };
    }

    let responseBody: unknown;
    try {
      responseBody = await readBoundedJson(response);
    } catch {
      return { status: 'temporarily_unavailable' };
    }
    if (!response.ok) {
      const refreshError = OAuthRefreshErrorSchema.safeParse(responseBody);
      return refreshError.success && refreshError.data.error === 'invalid_grant'
        ? { status: 'invalid_grant' }
        : { status: 'temporarily_unavailable' };
    }
    const refreshed = OAuthRefreshResponseSchema.safeParse(responseBody);
    return refreshed.success
      ? { status: 'available', data: refreshed.data }
      : { status: 'temporarily_unavailable' };
  }

  private decryptOAuthSecret(
    credential: z.infer<typeof GitLabOAuthCredentialRowSchema>,
    input: RefreshInput,
    kind: 'access' | 'refresh' | 'oauth-client-secret'
  ) {
    const ciphertext =
      kind === 'access'
        ? credential.access_token_encrypted
        : kind === 'refresh'
          ? credential.refresh_token_encrypted
          : credential.oauth_client_secret_encrypted;
    if (!ciphertext) return Promise.resolve({ status: 'unreadable' } as const);
    return this.crypto.decrypt({
      ciphertext,
      credentialId: credential.id,
      scheme: GITLAB_OAUTH_CREDENTIAL_ENVELOPE_SCHEME,
      aad: buildGitLabOAuthCredentialAad({
        credentialId: credential.id,
        integrationId: credential.platform_integration_id,
        providerBaseUrl: credential.provider_base_url,
        owner: input.owner,
        authorizedByUserId: credential.authorized_by_user_id,
        credentialVersion: credential.credential_version,
        kind,
      }),
    });
  }

  /** The AAD of each secret the refreshed generation (`credential_version + 1`) stores. */
  private nextVersionAads(
    credential: z.infer<typeof GitLabOAuthCredentialRowSchema>,
    input: RefreshInput,
    kinds: readonly OAuthSecretKind[]
  ): Record<string, string> {
    return Object.fromEntries(
      kinds.map(kind => [
        kind,
        buildGitLabOAuthCredentialAad({
          credentialId: credential.id,
          integrationId: credential.platform_integration_id,
          providerBaseUrl: credential.provider_base_url,
          owner: input.owner,
          authorizedByUserId: credential.authorized_by_user_id,
          credentialVersion: credential.credential_version + 1,
          kind,
        }),
      ])
    );
  }
}
