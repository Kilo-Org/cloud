import { TRPCError } from '@trpc/server';
import {
  SESSION_READ_UNAVAILABLE_MESSAGES,
  WORKER_SESSION_NOT_FOUND_MESSAGE,
} from '@kilocode/app-shared/cloud-agent-error';
import { createR2Client } from '@kilocode/worker-utils/r2-client';
import {
  deleteWorkspaceArtifactOutputSchema,
  getWorkspaceArtifactDownloadUrlOutputSchema,
  listWorkspaceArtifactsOutputSchema,
  workspaceArtifactDeleteInputSchema,
  workspaceArtifactDownloadInputSchema,
  workspaceArtifactSessionInputSchema,
} from '@kilocode/worker-utils/cloud-agent-workspace-artifacts';
import { WORKSPACE_ARTIFACT_DOWNLOAD_URL_SECONDS } from '../../shared/workspace-artifacts.js';
import { logger, withLogTags } from '../../logger.js';
import {
  isLegacySharedSandboxWorkspace,
  type SessionMetadata,
} from '../../persistence/session-metadata.js';
import { classifySandboxId, generateSandboxId } from '../../sandbox-id.js';
import { getSandboxControlStub } from '../../sandbox-control/stub.js';
import { getSandboxSessionStub } from '../../sandbox-session/session-stub.js';
import { requireCurrentSessionAccess } from '../../session-access.js';
import { expectedSessionOrganizationId } from '../../hosted-tenant.js';
import { canonicalOrganizationIdSchema, sameOrganizationId } from '../../shared/organization-id.js';
import type { Env, ValidatedSessionAccess } from '../../types.js';
import {
  readCloudAgentNextAttachmentsR2Credentials,
  secretsSource,
  type CloudAgentNextSecretsEnv,
  type SecretsSource,
} from '../../secrets.js';
import { createDOReplayBudget, type DOReplayBudget } from '../../utils/do-replay-budget.js';
import { readSessionDO } from '../../session/session-read-rpc.js';
import { cloudAgentManagedProcedure, protectedProcedure } from '../auth.js';
import { sessionIdSchema } from '../schemas.js';

type SandboxControlStub = ReturnType<typeof getSandboxControlStub>;
type SandboxTransferEnv = Pick<Env, 'R2_ENDPOINT' | 'WORKSPACE_ARTIFACTS_BUCKET_NAME'> &
  CloudAgentNextSecretsEnv;

const ListWorkspaceArtifactsInput = workspaceArtifactSessionInputSchema.extend({
  cloudAgentSessionId: sessionIdSchema,
  organizationId: canonicalOrganizationIdSchema.optional(),
});

const GetWorkspaceArtifactDownloadUrlInput = workspaceArtifactDownloadInputSchema.extend({
  cloudAgentSessionId: sessionIdSchema,
  organizationId: canonicalOrganizationIdSchema.optional(),
});

const DeleteWorkspaceArtifactInput = workspaceArtifactDeleteInputSchema.extend({
  cloudAgentSessionId: sessionIdSchema,
});

/** Stable searchable tag for one artifacts read on a retired shared sandbox. */
export const WORKSPACE_ARTIFACTS_RETIRED_SHARED_LOG_TAG = 'workspace_artifacts_retired_shared';

/**
 * Stable searchable tag for a download that answers retryably because the
 * session's Durable Object has not registered it yet. It carries no identity.
 */
export const WORKSPACE_ARTIFACT_DOWNLOAD_UNREGISTERED_LOG_TAG =
  'workspace_artifact_download_unregistered';

/** Which stored marker named a retired shared sandbox. */
export type RetiredSharedArtifactReason =
  | 'legacy-workspace'
  | 'shared-sandbox-id'
  | 'legacy-shared-sandbox-id';

type WorkspaceArtifactSandbox =
  | { kind: 'ready'; sandboxId: string }
  | { kind: 'retired-shared'; sandboxId: string; reason: RetiredSharedArtifactReason }
  | { kind: 'unregistered' };

