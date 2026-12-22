import 'server-only';

import { createPublicKey, randomUUID } from 'node:crypto';
import { BITBUCKET_INTEGRATION_MANAGEMENT_DENIED_MESSAGE } from '@kilocode/app-shared/integrations-errors';
import {
  BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_KEY_ID,
  BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_PUBLIC_KEY,
} from '@kilocode/web-shared/lib/config.server';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { resolveWebKmsEncrypter, type WebKmsEncrypter } from '@/lib/gcp/kms-envelope';
import { INTEGRATION_STATUS } from '@/lib/integrations/core/constants';
import { createAuditLog } from '@kilocode/web-shared/lib/organizations/organization-audit-logs';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { encryptKeyedEnvelope } from '@kilocode/encryption';
import {
  BITBUCKET_WORKSPACE_ACCESS_TOKEN_ENVELOPE_SCHEME,
  BITBUCKET_WORKSPACE_ACCESS_TOKEN_INTEGRATION_TYPE,
  BITBUCKET_WORKSPACE_ACCESS_TOKEN_PLATFORM,
  buildBitbucketWorkspaceAccessTokenAad,
  getUnexpectedBitbucketWorkspaceAccessTokenScopes,
} from '@kilocode/worker-utils/bitbucket-workspace-access-token';
import { platform_access_token_credentials, platform_integrations } from '@kilocode/db/schema';
import {
  fenceInstallationWorkGrants,
  removedWorkGrantRepositories,
} from '@kilocode/db/unattended-work-grants';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  hasForgeGrantMetadataKey,
  retireBitbucketWorkspaceAccessTokenGrant,
} from '../git-forge-grants';
import {
  validateBitbucketWorkspaceAccessToken,
  type BitbucketWorkspaceAccessTokenRepository,
  type BitbucketWorkspaceAccessTokenValidation,
} from './workspace-access-token-adapter';
import {
  BITBUCKET_WORKSPACE_DISCONNECTING_KEY,
  BITBUCKET_WORKSPACE_GRANT_ID_KEY,
  BITBUCKET_WORKSPACE_GRANT_SUBJECT_KEY,
  BitbucketWorkspaceAccessTokenMetadataSchema,
} from './metadata';
import {
  BitbucketWorkspaceAccessTokenOrganizationAuthorizationError,
  hasDirectOrganizationManagerRole,
  lockBitbucketWorkspaceAccessTokenOrganization as acquireOrganizationCredentialLock,
  requireBitbucketWorkspaceAccessTokenOrganizationManager,
  setBitbucketEnrollmentTimeouts,
  type BitbucketOrganizationManagerAuthority,
  type BitbucketWorkspaceAccessTokenAuthorizedActor as AuthorizedActor,
} from './workspace-access-token-organization-authorization';
import {
  recordBitbucketGrantRetirementIntentsInTx,
  retireRecordedBitbucketAutoEnrollOrphan,
  settleBitbucketAutoEnrollMint,
} from './auto-enroll-orphans';
import { revokeBitbucketCodeReviewGrants } from './code-review-grant';
import { invalidateBitbucketRepositoryCache } from './workspace-access-token-repository-cache-parse';

const INITIAL_CREDENTIAL_VERSION = 1;

export type BitbucketWorkspaceAccessTokenCredentialErrorCode =
  | 'unauthorized'
  | 'invalid_organization_id'
  | 'organization_not_found'
  | 'not_connected'
  | 'credential_conflict'
  | 'encryption_failed';

const ERROR_MESSAGES: Record<BitbucketWorkspaceAccessTokenCredentialErrorCode, string> = {
  unauthorized: BITBUCKET_INTEGRATION_MANAGEMENT_DENIED_MESSAGE,
  invalid_organization_id: 'The organization ID is invalid',
  organization_not_found: 'The organization was not found',
  not_connected: 'The Bitbucket organization integration was not found',
  credential_conflict: 'The Bitbucket credential changed during this operation',
  encryption_failed: 'Bitbucket credential encryption is unavailable',
};

export class BitbucketWorkspaceAccessTokenCredentialError extends Error {
  constructor(readonly code: BitbucketWorkspaceAccessTokenCredentialErrorCode) {
    super(ERROR_MESSAGES[code]);
    this.name = 'BitbucketWorkspaceAccessTokenCredentialError';
  }
}

type CredentialEncryptionKey = {
  keyId: string;
  publicKeyPem: Buffer;
};

export type ConnectBitbucketWorkspaceAccessTokenInput = {
  organizationId: string;
  actorUserId: string;
  accessToken: string;
  createWorkflowGrant?: (organizationId: string) => Promise<string>;
  /** Test seam; production resolves the `scm-oauth` encrypter itself. */
  kmsEncrypter?: WebKmsEncrypter;
};

export type RotateBitbucketWorkspaceAccessTokenInput = {
  organizationId: string;
  actorUserId: string;
  integrationId: string;
  accessToken: string;
  /** Fresh consent for the replacement token; the previous grant is ended after it commits. */
  createWorkflowGrant?: (organizationId: string) => Promise<string>;
  /** Test seam; production resolves the `scm-oauth` encrypter itself. */
  kmsEncrypter?: WebKmsEncrypter;
};

