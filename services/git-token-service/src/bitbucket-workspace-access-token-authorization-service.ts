import { createPrivateKey, createPublicKey } from 'node:crypto';
import { getWorkerDb, type WorkerDb } from '@kilocode/db/client';
import {
  kilocode_users,
  organization_memberships,
  organizations,
  platform_access_token_credentials,
  platform_integrations,
} from '@kilocode/db/schema';
import { fenceInstallationWorkGrants } from '@kilocode/db/unattended-work-grants';
import { classifyEnvelope, decryptKeyedEnvelope, parseKeyedEnvelope } from '@kilocode/encryption';
import {
  BITBUCKET_WORKSPACE_ACCESS_TOKEN_ENVELOPE_SCHEME,
  BITBUCKET_WORKSPACE_ACCESS_TOKEN_INTEGRATION_TYPE,
  BITBUCKET_WORKSPACE_ACCESS_TOKEN_PLATFORM,
  BITBUCKET_WORKSPACE_ACCESS_TOKEN_PROVIDER_CREDENTIAL_TYPE,
  buildBitbucketOrganizationCredentialLockKey,
  buildBitbucketWorkspaceAccessTokenAad,
  BitbucketWorkspaceAccessTokenCredentialRowSchema,
  BitbucketWorkspaceSlugSchema,
  hasBitbucketAccessTokenFamilyPrefix,
  hasRequiredBitbucketWorkspaceAccessTokenScopes,
  normalizeBitbucketWorkspaceAccessTokenScopes,
  parseBitbucketWorkspaceWorkflowGrantMetadata,
  type BitbucketWorkspaceAccessTokenInvalidationReason,
} from '@kilocode/worker-utils/bitbucket-workspace-access-token';
import { and, eq, exists, isNull, lte, lt, or, sql } from 'drizzle-orm';
import { availableAccountCondition } from './account-availability.js';
import { normalizeBitbucketUuid } from './bitbucket-url.js';
import {
  decryptGitTokenKmsEnvelope,
  gitTokenKmsDekCacheScope,
  gitTokenKmsDekCacheStoreFor,
  invalidateGitTokenKmsDekCacheScope,
} from './kms-envelope.js';
import { isLastUsedAtFresh, lastUsedAtStaleBefore } from './lib/last-used-at.js';
import { readDevRsaPrivateKey, type DevRsaPrivateKeyEnv } from './secrets';

export type BitbucketWorkspaceAccessTokenAuthorizationCandidate = {
  integrationId: string;
  credentialId: string;
  organizationId: string;
  ownedByUserId: string | null;
  platform: string;
  integrationType: string;
  integrationStatus: string | null;
  installationId: string | null;
  accountId: string | null;
  accountLogin: string | null;
  authInvalidAt: string | null;
  suspendedAt: string | null;
  /** The member who connected the integration; the subject of its `git-forge` grant. */
  createdByUserId: string | null;
  /** The `git-forge` workflow grant stored on the row at connect, when there is one. */
  workflowGrantId: string | null;
  workflowGrantSubjectId: string | null;
  /** Whether the metadata carries any grant field, including a null tombstone or partial one. */
  hasWorkflowGrantMetadata: boolean;
  /** Whether the metadata is the exact disconnect fence written before webhook cleanup. */
  isDisconnectFenced: boolean;
  tokenEncrypted: string;
  providerCredentialType: string;
  providerScopes: string[];
  providerVerifiedAt: string;
  credentialVersion: number;
  lastValidatedAt: string;
  lastUsedAt?: string | null;
};

export type BitbucketWorkspaceAccessTokenAuthorizationFence = {
  userId: string;
  organizationId: string;
  integrationId: string;
  credentialId: string;
  credentialVersion: number;
};

export type BitbucketWorkspaceAccessTokenAuthorizationStore = {
  findAuthorization(input: {
    userId: string;
    organizationId: string;
  }): Promise<BitbucketWorkspaceAccessTokenAuthorizationCandidate | null>;
  verifyFence(fence: BitbucketWorkspaceAccessTokenAuthorizationFence): Promise<boolean>;
  markUsed(
    fence: BitbucketWorkspaceAccessTokenAuthorizationFence,
    at: string,
    requireCurrent?: boolean,
    staleBefore?: string
  ): Promise<boolean>;
  invalidate(
    fence: BitbucketWorkspaceAccessTokenAuthorizationFence,
    reason: BitbucketWorkspaceAccessTokenInvalidationReason,
    at: string
  ): Promise<boolean>;
};