async function resolveWorkspaceArtifactSandbox(
  env: Env,
  userId: string,
  cloudAgentSessionId: string,
  expectedOrganizationId?: string | null,
  budget?: DOReplayBudget,
  validatedSessionAccess?: ValidatedSessionAccess,
  overlapMetadataRead = false
): Promise<WorkspaceArtifactSandbox> {
  const readMetadata = async (): Promise<SessionMetadata | null> =>
    budget
      ? readSessionDO(
          env,
          userId,
          cloudAgentSessionId,
          'getMetadata',
          async (stub): Promise<SessionMetadata | null> => stub.getMetadata(),
          budget
        )
      : getSandboxSessionStub(env, userId, cloudAgentSessionId).getMetadata();

  const reusableMetadataCandidate =
    validatedSessionAccess?.kiloUserId === userId &&
    validatedSessionAccess.cloudAgentSessionId === cloudAgentSessionId &&
    validatedSessionAccess.sessionMetadata !== undefined &&
    validatedSessionAccess.sessionMetadata !== null
      ? validatedSessionAccess.sessionMetadata
      : undefined;
  const accessPromise = requireCurrentSessionAccess({
    env,
    kiloUserId: userId,
    cloudAgentSessionId,
    expectedOrganizationId,
    validatedSessionAccess,
  });
  // The metadata read is read-only and independent of the Postgres/SSO access
  // check, so reads start it alongside access. Its rejection is captured so an
  // access refusal always wins and no unhandled rejection leaks.
  const speculativeMetadata =
    overlapMetadataRead && reusableMetadataCandidate === undefined
      ? readMetadata().then(
          metadata => ({ ok: true as const, metadata }),
          (error: unknown) => ({ ok: false as const, error })
        )
      : undefined;
  const access = await accessPromise;

  const reusableMetadata =
    validatedSessionAccess?.kiloUserId === userId &&
    validatedSessionAccess.cloudAgentSessionId === cloudAgentSessionId &&
    validatedSessionAccess.organizationId === access.organizationId
      ? validatedSessionAccess.sessionMetadata
      : undefined;
  let metadata: SessionMetadata | null;
  if (reusableMetadata !== undefined && reusableMetadata !== null) {
    metadata = reusableMetadata;
  } else if (speculativeMetadata !== undefined) {
    const result = await speculativeMetadata;
    if (!result.ok) throw result.error;
    metadata = result.metadata;
  } else {
    metadata = await readMetadata();
  }
  if (!metadata) {
    // Access came from the database, so this session exists. Its Durable
    // Object has no metadata until preparation registers it, which a later
    // read settles. Answering "not found" would make a temporary state look
    // permanent.
    return { kind: 'unregistered' };
  }
  if (
    metadata.identity.userId !== userId ||
    metadata.identity.sessionId !== cloudAgentSessionId ||
    !sameOrganizationId(metadata.identity.orgId, access.organizationId)
  ) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Session access denied' });
  }

  const sandboxId =
    metadata.workspace?.sandboxId ||
    (await generateSandboxId(metadata.identity.sessionId, {
      createdOnPlatform: metadata.identity.createdOnPlatform,
    }));
  // A retired shared sandbox can be named by sessions of other users, so its
  // artifact index is not this session's to read or change. Writing to that
  // index stays refused; the list read answers empty instead, because the
  // session owns no index of its own and the panel must not offer a retry
  // that can never succeed.
  const sandboxClass = classifySandboxId(sandboxId);
  if (isLegacySharedSandboxWorkspace(metadata.workspace)) {
    return { kind: 'retired-shared', sandboxId, reason: 'legacy-workspace' };
  }
  if (sandboxClass === 'shared' || sandboxClass === 'legacy-shared') {
    return { kind: 'retired-shared', sandboxId, reason: `${sandboxClass}-sandbox-id` };
  }
  return { kind: 'ready', sandboxId };
}

function requireWorkspaceArtifactSandboxId(sandbox: WorkspaceArtifactSandbox): string {
  if (sandbox.kind === 'unregistered') {
    // A delete is user-initiated after a successful list, so this keeps the
    // existing not-found refusal. The download read answers retryably instead.
    throw new TRPCError({ code: 'NOT_FOUND', message: WORKER_SESSION_NOT_FOUND_MESSAGE });
  }
  if (sandbox.kind === 'retired-shared') {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Workspace artifacts are unavailable' });
  }
  return sandbox.sandboxId;
}

/** The retryable answer both artifact reads share for a not-yet-registered session. */
function workspaceArtifactsUnavailableError(): TRPCError {
  return new TRPCError({
    code: 'SERVICE_UNAVAILABLE',
    message: SESSION_READ_UNAVAILABLE_MESSAGES.workspaceArtifacts,
  });
}

function workspaceArtifactsFor<T>(
  env: Pick<Env, 'SANDBOX_CONTROL'>,
  sandboxId: string,
  operation: (stub: SandboxControlStub) => Promise<T>
): Promise<T> {
  return operation(getSandboxControlStub(env, sandboxId));
}