export type DisconnectBitbucketWorkspaceAccessTokenInput = {
  organizationId: string;
  actorUserId: string;
  integrationId: string;
  authority: BitbucketOrganizationManagerAuthority;
  /**
   * Effects that must precede the credential delete, such as disabling Code
   * Reviewer. They run only after the actor's authority is confirmed and
   * outside the credential transaction; the locked recheck still gates the delete.
   */
  beforeDisconnect?: () => Promise<void>;
  /**
   * Ends the `git-forge` grant the integration's metadata names. It runs before the delete, so a
   * failure aborts the disconnect with the integration and its grant id still there to retry.
   */
  retireWorkflowGrant?: (grantId: string) => Promise<void>;
};

export type BitbucketWorkspaceAccessTokenMutationResult = {
  integrationId: string;
  workspace: BitbucketWorkspaceAccessTokenValidation['workspace'];
  credentialVersion: number;
  repositoryCount: number;
  validatedAt: string;
  unexpectedScopes: string[];
};

function canonicalizeOrganizationId(value: string): string {
  const canonical = value.toLowerCase();
  if (value.trim() !== value || !z.uuid().safeParse(canonical).success) {
    throw new BitbucketWorkspaceAccessTokenCredentialError('invalid_organization_id');
  }
  return canonical;
}

function requireCredentialEncryptionKey(): CredentialEncryptionKey {
  const keyId = BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_KEY_ID;
  const encodedPublicKey = BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_PUBLIC_KEY;
  if (!keyId || keyId.trim() !== keyId || !encodedPublicKey) {
    throw new BitbucketWorkspaceAccessTokenCredentialError('encryption_failed');
  }

  const publicKeyPem = Buffer.from(encodedPublicKey, 'base64');
  try {
    if (publicKeyPem.toString('utf8').includes('PRIVATE KEY')) {
      throw new Error('Private key material is not allowed');
    }
    const publicKey = createPublicKey(publicKeyPem);
    if (publicKey.asymmetricKeyType !== 'rsa') {
      throw new Error('RSA public key is required');
    }
  } catch {
    throw new BitbucketWorkspaceAccessTokenCredentialError('encryption_failed');
  }

  return { keyId, publicKeyPem };
}

async function requireOrganizationManager(
  tx: DrizzleTransaction,
  organizationId: string,
  actorUserId: string,
  authority: BitbucketOrganizationManagerAuthority
): Promise<AuthorizedActor> {
  try {
    return await requireBitbucketWorkspaceAccessTokenOrganizationManager(
      tx,
      organizationId,
      actorUserId,
      authority
    );
  } catch (error) {
    if (error instanceof BitbucketWorkspaceAccessTokenOrganizationAuthorizationError) {
      throw new BitbucketWorkspaceAccessTokenCredentialError(error.code);
    }
    throw error;
  }
}

async function preauthorizeOrganizationManager(
  organizationId: string,
  actorUserId: string,
  authority: BitbucketOrganizationManagerAuthority
): Promise<void> {
  await db.transaction(tx =>
    requireOrganizationManager(tx, organizationId, actorUserId, authority)
  );
}

/**
 * Seals under `scm-oauth` in Vercel production (or with an injected encrypter) without
 * reading the RSA key. Any failure, KMS included, is `encryption_failed`; a KMS failure
 * never falls back to RSA.
 */
async function encryptAccessToken(input: {
  accessToken: string;
  credentialId: string;
  integrationId: string;
  organizationId: string;
  credentialVersion: number;
  kmsEncrypter?: WebKmsEncrypter;
}): Promise<string> {
  const aad = buildBitbucketWorkspaceAccessTokenAad({
    credentialId: input.credentialId,
    integrationId: input.integrationId,
    organizationId: input.organizationId,
    credentialVersion: input.credentialVersion,
  });
  const kms = resolveWebKmsEncrypter('scm-oauth', input.kmsEncrypter);
  if (kms) {
    try {
      return await kms.encrypt(input.accessToken, aad);
    } catch {
      // Do not retain provider-controlled KMS details in the cause chain.
      throw new BitbucketWorkspaceAccessTokenCredentialError('encryption_failed');
    }
  }
  const encryptionKey = requireCredentialEncryptionKey();
  try {
    return encryptKeyedEnvelope(
      input.accessToken,
      BITBUCKET_WORKSPACE_ACCESS_TOKEN_ENVELOPE_SCHEME,
      encryptionKey,
      aad
    );
  } catch {
    throw new BitbucketWorkspaceAccessTokenCredentialError('encryption_failed');
  }
}

function cacheRepositories(repositories: BitbucketWorkspaceAccessTokenRepository[]) {
  return repositories.map(repository => ({
    id: repository.id,
    name: repository.name,
    full_name: repository.fullName,
    private: repository.private,
    default_branch: repository.defaultBranch,
  }));
}

function auditMessage(input: {
  action: 'connected' | 'rotated' | 'disconnected';
  integrationId: string;
  workspaceUuid: string;
  workspaceSlug: string;
}): string {
  return `Bitbucket Workspace Access Token ${input.action} (integration ${input.integrationId}, workspace ${input.workspaceUuid}, slug ${input.workspaceSlug})`;
}