export type BitbucketWorkspaceAccessTokenAuthorization = {
  status: 'available';
  token: string;
  userId: string;
  organizationId: string;
  integrationId: string;
  credentialId: string;
  credentialVersion: number;
  providerScopes: string[];
  workspace: { uuid: string; slug: string };
};

export type BitbucketWorkspaceAccessTokenAuthorizationResult =
  | BitbucketWorkspaceAccessTokenAuthorization
  | { status: 'invalid_request' }
  | { status: 'not_connected' }
  | { status: 'reconnect_required' }
  | { status: 'temporarily_unavailable' };

type AuthorizationEnv = Pick<CloudflareEnv, 'HYPERDRIVE'> &
  DevRsaPrivateKeyEnv & {
    BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_KEY_ID?: string;
    BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_PUBLIC_KEY?: string;
  };
type AuthorizationDependencies = {
  store?: BitbucketWorkspaceAccessTokenAuthorizationStore;
  now?: () => Date;
  db?: WorkerDb;
};
type WorkerTransaction = Parameters<Parameters<WorkerDb['transaction']>[0]>[0];
type AuthorizationDb = WorkerDb | WorkerTransaction;

export function normalizeBitbucketOrganizationId(value: string): string | null {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) {
    return null;
  }
  return value.toLowerCase();
}

function isCanonicalWorkspaceSlug(value: string): boolean {
  return BitbucketWorkspaceSlugSchema.safeParse(value).success;
}

function isValidTimestamp(value: string): boolean {
  return Number.isFinite(new Date(value).getTime());
}

function isExactBitbucketWorkspaceDisconnectFence(metadata: unknown): boolean {
  if (typeof metadata !== 'object' || metadata === null || Array.isArray(metadata)) {
    return false;
  }
  return (
    Object.hasOwn(metadata, 'disconnecting') &&
    (metadata as Record<string, unknown>).disconnecting === true &&
    Object.hasOwn(metadata, 'workflowGrantSubjectId') &&
    (metadata as Record<string, unknown>).workflowGrantSubjectId === null &&
    !Object.hasOwn(metadata, 'workflowGrantId')
  );
}

function hasVisibleAsciiOnly(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x21 || code > 0x7e) return false;
  }
  return true;
}

function authorizationFence(
  candidate: BitbucketWorkspaceAccessTokenAuthorizationCandidate,
  userId: string
): BitbucketWorkspaceAccessTokenAuthorizationFence {
  return {
    userId,
    organizationId: candidate.organizationId,
    integrationId: candidate.integrationId,
    credentialId: candidate.credentialId,
    credentialVersion: candidate.credentialVersion,
  };
}

function getVerifiedCredentialScopes(
  candidate: BitbucketWorkspaceAccessTokenAuthorizationCandidate
): string[] | null {
  const normalizedScopes = normalizeBitbucketWorkspaceAccessTokenScopes(
    candidate.providerScopes.join(' ')
  );
  const hasVerifiedProfile =
    candidate.providerCredentialType ===
      BITBUCKET_WORKSPACE_ACCESS_TOKEN_PROVIDER_CREDENTIAL_TYPE &&
    isValidTimestamp(candidate.providerVerifiedAt) &&
    isValidTimestamp(candidate.lastValidatedAt) &&
    normalizedScopes.length === candidate.providerScopes.length &&
    normalizedScopes.every((scope, index) => scope === candidate.providerScopes[index]) &&
    hasRequiredBitbucketWorkspaceAccessTokenScopes(normalizedScopes);

  return hasVerifiedProfile ? normalizedScopes : null;
}