function hasLegacySecretBinding(value: unknown): boolean {
  if (typeof value === 'string') return value.length > 0;
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { get?: unknown }).get === 'function'
  );
}

function requireStaticDownloadConfig(env: SandboxTransferEnv): void {
  const bucketName = env.WORKSPACE_ARTIFACTS_BUCKET_NAME;
  const endpoint = env.R2_ENDPOINT;
  let source: SecretsSource | undefined;
  try {
    source = secretsSource(env);
  } catch {
    source = undefined;
  }
  const credentialsConfigured =
    source === 'sts'
      ? env.STS !== undefined
      : source === 'secrets-store' &&
        hasLegacySecretBinding(env.R2_ATTACHMENTS_READONLY_ACCESS_KEY_ID) &&
        hasLegacySecretBinding(env.R2_ATTACHMENTS_READONLY_SECRET_ACCESS_KEY);
  if (!bucketName || !endpoint || !credentialsConfigured) {
    logger.warn('Workspace artifact downloads are not configured', {
      hasBucketName: Boolean(bucketName),
      hasAccessKeyId:
        source === 'secrets-store'
          ? hasLegacySecretBinding(env.R2_ATTACHMENTS_READONLY_ACCESS_KEY_ID)
          : credentialsConfigured,
      hasSecretAccessKey:
        source === 'secrets-store'
          ? hasLegacySecretBinding(env.R2_ATTACHMENTS_READONLY_SECRET_ACCESS_KEY)
          : credentialsConfigured,
      hasEndpoint: Boolean(endpoint),
    });
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Workspace artifact downloads are not configured',
    });
  }
}

function requireDownloadConfig(
  env: SandboxTransferEnv,
  accessKeyId: string | undefined,
  secretAccessKey: string | undefined
): {
  bucketName: string;
  accessKeyId: string;
  secretAccessKey: string;
  endpoint: string;
} {
  const bucketName = env.WORKSPACE_ARTIFACTS_BUCKET_NAME;
  const endpoint = env.R2_ENDPOINT;

  if (!bucketName || !accessKeyId || !secretAccessKey || !endpoint) {
    logger.warn('Workspace artifact downloads are not configured', {
      hasBucketName: Boolean(bucketName),
      hasAccessKeyId: Boolean(accessKeyId),
      hasSecretAccessKey: Boolean(secretAccessKey),
      hasEndpoint: Boolean(endpoint),
    });
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Workspace artifact downloads are not configured',
    });
  }

  return { bucketName, accessKeyId, secretAccessKey, endpoint };
}