async function writeAudit(input: {
  tx: DrizzleTransaction;
  actor: AuthorizedActor;
  organizationId: string;
  action: 'connected' | 'rotated' | 'disconnected';
  integrationId: string;
  workspaceUuid: string;
  workspaceSlug: string;
}): Promise<void> {
  await createAuditLog({
    tx: input.tx,
    action: 'organization.settings.change',
    actor_email: input.actor.email,
    actor_id: input.actor.id,
    actor_name: input.actor.name,
    organization_id: input.organizationId,
    message: auditMessage(input),
  });
}

function bitbucketWorkspaceDisconnectFenceMetadata() {
  // The subject tombstone prevents a legacy HTTP release from treating this as unenrolled.
  return sql`(COALESCE(${platform_integrations.metadata}, '{}'::jsonb) - ${BITBUCKET_WORKSPACE_GRANT_ID_KEY}::text) || jsonb_build_object(${BITBUCKET_WORKSPACE_GRANT_SUBJECT_KEY}::text, NULL::text, ${BITBUCKET_WORKSPACE_DISCONNECTING_KEY}::text, true)`;
}

async function applyBitbucketWorkspaceDisconnectFence(
  tx: DrizzleTransaction,
  integrationId: string,
  organizationId: string
): Promise<void> {
  await tx
    .update(platform_integrations)
    .set({ metadata: bitbucketWorkspaceDisconnectFenceMetadata() })
    .where(
      and(
        eq(platform_integrations.id, integrationId),
        eq(platform_integrations.owned_by_organization_id, organizationId)
      )
    );
}

/**
 * Records that the bound grant is already revoked after a retirement whose re-verification failed.
 * The conditional update never overwrites a newer binding written by a concurrent rotation.
 */
async function fenceRetiredBitbucketWorkspaceGrant(input: {
  integrationId: string;
  organizationId: string;
  grantId: string;
}): Promise<boolean> {
  const fenced = await db
    .update(platform_integrations)
    .set({ metadata: bitbucketWorkspaceDisconnectFenceMetadata() })
    .where(
      and(
        eq(platform_integrations.id, input.integrationId),
        eq(platform_integrations.owned_by_organization_id, input.organizationId),
        eq(platform_integrations.platform, BITBUCKET_WORKSPACE_ACCESS_TOKEN_PLATFORM),
        eq(
          platform_integrations.integration_type,
          BITBUCKET_WORKSPACE_ACCESS_TOKEN_INTEGRATION_TYPE
        ),
        sql`${platform_integrations.metadata}->>${BITBUCKET_WORKSPACE_GRANT_ID_KEY}::text = ${input.grantId}`
      )
    )
    .returning({ id: platform_integrations.id });
  return fenced.length > 0;
}

function logBitbucketDisconnectCompensationFailure(input: {
  event: string;
  integrationId: string;
  error: unknown;
}): void {
  logExceptInTest(
    JSON.stringify({
      event: input.event,
      resourceId: input.integrationId,
      error: input.error instanceof Error ? input.error.message : String(input.error),
    })
  );
}

const MAX_DISCONNECT_GRANT_RETIREMENTS = 5;

