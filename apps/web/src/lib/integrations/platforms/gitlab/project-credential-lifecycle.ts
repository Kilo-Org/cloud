import 'server-only';
import { and, eq } from 'drizzle-orm';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { platform_access_token_credentials, type PlatformIntegration } from '@kilocode/db/schema';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import {
  GitLabAuthenticationError,
  GitLabProjectAccessTokenPermissionError,
  GitLabProjectAccessTokenRevocationError,
  revokeProjectAccessToken,
} from './adapter';
import { mutateGitLabMetadataInTransaction } from './metadata-mutation';
import { GitLabProjectAccessTokenMetadataSchema } from '@kilocode/worker-utils/gitlab-credential';

export type StoredProjectCredential = {
  credentialId: string;
  credentialVersion: number;
  tokenId: number;
  expiresAt: string;
  authorizedAccountId: string | null;
  unusable: boolean;
};

type ProjectCredentialRef = { credentialId: string; credentialVersion: number };

export type ProjectCredentialRetirement = 'retired' | 'retained';

/**
 * A conditional write found a different stored credential than the one it named.
 * Callers that narrowed their write to one credential map this to a retained
 * outcome; callers that did not must fail the operation.
 */
export class ProjectCredentialReplacedError extends Error {
  constructor() {
    super('GitLab project access token was replaced concurrently');
    this.name = 'ProjectCredentialReplacedError';
  }
}

export function readGitLabAccountId(
  integration: Pick<PlatformIntegration, 'platform_account_id' | 'platform_installation_id'>
): string | null {
  const accountId = integration.platform_account_id ?? integration.platform_installation_id;
  return accountId !== null && accountId.trim() !== '' ? accountId : null;
}

export function readProjectCredentialAccountId(
  metadata: { authorizedAccountId?: string } | null | undefined
): string | null {
  return metadata?.authorizedAccountId ?? null;
}

export function readProjectRevocationStatus(error: unknown): number | undefined {
  if (error instanceof GitLabProjectAccessTokenRevocationError) return error.status;
  if (error instanceof GitLabProjectAccessTokenPermissionError) return error.statusCode;
  if (error instanceof GitLabAuthenticationError) return error.statusCode;
  return undefined;
}

function projectTokenMap(
  metadata: Readonly<Record<string, unknown>>
): Record<string, unknown> | null {
  const value = metadata.project_tokens;
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

async function deleteProjectTokenMetadataEntries(
  tx: DrizzleTransaction,
  input: { integrationId: string; projectIds: readonly string[] }
): Promise<void> {
  await mutateGitLabMetadataInTransaction(tx, input.integrationId, currentMetadata => {
    const projectTokens = projectTokenMap(currentMetadata);
    if (!projectTokens) return null;
    const remaining = { ...projectTokens };
    let removed = false;
    for (const projectId of input.projectIds) {
      if (!Object.hasOwn(remaining, projectId)) continue;
      delete remaining[projectId];
      removed = true;
    }
    if (!removed) return null;
    return { set: { project_tokens: remaining } };
  });
}

export async function deleteStoredProjectCredential(input: {
  integrationId: string;
  projectId: string;
  credential: ProjectCredentialRef;
}): Promise<void> {
  await db.transaction(async tx => {
    await deleteProjectTokenMetadataEntries(tx, {
      integrationId: input.integrationId,
      projectIds: [input.projectId],
    });
    const deleted = await tx
      .delete(platform_access_token_credentials)
      .where(
        and(
          eq(platform_access_token_credentials.id, input.credential.credentialId),
          eq(
            platform_access_token_credentials.credential_version,
            input.credential.credentialVersion
          )
        )
      )
      .returning({ id: platform_access_token_credentials.id });
    if (deleted.length !== 1) {
      throw new ProjectCredentialReplacedError();
    }
  });
}

/**
 * Removes only the legacy plaintext metadata entry of a project token.
 *
 * A leftover entry without an encrypted row is not a usable credential: the
 * token service resolves project tokens from the encrypted row only. Once the
 * provider settles the revocation of the token id that entry names, the entry
 * itself is the last handle to drop.
 */
export async function deleteStoredProjectTokenMetadataEntry(input: {
  integrationId: string;
  projectId: string;
}): Promise<void> {
  await deleteStoredProjectTokenMetadataEntries({
    integrationId: input.integrationId,
    projectIds: [input.projectId],
  });
}

/**
 * Removes the legacy plaintext metadata entries of several project tokens in
 * one advisory-locked metadata transaction and one JSONB update. Entries absent
 * from the live metadata are skipped, and an empty input opens no transaction.
 */
export async function deleteStoredProjectTokenMetadataEntries(input: {
  integrationId: string;
  projectIds: readonly string[];
}): Promise<void> {
  if (input.projectIds.length === 0) return;
  await db.transaction(tx => deleteProjectTokenMetadataEntries(tx, input));
}

export async function markStoredProjectCredentialUnusable(input: {
  integrationId: string;
  projectId: string;
  credential: ProjectCredentialRef;
}): Promise<void> {
  const validatedAt = new Date().toISOString();
  await db.transaction(async tx => {
    const [row] = await tx
      .select({
        provider_metadata: platform_access_token_credentials.provider_metadata,
        credential_version: platform_access_token_credentials.credential_version,
      })
      .from(platform_access_token_credentials)
      .where(
        and(
          eq(platform_access_token_credentials.id, input.credential.credentialId),
          eq(
            platform_access_token_credentials.credential_version,
            input.credential.credentialVersion
          )
        )
      )
      .limit(1);
    if (!row) {
      throw new ProjectCredentialReplacedError();
    }
    const providerMetadata = GitLabProjectAccessTokenMetadataSchema.parse({
      ...GitLabProjectAccessTokenMetadataSchema.parse(row.provider_metadata),
      unusableReason: 'account-changed',
    });
    const updated = await tx
      .update(platform_access_token_credentials)
      .set({ provider_metadata: providerMetadata, last_validated_at: validatedAt })
      .where(
        and(
          eq(platform_access_token_credentials.id, input.credential.credentialId),
          eq(
            platform_access_token_credentials.credential_version,
            input.credential.credentialVersion
          )
        )
      )
      .returning({ id: platform_access_token_credentials.id });
    if (updated.length !== 1) {
      throw new ProjectCredentialReplacedError();
    }
  });
}

export async function retireStoredProjectCredential(input: {
  integrationId: string;
  projectId: string;
  credential: StoredProjectCredential;
  userToken: string;
  instanceUrl: string;
}): Promise<ProjectCredentialRetirement> {
  try {
    await revokeProjectAccessToken(
      input.userToken,
      input.projectId,
      input.credential.tokenId,
      input.instanceUrl
    );
  } catch (error) {
    logExceptInTest('[retireStoredProjectCredential] Retirement refused; marking unusable', {
      integrationId: input.integrationId,
      projectId: input.projectId,
      tokenId: input.credential.tokenId,
      status: readProjectRevocationStatus(error),
      error: error instanceof Error ? error.message : String(error),
    });
    await markStoredProjectCredentialUnusable({
      integrationId: input.integrationId,
      projectId: input.projectId,
      credential: input.credential,
    });
    return 'retained';
  }

  logExceptInTest('[retireStoredProjectCredential] Retired credential of the replaced account', {
    integrationId: input.integrationId,
    projectId: input.projectId,
    tokenId: input.credential.tokenId,
  });
  await deleteStoredProjectCredential({
    integrationId: input.integrationId,
    projectId: input.projectId,
    credential: input.credential,
  });
  return 'retired';
}