function encodeRfc5987Value(value: string): string {
  return encodeURIComponent(value).replace(
    /['()*]/g,
    character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

function isActiveMarkupContentType(contentType: string): boolean {
  const normalized = contentType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  return (
    normalized === 'text/html' ||
    normalized === 'application/xml' ||
    normalized === 'text/xml' ||
    normalized.endsWith('+xml')
  );
}

function attachmentDisposition(relativePath: string): string {
  const fileName = relativePath.slice(relativePath.lastIndexOf('/') + 1);
  return `attachment; filename*=UTF-8''${encodeRfc5987Value(fileName)}`;
}

export function createSessionWorkspaceArtifactsHandlers() {
  return {
    listWorkspaceArtifacts: cloudAgentManagedProcedure
      .input(ListWorkspaceArtifactsInput)
      .output(listWorkspaceArtifactsOutputSchema)
      .query(({ input, ctx, signal }) =>
        withLogTags({ source: 'listWorkspaceArtifacts' }, async () => {
          const sandbox = await resolveWorkspaceArtifactSandbox(
            ctx.env,
            ctx.userId,
            input.cloudAgentSessionId,
            expectedSessionOrganizationId(ctx),
            createDOReplayBudget(signal),
            ctx.validatedSessionAccess,
            true
          );
          if (sandbox.kind === 'unregistered') {
            // The database granted access, so preparation is still registering
            // the session in its Durable Object. The panel retries this read.
            throw workspaceArtifactsUnavailableError();
          }
          if (sandbox.kind === 'retired-shared') {
            // A retired shared key can carry identifying data, and the caller's
            // identity and session are not this event's to keep. Report only
            // the bounded reason.
            logger
              .withFields({
                logTag: WORKSPACE_ARTIFACTS_RETIRED_SHARED_LOG_TAG,
                reason: sandbox.reason,
              })
              .info('Workspace artifacts are unavailable on a retired shared sandbox');
            return { revision: 0, entries: [] };
          }
          logger.setTags({
            userId: ctx.userId,
            sessionId: input.cloudAgentSessionId,
            sandboxId: sandbox.sandboxId,
          });
          return workspaceArtifactsFor(ctx.env, sandbox.sandboxId, stub =>
            stub.listWorkspaceArtifacts()
          );
        })
      ),

    getWorkspaceArtifactDownloadUrl: cloudAgentManagedProcedure
      .input(GetWorkspaceArtifactDownloadUrlInput)
      .output(getWorkspaceArtifactDownloadUrlOutputSchema)
      .query(({ input, ctx }) =>
        withLogTags({ source: 'getWorkspaceArtifactDownloadUrl' }, async () => {
          const sandbox = await resolveWorkspaceArtifactSandbox(
            ctx.env,
            ctx.userId,
            input.cloudAgentSessionId,
            expectedSessionOrganizationId(ctx),
            undefined,
            ctx.validatedSessionAccess,
            true
          );
          if (sandbox.kind === 'unregistered') {
            // A download follows a successful list, but the session may still be
            // registering in its Durable Object after a web-first deploy or a
            // recently created chat. Answer the same retryable copy as the list.
            logger
              .withFields({ logTag: WORKSPACE_ARTIFACT_DOWNLOAD_UNREGISTERED_LOG_TAG })
              .info('Workspace artifact download awaits session registration');
            throw workspaceArtifactsUnavailableError();
          }
          const sandboxId = requireWorkspaceArtifactSandboxId(sandbox);
          logger.setTags({
            userId: ctx.userId,
            sessionId: input.cloudAgentSessionId,
            sandboxId,
          });

          // Fail statically unconfigured deployments before any SandboxControl RPC.
          requireStaticDownloadConfig(ctx.env);
          // Both key halves come from one bundle snapshot, so a rotation takes effect without a
          // redeploy and never pairs the old id with the new secret. A missing or unreadable
          // secret keeps the explicit configuration error. The credential read and the
          // independent artifact lookup run together; configuration is checked before the
          // artifact result so a missing credential still wins over a not-found answer.
          const [credentialsResult, artifactResult] = await Promise.allSettled([
            readCloudAgentNextAttachmentsR2Credentials(ctx.env, ctx.executionCtx),
            workspaceArtifactsFor(ctx.env, sandboxId, stub =>
              stub.getWorkspaceArtifact(input.relativePath)
            ),
          ]);
          const credentials =
            credentialsResult.status === 'fulfilled' ? credentialsResult.value : undefined;
          const config = requireDownloadConfig(
            ctx.env,
            credentials?.accessKeyId,
            credentials?.secretAccessKey
          );
          if (artifactResult.status === 'rejected') throw artifactResult.reason;
          const artifact = artifactResult.value;
          if (artifact === null) {
            throw new TRPCError({ code: 'NOT_FOUND', message: 'Workspace artifact not found' });
          }

          const client = createR2Client({
            accessKeyId: config.accessKeyId,
            secretAccessKey: config.secretAccessKey,
            endpoint: config.endpoint,
          });
          const url = await client.getSignedURL(
            config.bucketName,
            artifact.objectKey,
            WORKSPACE_ARTIFACT_DOWNLOAD_URL_SECONDS,
            {
              responseContentDisposition: attachmentDisposition(input.relativePath),
              ...(isActiveMarkupContentType(artifact.entry.contentType)
                ? { responseContentType: 'application/octet-stream' }
                : {}),
            }
          );

          return {
            url,
            expiresAt: Date.now() + WORKSPACE_ARTIFACT_DOWNLOAD_URL_SECONDS * 1_000,
          };
        })
      ),

    deleteWorkspaceArtifact: protectedProcedure
      .input(DeleteWorkspaceArtifactInput)
      .output(deleteWorkspaceArtifactOutputSchema)
      .mutation(({ input, ctx }) =>
        withLogTags({ source: 'deleteWorkspaceArtifact' }, async () => {
          const sandboxId = requireWorkspaceArtifactSandboxId(
            await resolveWorkspaceArtifactSandbox(
              ctx.env,
              ctx.userId,
              input.cloudAgentSessionId,
              expectedSessionOrganizationId(ctx)
            )
          );
          logger.setTags({
            userId: ctx.userId,
            sessionId: input.cloudAgentSessionId,
            sandboxId,
          });
          return workspaceArtifactsFor(
            ctx.env,
            sandboxId,
            async stub =>
              await stub.deleteWorkspaceArtifactForUser({
                relativePath: input.relativePath,
                expectedHash: input.expectedHash,
              })
          );
        })
      ),
  };
}