export async function disconnectBitbucketWorkspaceAccessToken(
  input: DisconnectBitbucketWorkspaceAccessTokenInput
): Promise<{ integrationId: string }> {
  const organizationId = canonicalizeOrganizationId(input.organizationId);

  // End workspace authority before cleanup can change the connected integration. The
  // retirement call runs outside this transaction, so no credential or membership lock is held
  // across the external UTS request.
  const pendingGrantId = await db.transaction(async tx => {
    await requireOrganizationManager(tx, organizationId, input.actorUserId, input.authority);
    await acquireOrganizationCredentialLock(tx, organizationId);
    const [integration] = await tx
      .select({
        workflowGrantId: sql`${platform_integrations.metadata}->>${BITBUCKET_WORKSPACE_GRANT_ID_KEY}::text`,
      })
      .from(platform_integrations)
      .where(
        and(
          eq(platform_integrations.id, input.integrationId),
          eq(platform_integrations.owned_by_organization_id, organizationId),
          eq(platform_integrations.platform, BITBUCKET_WORKSPACE_ACCESS_TOKEN_PLATFORM),
          eq(
            platform_integrations.integration_type,
            BITBUCKET_WORKSPACE_ACCESS_TOKEN_INTEGRATION_TYPE
          ),
          eq(platform_integrations.integration_status, INTEGRATION_STATUS.ACTIVE)
        )
      )
      .for('update');
    if (!integration) {
      throw new BitbucketWorkspaceAccessTokenCredentialError('not_connected');
    }
    const workflowGrantId = z.uuid().safeParse(integration.workflowGrantId).data;
    if (workflowGrantId === undefined) {
      await applyBitbucketWorkspaceDisconnectFence(tx, input.integrationId, organizationId);
    }
    return workflowGrantId;
  });

  if (pendingGrantId !== undefined) {
    let grantId = pendingGrantId;
    let fenced = false;
    for (let attempt = 0; attempt < MAX_DISCONNECT_GRANT_RETIREMENTS; attempt += 1) {
      if (input.retireWorkflowGrant) await input.retireWorkflowGrant(grantId);
      else await retireBitbucketWorkspaceAccessTokenGrant(grantId, organizationId);

      let nextGrantId: string | undefined;
      try {
        nextGrantId = await db.transaction(async tx => {
          await requireOrganizationManager(tx, organizationId, input.actorUserId, input.authority);
          await acquireOrganizationCredentialLock(tx, organizationId);
          const [integration] = await tx
            .select({ metadata: platform_integrations.metadata })
            .from(platform_integrations)
            .where(
              and(
                eq(platform_integrations.id, input.integrationId),
                eq(platform_integrations.owned_by_organization_id, organizationId),
                eq(platform_integrations.platform, BITBUCKET_WORKSPACE_ACCESS_TOKEN_PLATFORM),
                eq(
                  platform_integrations.integration_type,
                  BITBUCKET_WORKSPACE_ACCESS_TOKEN_INTEGRATION_TYPE
                )
              )
            )
            .for('update');
          if (!integration) {
            throw new BitbucketWorkspaceAccessTokenCredentialError('not_connected');
          }
          const metadata = integration.metadata;
          const boundGrantId = z
            .uuid()
            .safeParse(
              typeof metadata === 'object' &&
                metadata !== null &&
                BITBUCKET_WORKSPACE_GRANT_ID_KEY in metadata
                ? metadata[BITBUCKET_WORKSPACE_GRANT_ID_KEY]
                : undefined
            ).data;
          if (boundGrantId !== undefined && boundGrantId !== grantId) {
            // A concurrent rotation bound a new grant while retirement ran: end that grant too.
            return boundGrantId;
          }
          if (boundGrantId === undefined) {
            const alreadyFenced = z.object({
              disconnecting: z.literal(true),
              workflowGrantId: z.undefined().optional(),
              workflowGrantSubjectId: z.null(),
            });
            if (!alreadyFenced.safeParse(metadata).success) {
              throw new BitbucketWorkspaceAccessTokenCredentialError('credential_conflict');
            }
            return undefined;
          }
          await applyBitbucketWorkspaceDisconnectFence(tx, input.integrationId, organizationId);
          return undefined;
        });
      } catch (error) {
        // Retirement already succeeded, so do not leave the row looking usable with a revoked
        // grant when the re-verification fails (for example on membership lock contention).
        let fenced = false;
        try {
          fenced = await fenceRetiredBitbucketWorkspaceGrant({
            integrationId: input.integrationId,
            organizationId,
            grantId,
          });
        } catch (fenceError) {
          logBitbucketDisconnectCompensationFailure({
            event: 'bitbucket_workspace.disconnect_fence_failed',
            integrationId: input.integrationId,
            error: fenceError,
          });
        }
        if (fenced) {
          // A Code Reviewer enrollment bound while retirement ran keeps minting through its own
          // grant; revoke it now that the integration is fenced, before beforeDisconnect runs.
          try {
            await revokeBitbucketCodeReviewGrants(organizationId, input.integrationId);
          } catch (revokeError) {
            logBitbucketDisconnectCompensationFailure({
              event: 'bitbucket_code_review.disconnect_revoke_failed',
              integrationId: input.integrationId,
              error: revokeError,
            });
          }
        }
        throw error;
      }
      if (nextGrantId === undefined) {
        fenced = true;
        break;
      }
      grantId = nextGrantId;
    }
    if (!fenced) {
      throw new BitbucketWorkspaceAccessTokenCredentialError('credential_conflict');
    }
  }

  // Webhook deletion uses the Code Reviewer grant and needs the parent credential valid.
  await input.beforeDisconnect?.();

  const result = await db.transaction(async tx => {
    const actor = await requireOrganizationManager(
      tx,
      organizationId,
      input.actorUserId,
      input.authority
    );
    await acquireOrganizationCredentialLock(tx, organizationId);
    const [integration] = await tx
      .select({
        id: platform_integrations.id,
        metadata: platform_integrations.metadata,
        workspaceUuid: platform_integrations.platform_account_id,
        workspaceSlug: platform_integrations.platform_account_login,
      })
      .from(platform_integrations)
      .where(
        and(
          eq(platform_integrations.id, input.integrationId),
          eq(platform_integrations.owned_by_organization_id, organizationId),
          eq(platform_integrations.platform, BITBUCKET_WORKSPACE_ACCESS_TOKEN_PLATFORM),
          eq(
            platform_integrations.integration_type,
            BITBUCKET_WORKSPACE_ACCESS_TOKEN_INTEGRATION_TYPE
          )
        )
      )
      .for('update');
    if (!integration || !integration.workspaceUuid || !integration.workspaceSlug) {
      throw new BitbucketWorkspaceAccessTokenCredentialError('not_connected');
    }
    const fenced = z.object({
      disconnecting: z.literal(true),
      workflowGrantId: z.undefined().optional(),
      workflowGrantSubjectId: z.null(),
    });
    if (!fenced.safeParse(integration.metadata).success) {
      throw new BitbucketWorkspaceAccessTokenCredentialError('credential_conflict');
    }

    await writeAudit({
      tx,
      actor,
      organizationId,
      action: 'disconnected',
      integrationId: integration.id,
      workspaceUuid: integration.workspaceUuid,
      workspaceSlug: integration.workspaceSlug,
    });
    await fenceInstallationWorkGrants(tx, [integration.id]);
    const [deleted] = await tx
      .delete(platform_integrations)
      .where(
        and(
          eq(platform_integrations.id, integration.id),
          eq(platform_integrations.owned_by_organization_id, organizationId),
          eq(platform_integrations.platform, BITBUCKET_WORKSPACE_ACCESS_TOKEN_PLATFORM),
          eq(
            platform_integrations.integration_type,
            BITBUCKET_WORKSPACE_ACCESS_TOKEN_INTEGRATION_TYPE
          )
        )
      )
      .returning({ id: platform_integrations.id });
    if (!deleted) {
      throw new BitbucketWorkspaceAccessTokenCredentialError('credential_conflict');
    }

    return { integrationId: integration.id };
  });
  invalidateBitbucketRepositoryCache(result.integrationId);
  return result;
}

