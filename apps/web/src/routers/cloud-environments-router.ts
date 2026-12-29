import { KILO_API_UTS_SCOPES } from '@kilocode/uts-contracts';
import { cloudEnvironmentSetupRouter } from './cloud-environment-setup-router';
import { createTRPCRouter, baseProcedure } from '@kilocode/web-shared/lib/trpc/init';
import {
  assertSignedOrganizationScope,
  ensureOrganizationAccess,
} from '@kilocode/web-shared/routers/organizations/utils';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { agentSecretEncryption } from '@/lib/cloud-agent/secret-encryption';
import { ORGANIZATION_MANAGE_ROLES } from '@kilocode/app-shared/organizations';
import { isUniqueViolation } from '@/lib/db-errors';
import { TRPCError } from '@trpc/server';
import * as z from 'zod';
import {
  createEnvironment,
  deleteEnvironment,
  networkSecretWrites,
  getEnvironment,
  listEnvironments,
  listEnvironmentsForOwner,
  updateEnvironment,
  createEnvironmentBodySchema,
  environmentPlainVarsSchema,
  environmentResponseSchema,
  environmentSecretChangesSchema,
  environmentSummarySchema,
  updateEnvironmentBodySchema,
  type EnvironmentCreateInput,
  type EnvironmentPlatform,
  type EnvironmentRepositoryIdentity,
} from '@kilocode/cloud-agent-profile';
import { assertAllocationSupportsMultiRepository } from '@/lib/cloud-agent/multi-repository-environments';
import {
  canonicalGitLabProjectUrl,
  toEnvironmentRepositoryEntries,
} from '@/lib/cloud-agent/environment-repository-input';
import { getOwner } from '@/lib/cloud-agent/environment-owner';
import { awsNetworkSecretStore } from '@/lib/byoc/aws-connection';
import { environmentBuildClientFor } from '@/lib/cloud-agent-next/environment-build-client';
import {
  assertAllocationOffered,
  loadSandboxCapabilities,
} from '@/lib/cloud-agent-next/sandbox-allocation-offers';
import {
  environmentBuildCancelResultSchema,
  environmentBuildLogsSchema,
  environmentBuildRequestResultSchema,
  environmentBuildStatusSchema,
} from '@cloud-agent-shared/environment-build-status';

export { environmentPlainVarsSchema, environmentSecretChangesSchema };

// The list filter identifies a repository without a display name for Bitbucket.
const listRepositorySchema = z.discriminatedUnion('platform', [
  z.object({ platform: z.literal('github'), fullName: z.string().min(1).max(500) }),
  z.object({ platform: z.literal('gitlab'), projectPath: z.string().min(1).max(500) }),
  z.object({
    platform: z.literal('bitbucket'),
    workspaceUuid: z.uuid(),
    repositoryUuid: z.uuid(),
  }),
]);

const DUPLICATE_ENVIRONMENT_MESSAGE = 'This repository already has an environment.';

/**
 * Rejects a sandbox the owner is not offered for every platform the environment
 * contains. Callers check only a newly chosen key: an unchanged saved key may be
 * stale, and sessions skip it, so it must not block an unrelated edit.
 */
async function assertEnvironmentAllocationOffered(
  ctx: Parameters<typeof loadSandboxCapabilities>[0],
  organizationId: string | undefined,
  platforms: EnvironmentPlatform[],
  allocation: string
): Promise<void> {
  for (const platform of platforms) {
    const capabilities = await loadSandboxCapabilities(ctx, organizationId, platform);
    assertAllocationOffered(capabilities, allocation, platform);
  }
}

const environmentBuildScopeSchema = z.object({
  organizationId: z.uuid().optional(),
  environmentId: z.uuid(),
});

const BUILD_STATUS_BATCH_MAX = 100;
const BUILD_STATUS_BATCH_CONCURRENCY = 8;

const environmentBuildStatusesInputSchema = z.object({
  organizationId: z.uuid().optional(),
  environmentIds: z.array(z.uuid()).max(BUILD_STATUS_BATCH_MAX),
});

const environmentBuildStatusResultSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), status: environmentBuildStatusSchema }),
  z.object({ ok: z.literal(false) }),
]);

const environmentBuildStatusesSchema = z.object({
  statuses: z.record(z.string(), environmentBuildStatusResultSchema),
});

async function listRepositoryIdentity(
  repository: z.infer<typeof listRepositorySchema>,
  userId: string,
  organizationId: string | undefined
): Promise<EnvironmentRepositoryIdentity> {
  switch (repository.platform) {
    case 'github':
      return { platform: 'github', repoFullName: repository.fullName };
    case 'gitlab':
      return {
        platform: 'gitlab',
        cloneUrl: await canonicalGitLabProjectUrl(repository.projectPath, userId, organizationId),
      };
    case 'bitbucket':
      return {
        platform: 'bitbucket',
        workspaceUuid: repository.workspaceUuid,
        repositoryUuid: repository.repositoryUuid,
      };
  }
}

/**
 * Repository environments. Personal environments are owned by the calling
 * user; organization environments require membership to read and
 * {@link ORGANIZATION_MANAGE_ROLES} to edit. Responses never expose secret
 * values or envelopes, only key names.
 */
type NetworkSecretPins = { safe: boolean; parameters: string[] };

/**
 * EC2 environments keep network secret values in the owner's stack SSM. A live workspace pins
 * the parameter version it started with, so the Worker reports the parameters a live workspace
 * still names. The report is fetched inside `settle`, after the SQL change, so a session that
 * takes a pin during the write is still seen; when the report cannot prove safety, every
 * candidate is kept.
 */
function environmentNetworkSecretWrites(
  owner: ReturnType<typeof getOwner>,
  pins?: () => Promise<NetworkSecretPins | undefined>
) {
  return networkSecretWrites(
    awsNetworkSecretStore(
      owner.type === 'organization' ? { organizationId: owner.id } : { userId: owner.id }
    ),
    owner,
    pins === undefined
      ? undefined
      : async candidates => {
          const report = await pins();
          return report === undefined || !report.safe
            ? [...candidates]
            : candidates.filter(parameter => report.parameters.includes(parameter));
        }
  );
}