function hasActiveParent(
  candidate: BitbucketWorkspaceAccessTokenAuthorizationCandidate,
  organizationId: string
): boolean {
  return (
    candidate.organizationId === organizationId &&
    candidate.ownedByUserId === null &&
    candidate.platform === BITBUCKET_WORKSPACE_ACCESS_TOKEN_PLATFORM &&
    candidate.integrationType === BITBUCKET_WORKSPACE_ACCESS_TOKEN_INTEGRATION_TYPE &&
    candidate.integrationStatus === 'active' &&
    candidate.installationId === null &&
    candidate.authInvalidAt === null &&
    candidate.suspendedAt === null
  );
}

export function buildBitbucketWorkspaceAccessTokenAuthorizationQuery(
  db: WorkerDb,
  input: { userId: string; organizationId: string }
) {
  const currentOrganizationMembership = exists(
    db
      .select({ id: organization_memberships.id })
      .from(organization_memberships)
      .where(
        and(
          eq(organization_memberships.organization_id, input.organizationId),
          eq(organization_memberships.kilo_user_id, input.userId)
        )
      )
  );

  return db
    .select({
      integrationId: platform_integrations.id,
      organizationId: platform_integrations.owned_by_organization_id,
      ownedByUserId: platform_integrations.owned_by_user_id,
      platform: platform_integrations.platform,
      integrationType: platform_integrations.integration_type,
      integrationStatus: platform_integrations.integration_status,
      installationId: platform_integrations.platform_installation_id,
      accountId: platform_integrations.platform_account_id,
      accountLogin: platform_integrations.platform_account_login,
      authInvalidAt: platform_integrations.auth_invalid_at,
      suspendedAt: platform_integrations.suspended_at,
      createdByUserId: platform_integrations.created_by_user_id,
      metadata: platform_integrations.metadata,
      credential: platform_access_token_credentials,
    })
    .from(platform_integrations)
    .innerJoin(organizations, eq(organizations.id, platform_integrations.owned_by_organization_id))
    .innerJoin(
      platform_access_token_credentials,
      eq(platform_access_token_credentials.platform_integration_id, platform_integrations.id)
    )
    .innerJoin(
      kilocode_users,
      and(eq(kilocode_users.id, input.userId), availableAccountCondition())
    )
    .where(
      and(
        eq(platform_integrations.owned_by_organization_id, input.organizationId),
        isNull(platform_integrations.owned_by_user_id),
        eq(platform_integrations.platform, BITBUCKET_WORKSPACE_ACCESS_TOKEN_PLATFORM),
        eq(
          platform_integrations.integration_type,
          BITBUCKET_WORKSPACE_ACCESS_TOKEN_INTEGRATION_TYPE
        ),
        isNull(organizations.deleted_at),
        currentOrganizationMembership
      )
    )
    .limit(1);
}