export async function rotateBitbucketWorkspaceAccessToken(
  input: RotateBitbucketWorkspaceAccessTokenInput
): Promise<BitbucketWorkspaceAccessTokenMutationResult> {
  const organizationId = canonicalizeOrganizationId(input.organizationId);
  // Issuing a credential is membership-only: no staff grant stands in.
  await preauthorizeOrganizationManager(organizationId, input.actorUserId, 'member');
  const [observed] = await db
    .select({
      integrationId: platform_integrations.id,
      workspaceUuid: platform_integrations.platform_account_id,
      workspaceSlug: platform_integrations.platform_account_login,
      metadata: platform_integrations.metadata,
      credentialId: platform_access_token_credentials.id,
      credentialVersion: platform_access_token_credentials.credential_version,
    })
    .from(platform_integrations)
    .innerJoin(
      platform_access_token_credentials,
      eq(platform_access_token_credentials.platform_integration_id, platform_integrations.id)
    )
    .where(
      and(
        eq(platform_integrations.id, input.integrationId),
        eq(platform_integrations.owned_by_organization_id, organizationId),
        eq(platform_integrations.platform, BITBUCKET_WORKSPACE_ACCESS_TOKEN_PLATFORM),
        eq(
          platform_integrations.integration_type,
          BITBUCKET_WORKSPACE_ACCESS_TOKEN_INTEGRATION_TYPE
        )
      )
    );
  if (!observed || !observed.workspaceUuid || !observed.workspaceSlug) {
    throw new BitbucketWorkspaceAccessTokenCredentialError('not_connected');
  }
  const observedWorkspaceUuid = observed.workspaceUuid;
  const observedWorkspaceSlug = observed.workspaceSlug;
  if (
    hasForgeGrantMetadataKey(observed.metadata, BITBUCKET_WORKSPACE_DISCONNECTING_KEY) ||
    observed.credentialVersion >= 2_147_483_647
  ) {
    throw new BitbucketWorkspaceAccessTokenCredentialError('credential_conflict');
  }

  const validation = await validateBitbucketWorkspaceAccessToken({
    expectedWorkspaceUuid: observedWorkspaceUuid,
    accessToken: input.accessToken,
  });
  const credentialVersion = observed.credentialVersion + 1;
  const validatedAt = new Date().toISOString();
  const tokenEncrypted = await encryptAccessToken({
    accessToken: input.accessToken,
    credentialId: observed.credentialId,
    integrationId: observed.integrationId,
    organizationId,
    credentialVersion,
    kmsEncrypter: input.kmsEncrypter,
  });
  const repositories = cacheRepositories(validation.repositories);

  // A replacement token is a new consent: the old grant is ended only once the replacement
  // commits, and a grant created for a transaction that then fails is ended right away.
  let createdWorkflowGrantId: string | undefined;
  let previousWorkflowGrantId: string | undefined;
  let result: BitbucketWorkspaceAccessTokenMutationResult;
  try {
    const [stillCurrent] = await db
      .select({
        credentialId: platform_access_token_credentials.id,
        credentialVersion: platform_access_token_credentials.credential_version,
        workspaceUuid: platform_integrations.platform_account_id,
        workspaceSlug: platform_integrations.platform_account_login,
        metadata: platform_integrations.metadata,
      })
      .from(platform_integrations)
      .innerJoin(
        platform_access_token_credentials,
        eq(platform_access_token_credentials.platform_integration_id, platform_integrations.id)
      )
      .where(
        and(
          eq(platform_integrations.id, input.integrationId),
          eq(platform_integrations.owned_by_organization_id, organizationId),
          eq(platform_integrations.platform, BITBUCKET_WORKSPACE_ACCESS_TOKEN_PLATFORM),
          eq(
            platform_integrations.integration_type,
            BITBUCKET_WORKSPACE_ACCESS_TOKEN_INTEGRATION_TYPE
          )
        )
      );
    if (!stillCurrent) {
      throw new BitbucketWorkspaceAccessTokenCredentialError('not_connected');
    }
    if (
      !stillCurrent.workspaceUuid ||
      !stillCurrent.workspaceSlug ||
      hasForgeGrantMetadataKey(stillCurrent.metadata, BITBUCKET_WORKSPACE_DISCONNECTING_KEY) ||
      stillCurrent.credentialId !== observed.credentialId ||
      stillCurrent.credentialVersion !== observed.credentialVersion ||
      stillCurrent.workspaceUuid !== observedWorkspaceUuid ||
      stillCurrent.workspaceSlug !== observedWorkspaceSlug
    ) {
      throw new BitbucketWorkspaceAccessTokenCredentialError('credential_conflict');
    }
    // Consent is created only once this replacement is known to be writable, so a refused
    // replace never leaves a grant that no integration row binds. The mint runs outside the
    // transaction so no credential or membership lock is held across the external UTS call.
    createdWorkflowGrantId = await input.createWorkflowGrant?.(organizationId);
    const metadata = BitbucketWorkspaceAccessTokenMetadataSchema.parse({
      displayName: validation.workspace.displayName,
      ...(createdWorkflowGrantId === undefined
        ? {}
        : {
            workflowGrantId: createdWorkflowGrantId,
            workflowGrantSubjectId: input.actorUserId,
          }),
    });
    result = await db.transaction(async tx => {
      const actor = await requireOrganizationManager(
        tx,
        organizationId,
        input.actorUserId,
        'member'
      );
      await acquireOrganizationCredentialLock(tx, organizationId);
      const [current] = await tx
        .select({
          integrationId: platform_integrations.id,
          workspaceUuid: platform_integrations.platform_account_id,
          workspaceSlug: platform_integrations.platform_account_login,
          credentialId: platform_access_token_credentials.id,
          credentialVersion: platform_access_token_credentials.credential_version,
          repositories: platform_integrations.repositories,
          metadata: platform_integrations.metadata,
        })
        .from(platform_integrations)
        .innerJoin(
          platform_access_token_credentials,
          eq(platform_access_token_credentials.platform_integration_id, platform_integrations.id)
        )
        .where(
          and(
            eq(platform_integrations.id, input.integrationId),
            eq(platform_integrations.owned_by_organization_id, organizationId),
            eq(platform_integrations.platform, BITBUCKET_WORKSPACE_ACCESS_TOKEN_PLATFORM),
            eq(
              platform_integrations.integration_type,
              BITBUCKET_WORKSPACE_ACCESS_TOKEN_INTEGRATION_TYPE
            )
          )
        )
        .for('update');
      if (!current) {
        throw new BitbucketWorkspaceAccessTokenCredentialError('not_connected');
      }
      if (
        hasForgeGrantMetadataKey(current.metadata, BITBUCKET_WORKSPACE_DISCONNECTING_KEY) ||
        current.credentialId !== observed.credentialId ||
        current.credentialVersion !== observed.credentialVersion ||
        current.workspaceUuid !== observedWorkspaceUuid ||
        current.workspaceSlug !== observedWorkspaceSlug
      ) {
        throw new BitbucketWorkspaceAccessTokenCredentialError('credential_conflict');
      }

      previousWorkflowGrantId = BitbucketWorkspaceAccessTokenMetadataSchema.safeParse(
        current.metadata
      ).data?.workflowGrantId;

      const [updatedCredential] = await tx
        .update(platform_access_token_credentials)
        .set({
          token_encrypted: tokenEncrypted,
          expires_at: null,
          provider_credential_type: validation.providerCredentialType,
          provider_scopes: validation.providerScopes,
          provider_verified_at: validatedAt,
          credential_version: credentialVersion,
          last_validated_at: validatedAt,
          updated_at: validatedAt,
        })
        .where(
          and(
            eq(platform_access_token_credentials.id, observed.credentialId),
            eq(platform_access_token_credentials.platform_integration_id, observed.integrationId),
            eq(platform_access_token_credentials.credential_version, observed.credentialVersion)
          )
        )
        .returning({ id: platform_access_token_credentials.id });
      if (!updatedCredential) {
        throw new BitbucketWorkspaceAccessTokenCredentialError('credential_conflict');
      }

      const [updatedIntegration] = await tx
        .update(platform_integrations)
        .set({
          platform_account_login: validation.workspace.slug,
          // A replacement token needs new consent; never carry the previous grant forward.
          metadata,
          repositories,
          repositories_synced_at: validatedAt,
          auth_invalid_at: null,
          auth_invalid_reason: null,
          updated_at: validatedAt,
        })
        .where(
          and(
            eq(platform_integrations.id, observed.integrationId),
            eq(platform_integrations.owned_by_organization_id, organizationId),
            eq(platform_integrations.platform, BITBUCKET_WORKSPACE_ACCESS_TOKEN_PLATFORM),
            eq(
              platform_integrations.integration_type,
              BITBUCKET_WORKSPACE_ACCESS_TOKEN_INTEGRATION_TYPE
            ),
            eq(platform_integrations.platform_account_id, observedWorkspaceUuid)
          )
        )
        .returning({ id: platform_integrations.id });
      if (!updatedIntegration) {
        throw new BitbucketWorkspaceAccessTokenCredentialError('credential_conflict');
      }
      await fenceInstallationWorkGrants(
        tx,
        [updatedIntegration.id],
        removedWorkGrantRepositories(current.repositories, repositories)
      );
      if (
        previousWorkflowGrantId !== undefined &&
        previousWorkflowGrantId !== createdWorkflowGrantId
      ) {
        await recordBitbucketGrantRetirementIntentsInTx(tx, [
          {
            platform: 'bitbucketWorkspace',
            organizationId,
            integrationId: observed.integrationId,
            grantId: previousWorkflowGrantId,
          },
        ]);
      }

      await writeAudit({
        tx,
        actor,
        organizationId,
        action: 'rotated',
        integrationId: observed.integrationId,
        workspaceUuid: validation.workspace.uuid,
        workspaceSlug: validation.workspace.slug,
      });

      return {
        integrationId: observed.integrationId,
        workspace: validation.workspace,
        credentialVersion,
        repositoryCount: repositories.length,
        validatedAt,
        unexpectedScopes: getUnexpectedBitbucketWorkspaceAccessTokenScopes(
          validation.providerScopes
        ),
      };
    });
  } catch (error) {
    // A transaction error does not prove rollback: settle checks for a committed binding
    // before retiring, and records a durable intent when it cannot tell.
    if (createdWorkflowGrantId !== undefined) {
      await settleBitbucketAutoEnrollMint({
        platform: 'bitbucketWorkspace',
        organizationId,
        integrationId: observed.integrationId,
        grantId: createdWorkflowGrantId,
      });
    }
    throw error;
  }
  invalidateBitbucketRepositoryCache(observed.integrationId);
  // The replacement committed and its transaction recorded the previous grant's retirement
  // intent: retire it now, leaving the intent queued when UTS does not confirm.
  if (previousWorkflowGrantId !== undefined && previousWorkflowGrantId !== createdWorkflowGrantId) {
    await retireRecordedBitbucketAutoEnrollOrphan({
      platform: 'bitbucketWorkspace',
      organizationId,
      integrationId: observed.integrationId,
      grantId: previousWorkflowGrantId,
    });
  }
  return result;
}