export const cloudEnvironmentsRouter = createTRPCRouter({
  setupRuns: cloudEnvironmentSetupRouter,
  list: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsRead })
    .input(z.object({ organizationId: z.uuid().optional(), repository: listRepositorySchema }))
    .output(z.array(environmentSummarySchema))
    .query(async ({ ctx, input }) => {
      assertSignedOrganizationScope(ctx, input.organizationId);
      if (input.organizationId) {
        await ensureOrganizationAccess(ctx, input.organizationId);
      }
      const owner = getOwner(input.organizationId, ctx.user.id);
      const repository = await listRepositoryIdentity(
        input.repository,
        ctx.user.id,
        input.organizationId
      );
      return listEnvironments(db, owner, repository);
    }),

  /** Every environment for the owner, across repositories (settings view). */
  listAll: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsRead })
    .input(z.object({ organizationId: z.uuid().optional() }))
    .output(z.array(environmentSummarySchema))
    .query(async ({ ctx, input }) => {
      assertSignedOrganizationScope(ctx, input.organizationId);
      if (input.organizationId) {
        await ensureOrganizationAccess(ctx, input.organizationId);
      }
      const owner = getOwner(input.organizationId, ctx.user.id);
      return listEnvironmentsForOwner(db, owner);
    }),

  get: baseProcedure
    .input(z.object({ organizationId: z.uuid().optional(), environmentId: z.uuid() }))
    .output(environmentResponseSchema)
    .query(async ({ ctx, input }) => {
      assertSignedOrganizationScope(ctx, input.organizationId);
      if (input.organizationId) {
        await ensureOrganizationAccess(ctx, input.organizationId);
      }
      const owner = getOwner(input.organizationId, ctx.user.id);
      return getEnvironment(db, input.environmentId, owner);
    }),

  create: baseProcedure
    .input(createEnvironmentBodySchema.and(z.object({ organizationId: z.uuid().optional() })))
    .output(z.object({ id: z.uuid() }))
    .mutation(async ({ ctx, input }) => {
      assertSignedOrganizationScope(ctx, input.organizationId);
      if (input.organizationId) {
        await ensureOrganizationAccess(ctx, input.organizationId, ORGANIZATION_MANAGE_ROLES);
      }
      if ((input.repository === undefined) === (input.repositories === undefined)) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Provide either repository or repositories',
        });
      }
      const owner = getOwner(input.organizationId, ctx.user.id);
      const submitted = input.repositories ?? (input.repository ? [input.repository] : []);
      if (input.repositories) {
        assertAllocationSupportsMultiRepository(input.sandboxAllocation);
      }
      const entries = await toEnvironmentRepositoryEntries(
        submitted,
        ctx.user.id,
        input.organizationId
      );
      if (input.sandboxAllocation) {
        await assertEnvironmentAllocationOffered(
          ctx,
          input.organizationId,
          [...new Set(entries.map(entry => entry.platform))],
          input.sandboxAllocation
        );
      }
      const base = {
        owner,
        createdByUserId: ctx.user.id,
        name: input.name,
        plainVars: input.plainVars,
        secrets: input.secrets,
        networkSecrets: input.networkSecrets,
        commands: input.commands,
        startCommands: input.startCommands,
        sandboxAllocation: input.sandboxAllocation,
        egressMode: input.egressMode,
        egressAllowlist: input.egressAllowlist,
      };
      const createInput: EnvironmentCreateInput = input.repositories
        ? { ...base, repositories: entries }
        : { ...base, ...entries[0] };
      const writes = environmentNetworkSecretWrites(owner);
      return writes
        .settle(db, () =>
          db.transaction(tx => createEnvironment(tx, agentSecretEncryption(), createInput, writes))
        )
        .catch(error => {
          if (isUniqueViolation(error)) {
            throw new TRPCError({ code: 'CONFLICT', message: DUPLICATE_ENVIRONMENT_MESSAGE });
          }
          throw error;
        });
    }),

  update: baseProcedure
    .input(
      updateEnvironmentBodySchema.and(
        z.object({ organizationId: z.uuid().optional(), environmentId: z.uuid() })
      )
    )
    .output(z.object({ success: z.boolean(), configurationRevision: z.number() }))
    .mutation(async ({ ctx, input }) => {
      assertSignedOrganizationScope(ctx, input.organizationId);
      if (input.organizationId) {
        await ensureOrganizationAccess(ctx, input.organizationId, ORGANIZATION_MANAGE_ROLES);
      }
      const owner = getOwner(input.organizationId, ctx.user.id);
      const repositories = input.repositories
        ? await toEnvironmentRepositoryEntries(
            input.repositories,
            ctx.user.id,
            input.organizationId
          )
        : undefined;
      if (input.sandboxAllocation || repositories) {
        const saved = await getEnvironment(db, input.environmentId, owner);
        if (saved.repositories || repositories) {
          assertAllocationSupportsMultiRepository(
            input.sandboxAllocation === undefined
              ? saved.sandboxAllocation
              : input.sandboxAllocation
          );
        }
        if (input.sandboxAllocation && input.sandboxAllocation !== saved.sandboxAllocation) {
          const platforms = (repositories ?? saved.repositories ?? [saved]).map(
            repository => repository.platform
          );
          await assertEnvironmentAllocationOffered(
            ctx,
            input.organizationId,
            [...new Set(platforms)],
            input.sandboxAllocation
          );
        }
      }
      // A network-secret change retires the SSM parameters it replaced; a live workspace may
      // still pin one, so the Worker reports after the SQL change which parameters to keep.
      const pins =
        input.networkSecrets === undefined
          ? undefined
          : async (): Promise<NetworkSecretPins | undefined> => {
              try {
                const builds = await environmentBuildClientFor(
                  ctx.user,
                  ctx.headersList,
                  input.organizationId
                );
                return await builds.networkSecretPins({
                  environmentId: input.environmentId,
                  ...(input.organizationId ? { kilocodeOrganizationId: input.organizationId } : {}),
                });
              } catch {
                return undefined;
              }
            };
      const writes = environmentNetworkSecretWrites(owner, pins);
      const { configurationRevision } = await writes.settle(db, () =>
        db.transaction(tx =>
          updateEnvironment(
            tx,
            agentSecretEncryption(),
            {
              owner,
              environmentId: input.environmentId,
              name: input.name,
              repositories,
              plainVars: input.plainVars,
              secrets: input.secrets,
              networkSecrets: input.networkSecrets,
              commands: input.commands,
              startCommands: input.startCommands,
              sandboxAllocation: input.sandboxAllocation,
              egressMode: input.egressMode,
              egressAllowlist: input.egressAllowlist,
              requiredHosts: input.requiredHosts,
            },
            writes
          )
        )
      );
      return { success: true, configurationRevision };
    }),

  delete: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite })
    .input(z.object({ organizationId: z.uuid().optional(), environmentId: z.uuid() }))
    .output(z.object({ success: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      assertSignedOrganizationScope(ctx, input.organizationId);
      if (input.organizationId) {
        await ensureOrganizationAccess(ctx, input.organizationId, ORGANIZATION_MANAGE_ROLES);
      }
      const owner = getOwner(input.organizationId, ctx.user.id);
      // A running workspace keeps its pinned SSM parameters; the report is fetched after the
      // delete commits, and an incomplete report keeps every candidate. The client also
      // carries the deletion notice below.
      let builds: Awaited<ReturnType<typeof environmentBuildClientFor>> | undefined;
      const writes = environmentNetworkSecretWrites(owner, async () => {
        try {
          builds ??= await environmentBuildClientFor(
            ctx.user,
            ctx.headersList,
            input.organizationId
          );
          return await builds.networkSecretPins({
            environmentId: input.environmentId,
            ...(input.organizationId ? { kilocodeOrganizationId: input.organizationId } : {}),
          });
        } catch {
          return undefined;
        }
      });
      await writes.settle(db, () => deleteEnvironment(db, input.environmentId, owner, writes));
      // Prompt build cleanup. Best effort: the coordinator also notices the
      // deletion on its own, so a failed notice changes nothing.
      try {
        builds ??= await environmentBuildClientFor(ctx.user, ctx.headersList, input.organizationId);
        await builds.environmentDeleted(input.environmentId);
      } catch {
        // Ignored; see above.
      }
      return { success: true };
    }),

  /**
   * Snapshot build status for several environments in one request. Members may
   * read it; it carries no values or handles. An environment that is missing or
   * inaccessible (NOT_FOUND) settles as `{ ok: false }`; every other failure
   * (auth, session, Worker/service errors, schema errors) fails the batch.
   */
  buildStatuses: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsRead })
    .input(environmentBuildStatusesInputSchema)
    .output(environmentBuildStatusesSchema)
    .query(async ({ ctx, input }) => {
      assertSignedOrganizationScope(ctx, input.organizationId);
      if (input.organizationId) {
        await ensureOrganizationAccess(ctx, input.organizationId);
      }
      const environmentIds = [...new Set(input.environmentIds)];
      if (environmentIds.length === 0) {
        return { statuses: {} };
      }
      const builds = await environmentBuildClientFor(
        ctx.user,
        ctx.headersList,
        input.organizationId,
        ctx
      );
      const results = new Array<z.infer<typeof environmentBuildStatusResultSchema> | undefined>(
        environmentIds.length
      );
      let nextIndex = 0;
      let failed = false;
      const readStatuses = async () => {
        while (!failed && nextIndex < environmentIds.length) {
          const index = nextIndex;
          nextIndex += 1;
          const environmentId = environmentIds[index];
          if (environmentId === undefined) {
            continue;
          }
          try {
            const status = await builds.status({
              environmentId,
              ...(input.organizationId ? { kilocodeOrganizationId: input.organizationId } : {}),
            });
            results[index] = { ok: true, status };
          } catch (error) {
            if (error instanceof TRPCError && error.code === 'NOT_FOUND') {
              results[index] = { ok: false };
              continue;
            }
            failed = true;
            throw error;
          }
        }
      };
      await Promise.all(
        Array.from(
          { length: Math.min(BUILD_STATUS_BATCH_CONCURRENCY, environmentIds.length) },
          () => readStatuses()
        )
      );
      return {
        statuses: Object.fromEntries(
          environmentIds.map((environmentId, index) => [
            environmentId,
            results[index] ?? { ok: false },
          ])
        ),
      };
    }),

  /** Snapshot build status. Members may read it; it carries no values or handles. */
  buildStatus: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsRead })
    .input(environmentBuildScopeSchema)
    .output(environmentBuildStatusSchema)
    .query(async ({ ctx, input }) => {
      assertSignedOrganizationScope(ctx, input.organizationId);
      if (input.organizationId) {
        await ensureOrganizationAccess(ctx, input.organizationId);
      }
      const builds = await environmentBuildClientFor(
        ctx.user,
        ctx.headersList,
        input.organizationId,
        ctx
      );
      return builds.status({
        environmentId: input.environmentId,
        ...(input.organizationId ? { kilocodeOrganizationId: input.organizationId } : {}),
      });
    }),

  /**
   * Build or refresh the environment snapshot from the base image. A retried
   * request after a lost response reuses its `requestId`.
   */
  build: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite })
    .input(
      environmentBuildScopeSchema.extend({
        expectedRevision: z.number().int().positive(),
        requestId: z.uuid(),
      })
    )
    .output(environmentBuildRequestResultSchema)
    .mutation(async ({ ctx, input }) => {
      assertSignedOrganizationScope(ctx, input.organizationId);
      if (input.organizationId) {
        await ensureOrganizationAccess(ctx, input.organizationId, ORGANIZATION_MANAGE_ROLES);
      }
      const builds = await environmentBuildClientFor(
        ctx.user,
        ctx.headersList,
        input.organizationId
      );
      return builds.build({
        environmentId: input.environmentId,
        expectedRevision: input.expectedRevision,
        requestId: input.requestId,
        ...(input.organizationId ? { kilocodeOrganizationId: input.organizationId } : {}),
      });
    }),

  buildLogs: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsRead })
    .input(
      environmentBuildScopeSchema.extend({
        buildId: z.uuid(),
        cursor: z.number().int().nonnegative().optional(),
      })
    )
    .output(environmentBuildLogsSchema)
    .query(async ({ ctx, input }) => {
      assertSignedOrganizationScope(ctx, input.organizationId);
      if (input.organizationId) {
        await ensureOrganizationAccess(ctx, input.organizationId, ORGANIZATION_MANAGE_ROLES);
      }
      const builds = await environmentBuildClientFor(
        ctx.user,
        ctx.headersList,
        input.organizationId,
        ctx
      );
      return builds.logs({
        environmentId: input.environmentId,
        buildId: input.buildId,
        cursor: input.cursor,
        limit: 500,
        ...(input.organizationId ? { kilocodeOrganizationId: input.organizationId } : {}),
      });
    }),

  cancelBuild: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite })
    .input(environmentBuildScopeSchema.extend({ buildId: z.uuid() }))
    .output(environmentBuildCancelResultSchema)
    .mutation(async ({ ctx, input }) => {
      assertSignedOrganizationScope(ctx, input.organizationId);
      if (input.organizationId) {
        await ensureOrganizationAccess(ctx, input.organizationId, ORGANIZATION_MANAGE_ROLES);
      }
      const builds = await environmentBuildClientFor(
        ctx.user,
        ctx.headersList,
        input.organizationId
      );
      return builds.cancel({
        environmentId: input.environmentId,
        buildId: input.buildId,
        ...(input.organizationId ? { kilocodeOrganizationId: input.organizationId } : {}),
      });
    }),
});