export function withBitbucketWorkspaceAccessTokenOrganizationLock<T>(
  db: Pick<WorkerDb, 'transaction'>,
  organizationId: string,
  operation: (tx: WorkerTransaction) => Promise<T>
): Promise<T> {
  return db.transaction(async tx => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${buildBitbucketOrganizationCredentialLockKey(organizationId)}, 0))`
    );
    return operation(tx);
  });
}

export function buildBitbucketWorkspaceAccessTokenCredentialGenerationQuery(
  db: AuthorizationDb,
  fence: BitbucketWorkspaceAccessTokenAuthorizationFence
) {
  return db
    .select({ id: platform_access_token_credentials.id })
    .from(platform_access_token_credentials)
    .innerJoin(
      platform_integrations,
      eq(platform_access_token_credentials.platform_integration_id, platform_integrations.id)
    )
    .innerJoin(organizations, eq(organizations.id, platform_integrations.owned_by_organization_id))
    .innerJoin(
      organization_memberships,
      and(
        eq(
          organization_memberships.organization_id,
          platform_integrations.owned_by_organization_id
        ),
        eq(organization_memberships.kilo_user_id, fence.userId)
      )
    )
    .innerJoin(
      kilocode_users,
      and(eq(kilocode_users.id, fence.userId), availableAccountCondition())
    )
    .where(
      and(
        eq(platform_access_token_credentials.id, fence.credentialId),
        eq(platform_access_token_credentials.platform_integration_id, fence.integrationId),
        eq(platform_integrations.id, fence.integrationId),
        eq(platform_integrations.owned_by_organization_id, fence.organizationId),
        isNull(platform_integrations.owned_by_user_id),
        eq(platform_integrations.platform, BITBUCKET_WORKSPACE_ACCESS_TOKEN_PLATFORM),
        eq(
          platform_integrations.integration_type,
          BITBUCKET_WORKSPACE_ACCESS_TOKEN_INTEGRATION_TYPE
        ),
        eq(platform_integrations.integration_status, 'active'),
        isNull(platform_integrations.suspended_at),
        isNull(platform_integrations.auth_invalid_at),
        isNull(organizations.deleted_at),
        eq(platform_access_token_credentials.credential_version, fence.credentialVersion)
      )
    )
    .limit(1);
}

export function buildBitbucketWorkspaceAccessTokenMarkUsedQuery(
  db: AuthorizationDb,
  fence: BitbucketWorkspaceAccessTokenAuthorizationFence,
  at: string,
  staleBefore?: string
) {
  const liveIntegration = exists(
    db
      .select({ id: platform_integrations.id })
      .from(platform_integrations)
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
          eq(organization_memberships.kilo_user_id, fence.userId)
        )
      )
      .innerJoin(
        kilocode_users,
        and(eq(kilocode_users.id, fence.userId), availableAccountCondition())
      )
      .where(
        and(
          eq(platform_integrations.id, platform_access_token_credentials.platform_integration_id),
          eq(platform_integrations.id, fence.integrationId),
          eq(platform_integrations.owned_by_organization_id, fence.organizationId),
          isNull(platform_integrations.owned_by_user_id),
          eq(platform_integrations.platform, BITBUCKET_WORKSPACE_ACCESS_TOKEN_PLATFORM),
          eq(
            platform_integrations.integration_type,
            BITBUCKET_WORKSPACE_ACCESS_TOKEN_INTEGRATION_TYPE
          ),
          eq(platform_integrations.integration_status, 'active'),
          isNull(platform_integrations.suspended_at),
          isNull(platform_integrations.auth_invalid_at),
          isNull(organizations.deleted_at)
        )
      )
  );

  return db
    .update(platform_access_token_credentials)
    .set({ last_used_at: at })
    .where(
      and(
        eq(platform_access_token_credentials.id, fence.credentialId),
        eq(platform_access_token_credentials.platform_integration_id, fence.integrationId),
        eq(platform_access_token_credentials.credential_version, fence.credentialVersion),
        liveIntegration,
        or(
          isNull(platform_access_token_credentials.last_used_at),
          staleBefore === undefined
            ? lt(platform_access_token_credentials.last_used_at, at)
            : lte(platform_access_token_credentials.last_used_at, staleBefore)
        )
      )
    )
    .returning({ id: platform_access_token_credentials.id });
}

export function buildBitbucketWorkspaceAccessTokenInvalidationQuery(
  db: AuthorizationDb,
  fence: BitbucketWorkspaceAccessTokenAuthorizationFence,
  reason: BitbucketWorkspaceAccessTokenInvalidationReason,
  at: string
) {
  return db
    .update(platform_integrations)
    .set({ auth_invalid_at: at, auth_invalid_reason: reason })
    .where(
      and(
        eq(platform_integrations.id, fence.integrationId),
        eq(platform_integrations.owned_by_organization_id, fence.organizationId),
        isNull(platform_integrations.owned_by_user_id),
        eq(platform_integrations.platform, BITBUCKET_WORKSPACE_ACCESS_TOKEN_PLATFORM),
        eq(
          platform_integrations.integration_type,
          BITBUCKET_WORKSPACE_ACCESS_TOKEN_INTEGRATION_TYPE
        ),
        isNull(platform_integrations.auth_invalid_at)
      )
    )
    .returning({ id: platform_integrations.id });
}

export type BitbucketWorkspaceAccessTokenAuthorizationRow = {
  integrationId: string;
  organizationId: string | null;
  ownedByUserId: string | null;
  platform: string;
  integrationType: string;
  integrationStatus: string | null;
  installationId: string | null;
  accountId: string | null;
  accountLogin: string | null;
  authInvalidAt: string | null;
  suspendedAt: string | null;
  createdByUserId: string | null;
  metadata: unknown;
  credential: unknown;
};

export function toBitbucketWorkspaceAccessTokenAuthorizationCandidate(
  candidate: BitbucketWorkspaceAccessTokenAuthorizationRow | null | undefined
): BitbucketWorkspaceAccessTokenAuthorizationCandidate | null {
  if (!candidate?.organizationId) return null;
  const credential = BitbucketWorkspaceAccessTokenCredentialRowSchema.safeParse(
    candidate.credential
  );
  if (!credential.success || credential.data.platform_integration_id !== candidate.integrationId) {
    return null;
  }
  const workflowGrant = parseBitbucketWorkspaceWorkflowGrantMetadata(candidate.metadata);
  return {
    integrationId: candidate.integrationId,
    credentialId: credential.data.id,
    organizationId: candidate.organizationId,
    ownedByUserId: candidate.ownedByUserId,
    platform: candidate.platform,
    integrationType: candidate.integrationType,
    integrationStatus: candidate.integrationStatus,
    installationId: candidate.installationId,
    accountId: candidate.accountId,
    accountLogin: candidate.accountLogin,
    authInvalidAt: candidate.authInvalidAt,
    suspendedAt: candidate.suspendedAt,
    createdByUserId: candidate.createdByUserId,
    workflowGrantId: workflowGrant.workflowGrantId,
    workflowGrantSubjectId: workflowGrant.workflowGrantSubjectId,
    hasWorkflowGrantMetadata: workflowGrant.hasWorkflowGrantMetadata,
    isDisconnectFenced: isExactBitbucketWorkspaceDisconnectFence(candidate.metadata),
    tokenEncrypted: credential.data.token_encrypted,
    providerCredentialType: credential.data.provider_credential_type,
    providerScopes: credential.data.provider_scopes,
    providerVerifiedAt: credential.data.provider_verified_at,
    credentialVersion: credential.data.credential_version,
    lastValidatedAt: credential.data.last_validated_at,
    lastUsedAt: credential.data.last_used_at,
  };
}

class DrizzleBitbucketWorkspaceAccessTokenAuthorizationStore implements BitbucketWorkspaceAccessTokenAuthorizationStore {
  constructor(private db: WorkerDb) {}

  async findAuthorization(input: {
    userId: string;
    organizationId: string;
  }): Promise<BitbucketWorkspaceAccessTokenAuthorizationCandidate | null> {
    const [candidate] = await buildBitbucketWorkspaceAccessTokenAuthorizationQuery(this.db, input);
    return toBitbucketWorkspaceAccessTokenAuthorizationCandidate(candidate);
  }

  async verifyFence(fence: BitbucketWorkspaceAccessTokenAuthorizationFence): Promise<boolean> {
    const [current] = await buildBitbucketWorkspaceAccessTokenCredentialGenerationQuery(
      this.db,
      fence
    );
    return current !== undefined;
  }

  async markUsed(
    fence: BitbucketWorkspaceAccessTokenAuthorizationFence,
    at: string,
    requireCurrent = false,
    staleBefore?: string
  ): Promise<boolean> {
    const updated = await buildBitbucketWorkspaceAccessTokenMarkUsedQuery(
      this.db,
      fence,
      at,
      staleBefore
    );
    if (updated.length === 1) return true;
    if (!requireCurrent) return false;
    // A concurrent use can win the timestamp update without replacing the credential.
    return this.verifyFence(fence);
  }

  async invalidate(
    fence: BitbucketWorkspaceAccessTokenAuthorizationFence,
    reason: BitbucketWorkspaceAccessTokenInvalidationReason,
    at: string
  ): Promise<boolean> {
    return withBitbucketWorkspaceAccessTokenOrganizationLock(
      this.db,
      fence.organizationId,
      async tx => {
        const [currentGeneration] =
          await buildBitbucketWorkspaceAccessTokenCredentialGenerationQuery(tx, fence);
        if (!currentGeneration) return false;

        const updated = await buildBitbucketWorkspaceAccessTokenInvalidationQuery(
          tx,
          fence,
          reason,
          at
        );
        await fenceInstallationWorkGrants(
          tx,
          updated.map(row => row.id)
        );
        return updated.length === 1;
      }
    );
  }
}

function acceptedWorkspaceToken(
  token: string
): { status: 'available'; token: string } | { status: 'unreadable' } {
  if (!hasBitbucketAccessTokenFamilyPrefix(token) || !hasVisibleAsciiOnly(token)) {
    return { status: 'unreadable' };
  }
  return { status: 'available', token };
}

function temporarilyUnavailable(reason: string): { status: 'temporarily_unavailable' } {
  console.warn('[bitbucket-workspace-token] Authorization unavailable', { reason });
  return { status: 'temporarily_unavailable' };
}

export class BitbucketWorkspaceAccessTokenAuthorizationService {
  constructor(
    private env: AuthorizationEnv,
    private dependencies: AuthorizationDependencies = {}
  ) {}

  async getAuthorization(input: {
    userId: string;
    orgId?: string;
    /** HTTP token release only: refuse a row that carries any grant metadata (tombstone included). */
    requireUnenrolled?: boolean;
    /**
     * Disconnect cleanup only: allow the exact disconnect fence written before webhook deletion.
     * Never combine with a workflow or the HTTP release fallback.
     */
    allowDisconnectingWebhookCleanup?: boolean;
    workflow?: {
      grantId: string | null;
      integrationId: string;
      workspaceUuid: string;
      workspaceSlug: string;
    };
    preloadedCandidate?: BitbucketWorkspaceAccessTokenAuthorizationCandidate;
  }): Promise<BitbucketWorkspaceAccessTokenAuthorizationResult> {
    const organizationId = input.orgId ? normalizeBitbucketOrganizationId(input.orgId) : null;
    if (!organizationId) return { status: 'invalid_request' };
    const store = this.getStore();
    if (!store) return temporarilyUnavailable('store_missing');

    let candidate: BitbucketWorkspaceAccessTokenAuthorizationCandidate | null;
    if (input.preloadedCandidate !== undefined) {
      candidate = input.preloadedCandidate;
    } else {
      try {
        candidate = await store.findAuthorization({
          userId: input.userId,
          organizationId,
        });
      } catch {
        return temporarilyUnavailable('lookup_failed');
      }
    }
    if (!candidate) return { status: 'not_connected' };
    const workflow = input.workflow;
    const hasInvalidGrantMetadata =
      candidate.workflowGrantId === null &&
      (candidate.hasWorkflowGrantMetadata || candidate.workflowGrantSubjectId !== null);
    const isPermittedDisconnectCleanup =
      input.allowDisconnectingWebhookCleanup === true &&
      workflow === undefined &&
      input.requireUnenrolled !== true &&
      candidate.isDisconnectFenced === true &&
      candidate.workflowGrantId === null &&
      candidate.workflowGrantSubjectId === null;
    if (hasInvalidGrantMetadata && !isPermittedDisconnectCleanup) {
      return { status: 'reconnect_required' };
    }
    if (
      input.requireUnenrolled === true &&
      (candidate.workflowGrantId !== null ||
        candidate.workflowGrantSubjectId !== null ||
        candidate.hasWorkflowGrantMetadata)
    ) {
      // HTTP token release only: a row that carries a grant, a null tombstone or a partial
      // binding was enrolled (or retired) and is never released without its workflow token.
      // Internal service callers omit the option and keep releasing grant-bearing workspaces.
      return { status: 'reconnect_required' };
    }
    if (
      workflow &&
      (workflow.grantId === null ||
        candidate.workflowGrantId !== workflow.grantId ||
        (candidate.workflowGrantSubjectId ?? candidate.createdByUserId) !== input.userId ||
        candidate.integrationId !== workflow.integrationId ||
        candidate.accountId !== workflow.workspaceUuid ||
        candidate.accountLogin !== workflow.workspaceSlug)
    ) {
      return { status: 'reconnect_required' };
    }
    const providerScopes = getVerifiedCredentialScopes(candidate);
    if (!hasActiveParent(candidate, organizationId) || !providerScopes) {
      return { status: 'reconnect_required' };
    }

    const workspaceUuid = candidate.accountId ? normalizeBitbucketUuid(candidate.accountId) : null;
    if (
      !workspaceUuid ||
      workspaceUuid !== candidate.accountId ||
      !candidate.accountLogin ||
      !isCanonicalWorkspaceSlug(candidate.accountLogin) ||
      !Number.isInteger(candidate.credentialVersion) ||
      candidate.credentialVersion <= 0 ||
      candidate.tokenEncrypted === ''
    ) {
      return { status: 'reconnect_required' };
    }

    const currentTime = (this.dependencies.now ?? (() => new Date()))();
    const decrypted = await this.decrypt(candidate);
    if (decrypted.status === 'temporarily_unavailable') return decrypted;
    if (decrypted.status === 'reconnect_required') return decrypted;
    if (decrypted.status === 'unreadable') {
      await this.invalidateWithStore(
        store,
        candidate,
        input.userId,
        'encryption_unreadable',
        currentTime.toISOString()
      );
      return { status: 'reconnect_required' };
    }

    const currentTimeMs = currentTime.getTime();
    const authorization = authorizationFence(candidate, input.userId);
    try {
      if (isLastUsedAtFresh(candidate.lastUsedAt, currentTimeMs)) {
        const current = await store.verifyFence(authorization);
        if (!current) return { status: 'reconnect_required' };
      } else {
        const current = await store.markUsed(
          authorization,
          currentTime.toISOString(),
          true,
          lastUsedAtStaleBefore(currentTimeMs)
        );
        if (!current) return { status: 'reconnect_required' };
      }
    } catch {
      return temporarilyUnavailable('mark_used_failed');
    }
    return {
      status: 'available',
      token: decrypted.token,
      userId: input.userId,
      organizationId: candidate.organizationId,
      integrationId: candidate.integrationId,
      credentialId: candidate.credentialId,
      credentialVersion: candidate.credentialVersion,
      providerScopes,
      workspace: { uuid: workspaceUuid, slug: candidate.accountLogin },
    };
  }

  async invalidateAuthorization(
    authorization: BitbucketWorkspaceAccessTokenAuthorization,
    reason: BitbucketWorkspaceAccessTokenInvalidationReason
  ): Promise<void> {
    const store = this.getStore();
    if (!store) return;
    const at = (this.dependencies.now ?? (() => new Date()))().toISOString();
    try {
      await store.invalidate(
        {
          userId: authorization.userId,
          organizationId: authorization.organizationId,
          integrationId: authorization.integrationId,
          credentialId: authorization.credentialId,
          credentialVersion: authorization.credentialVersion,
        },
        reason,
        at
      );
    } catch {
      return;
    }
    invalidateGitTokenKmsDekCacheScope(
      gitTokenKmsDekCacheScope('bitbucket-workspace', authorization.credentialId)
    );
  }

  private getStore(): BitbucketWorkspaceAccessTokenAuthorizationStore | null {
    if (this.dependencies.store) return this.dependencies.store;
    if (!this.env.HYPERDRIVE) return null;
    const db =
      this.dependencies.db ??
      getWorkerDb(this.env.HYPERDRIVE.connectionString, { statement_timeout: 10_000 });
    return new DrizzleBitbucketWorkspaceAccessTokenAuthorizationStore(db);
  }

  private async decrypt(
    candidate: BitbucketWorkspaceAccessTokenAuthorizationCandidate
  ): Promise<
    | { status: 'available'; token: string }
    | { status: 'temporarily_unavailable' }
    | { status: 'unreadable' }
    | { status: 'reconnect_required' }
  > {
    const aad = buildBitbucketWorkspaceAccessTokenAad({
      organizationId: candidate.organizationId,
      integrationId: candidate.integrationId,
      credentialId: candidate.credentialId,
      credentialVersion: candidate.credentialVersion,
    });
    if (classifyEnvelope(candidate.tokenEncrypted) === 'gcp-kms') {
      // `unreadable` invalidates the row. A KMS row reaches it only when the stored
      // value is not a well-formed envelope, its payload fails local AES-GCM
      // authentication, or the authenticated token is not a Bitbucket access token.
      // A Cloud KMS 400 is either an AAD mismatch or a key-side refusal such as a
      // disabled version; the client cannot tell them apart, so it asks for a
      // reconnect without invalidating. Every outage, identity refusal, wrong
      // CryptoKey, or unusable Cloud KMS answer is temporarily unavailable.
      const result = await decryptGitTokenKmsEnvelope(this.env, candidate.tokenEncrypted, aad, {
        dekCacheStore: gitTokenKmsDekCacheStoreFor(
          gitTokenKmsDekCacheScope('bitbucket-workspace', candidate.credentialId)
        ),
      });
      if (result.status === 'configuration_error' || result.status === 'temporarily_unavailable') {
        return temporarilyUnavailable(`kms_${result.status}`);
      }
      if (result.status === 'unreadable') {
        return result.proof === 'stored_envelope'
          ? { status: 'unreadable' }
          : { status: 'reconnect_required' };
      }
      return acceptedWorkspaceToken(result.plaintext);
    }
    if (this.env.KMS_GCP) return { status: 'reconnect_required' };

    const keyId = this.env.BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_KEY_ID;
    const encodedPublicKey = this.env.BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_PUBLIC_KEY;
    let encodedPrivateKey: string;
    try {
      encodedPrivateKey = await readDevRsaPrivateKey(
        this.env,
        'BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_PRIVATE_KEY'
      );
    } catch {
      return temporarilyUnavailable('secret_resolution_failed');
    }
    if (!keyId || !encodedPublicKey || !encodedPrivateKey) {
      return temporarilyUnavailable('secret_missing');
    }

    let privateKeyPem: string;
    try {
      const publicKeyPem = Buffer.from(encodedPublicKey, 'base64').toString('utf8');
      privateKeyPem = Buffer.from(encodedPrivateKey, 'base64').toString('utf8');
      if (publicKeyPem.includes('PRIVATE KEY')) {
        return temporarilyUnavailable('public_key_contains_private_key');
      }
      const publicKey = createPublicKey(publicKeyPem);
      const privateKey = createPrivateKey(privateKeyPem);
      if (publicKey.asymmetricKeyType !== 'rsa' || privateKey.asymmetricKeyType !== 'rsa') {
        return temporarilyUnavailable('non_rsa_key_material');
      }
      const configuredPublicKey = publicKey.export({ type: 'spki', format: 'der' });
      const derivedPublicKey = createPublicKey(privateKey).export({ type: 'spki', format: 'der' });
      if (!configuredPublicKey.equals(derivedPublicKey)) {
        return temporarilyUnavailable('key_pair_mismatch');
      }
    } catch {
      return temporarilyUnavailable('key_material_invalid');
    }

    let envelope;
    try {
      envelope = parseKeyedEnvelope(
        candidate.tokenEncrypted,
        BITBUCKET_WORKSPACE_ACCESS_TOKEN_ENVELOPE_SCHEME
      );
    } catch {
      return { status: 'unreadable' };
    }
    if (envelope.keyId !== keyId) return temporarilyUnavailable('envelope_key_mismatch');

    let token: string;
    try {
      token = decryptKeyedEnvelope(
        candidate.tokenEncrypted,
        BITBUCKET_WORKSPACE_ACCESS_TOKEN_ENVELOPE_SCHEME,
        { active: { keyId, privateKeyPem } },
        aad
      );
    } catch {
      return { status: 'unreadable' };
    }
    return acceptedWorkspaceToken(token);
  }

  private async invalidateWithStore(
    store: BitbucketWorkspaceAccessTokenAuthorizationStore,
    candidate: BitbucketWorkspaceAccessTokenAuthorizationCandidate,
    userId: string,
    reason: BitbucketWorkspaceAccessTokenInvalidationReason,
    at: string
  ): Promise<void> {
    try {
      await store.invalidate(authorizationFence(candidate, userId), reason, at);
    } catch {
      return;
    }
    invalidateGitTokenKmsDekCacheScope(
      gitTokenKmsDekCacheScope('bitbucket-workspace', candidate.credentialId)
    );
  }
}