export async function connectBitbucketWorkspaceAccessToken(
  input: ConnectBitbucketWorkspaceAccessTokenInput
): Promise<BitbucketWorkspaceAccessTokenMutationResult> {
  const organizationId = canonicalizeOrganizationId(input.organizationId);
  // Issuing a credential is membership-only: no staff grant stands in.
  await preauthorizeOrganizationManager(organizationId, input.actorUserId, 'member');
  const validation = await validateBitbucketWorkspaceAccessToken({
    accessToken: input.accessToken,
  });

  const integrationId = randomUUID();
  const credentialId = randomUUID();
  const credentialVersion = INITIAL_CREDENTIAL_VERSION;
  const validatedAt = new Date().toISOString();
  const tokenEncrypted = await encryptAccessToken({
    accessToken: input.accessToken,
    credentialId,
    integrationId,
    organizationId,
    credentialVersion,
    kmsEncrypter: input.kmsEncrypter,
  });
  const repositories = cacheRepositories(validation.repositories);

  // A grant UTS created is ended if the transaction below fails; the row that would bind it then
  // never existed, so leaving it live would be consent no connection names.
  let createdWorkflowGrantId: string | undefined;
  try {
    const [existingBitbucketIntegration] = await db
      .select({ id: platform_integrations.id })
      .from(platform_integrations)
      .where(
        and(
          eq(platform_integrations.owned_by_organization_id, organizationId),
          eq(platform_integrations.platform, BITBUCKET_WORKSPACE_ACCESS_TOKEN_PLATFORM)
        )
      )
      .limit(1);
    if (existingBitbucketIntegration) {
      throw new BitbucketWorkspaceAccessTokenCredentialError('credential_conflict');
    }

    // Consent is created only once this connection is known to be writable, so a refused
    // connect never leaves a grant that no integration row binds. The mint runs outside the
    // transaction so no credential or membership lock is held across the external UTS call.
    createdWorkflowGrantId = await input.createWorkflowGrant?.(organizationId);
    const metadata = BitbucketWorkspaceAccessTokenMetadataSchema.parse({
      displayName: validation.workspace.displayName,
      ...(createdWorkflowGrantId === undefined
        ? {}
        : {
            workflowGrantId: createdWorkflowGrantId,
            workflowGrantSubjectId: input.actorUserId,
          }),
    });
    const result = await db.transaction(async tx => {
      const actor = await requireOrganizationManager(
        tx,
        organizationId,
        input.actorUserId,
        'member'
      );
      await acquireOrganizationCredentialLock(tx, organizationId);

      const [currentBitbucketIntegration] = await tx
        .select({ id: platform_integrations.id })
        .from(platform_integrations)
        .where(
          and(
            eq(platform_integrations.owned_by_organization_id, organizationId),
            eq(platform_integrations.platform, BITBUCKET_WORKSPACE_ACCESS_TOKEN_PLATFORM)
          )
        )
        .for('update');
      if (currentBitbucketIntegration) {
        throw new BitbucketWorkspaceAccessTokenCredentialError('credential_conflict');
      }

      await tx.insert(platform_integrations).values({
        id: integrationId,
        owned_by_organization_id: organizationId,
        owned_by_user_id: null,
        created_by_user_id: input.actorUserId,
        platform: BITBUCKET_WORKSPACE_ACCESS_TOKEN_PLATFORM,
        integration_type: BITBUCKET_WORKSPACE_ACCESS_TOKEN_INTEGRATION_TYPE,
        platform_installation_id: null,
        platform_account_id: validation.workspace.uuid,
        platform_account_login: validation.workspace.slug,
        permissions: null,
        scopes: null,
        repository_access: 'all',
        repositories,
        repositories_synced_at: validatedAt,
        auth_invalid_at: null,
        auth_invalid_reason: null,
        integration_status: INTEGRATION_STATUS.ACTIVE,
        metadata,
        updated_at: validatedAt,
      });
      await tx.insert(platform_access_token_credentials).values({
        id: credentialId,
        platform_integration_id: integrationId,
        token_encrypted: tokenEncrypted,
        expires_at: null,
        provider_credential_type: validation.providerCredentialType,
        provider_scopes: validation.providerScopes,
        provider_verified_at: validatedAt,
        credential_version: credentialVersion,
        last_validated_at: validatedAt,
        updated_at: validatedAt,
      });
      await writeAudit({
        tx,
        actor,
        organizationId,
        action: 'connected',
        integrationId,
        workspaceUuid: validation.workspace.uuid,
        workspaceSlug: validation.workspace.slug,
      });

      return {
        integrationId,
        workspace: validation.workspace,
        credentialVersion,
        repositoryCount: repositories.length,
        validatedAt,
        unexpectedScopes: getUnexpectedBitbucketWorkspaceAccessTokenScopes(
          validation.providerScopes
        ),
      };
    });
    invalidateBitbucketRepositoryCache(result.integrationId);
    return result;
  } catch (error) {
    // A transaction error does not prove rollback: settle checks for a committed binding
    // before retiring, and records a durable intent when it cannot tell.
    if (createdWorkflowGrantId !== undefined) {
      await settleBitbucketAutoEnrollMint({
        platform: 'bitbucketWorkspace',
        organizationId,
        integrationId,
        grantId: createdWorkflowGrantId,
      });
    }
    throw error;
  }
}

export type BitbucketWorkspaceAccessTokenGrantEnrollment = 'enrolled' | 'skipped';

/**
 * Binds a workspace grant to an existing live connection that never enrolled. The caller mints
 * outside this transaction: the organization's credential lock serializes this write against a
 * concurrent connect, rotate or disconnect, and the update itself re-proves both binding keys
 * are still absent. `skipped` means the caller must retire the minted grant, because another
 * writer owns the connection now and its consent is not this one.
 */
export async function enrollUnenrolledBitbucketWorkspaceAccessTokenGrant(input: {
  organizationId: string;
  integrationId: string;
  userId: string;
  grantId: string;
  deadlineAt?: number;
}): Promise<BitbucketWorkspaceAccessTokenGrantEnrollment> {
  const organizationId = canonicalizeOrganizationId(input.organizationId);
  return db.transaction(async tx => {
    const remainingMs = input.deadlineAt === undefined ? 3_000 : input.deadlineAt - Date.now();
    if (remainingMs <= 0) return 'skipped';
    await setBitbucketEnrollmentTimeouts(tx, remainingMs);
    if (!(await hasDirectOrganizationManagerRole(tx, organizationId, input.userId)))
      return 'skipped';
    await acquireOrganizationCredentialLock(tx, organizationId);
    const [current] = await tx
      .select({ metadata: platform_integrations.metadata })
      .from(platform_integrations)
      .where(
        and(
          eq(platform_integrations.id, input.integrationId),
          eq(platform_integrations.owned_by_organization_id, organizationId),
          eq(platform_integrations.platform, BITBUCKET_WORKSPACE_ACCESS_TOKEN_PLATFORM),
          eq(
            platform_integrations.integration_type,
            BITBUCKET_WORKSPACE_ACCESS_TOKEN_INTEGRATION_TYPE
          ),
          eq(platform_integrations.integration_status, INTEGRATION_STATUS.ACTIVE),
          isNull(platform_integrations.auth_invalid_at)
        )
      )
      .for('update');
    if (!current) return 'skipped';
    if (
      hasForgeGrantMetadataKey(current.metadata, BITBUCKET_WORKSPACE_DISCONNECTING_KEY) ||
      hasForgeGrantMetadataKey(current.metadata, BITBUCKET_WORKSPACE_GRANT_ID_KEY) ||
      hasForgeGrantMetadataKey(current.metadata, BITBUCKET_WORKSPACE_GRANT_SUBJECT_KEY)
    ) {
      return 'skipped';
    }
    if (input.deadlineAt !== undefined && Date.now() >= input.deadlineAt) return 'skipped';
    const [updated] = await tx
      .update(platform_integrations)
      .set({
        metadata: sql`COALESCE(${platform_integrations.metadata}, '{}'::jsonb) || jsonb_build_object(${BITBUCKET_WORKSPACE_GRANT_ID_KEY}::text, ${input.grantId}::text, ${BITBUCKET_WORKSPACE_GRANT_SUBJECT_KEY}::text, ${input.userId}::text)`,
        updated_at: sql`now()`,
      })
      .where(
        and(
          eq(platform_integrations.id, input.integrationId),
          eq(platform_integrations.owned_by_organization_id, organizationId),
          eq(platform_integrations.platform, BITBUCKET_WORKSPACE_ACCESS_TOKEN_PLATFORM),
          eq(
            platform_integrations.integration_type,
            BITBUCKET_WORKSPACE_ACCESS_TOKEN_INTEGRATION_TYPE
          ),
          eq(platform_integrations.integration_status, INTEGRATION_STATUS.ACTIVE),
          isNull(platform_integrations.auth_invalid_at),
          sql`NOT (COALESCE(${platform_integrations.metadata}, '{}'::jsonb) ? ${BITBUCKET_WORKSPACE_GRANT_ID_KEY})`,
          sql`NOT (COALESCE(${platform_integrations.metadata}, '{}'::jsonb) ? ${BITBUCKET_WORKSPACE_GRANT_SUBJECT_KEY})`
        )
      )
      .returning({ id: platform_integrations.id });
    return updated ? 'enrolled' : 'skipped';
  });
}
