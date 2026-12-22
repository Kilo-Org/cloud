import {
  listHostedEnvironmentSummaries,
  type EnvironmentOwner,
} from '@kilocode/cloud-agent-profile';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';

import { getPgDb } from '../../db/pg.js';
import { assertHostedTenant, effectiveHostedTenant } from '../../hosted-tenant.js';
import { canonicalOrganizationUuidSchema } from '../../shared/organization-id.js';
import { launchRepositoryIdentity } from '../../session/environment-launch.js';
import { protectedProcedure } from '../auth.js';
import { RepositoryInputSchema } from '../schemas.js';
import { assertHostedWorkspaceUser } from './hosted-workspace-repositories.js';
import { assertOrganizationMembership } from './organization-membership.js';
import { repositoryInputToSessionRepository } from './session-start.js';

const HOSTED_ENVIRONMENT_PAGE_SIZE = 50;
const pageSchema = z.int().min(1).max(100);

export const hostedEnvironmentRepositorySummarySchema = z
  .object({
    platform: z.enum(['github', 'gitlab', 'bitbucket']),
    repoFullName: z.string().min(1).max(500),
  })
  .strict();

export const hostedEnvironmentSummarySchema = z
  .object({
    id: z.uuid(),
    name: z.string().min(1),
    description: z.string().nullable(),
    configurationRevision: z.int().positive(),
    repositories: z.array(hostedEnvironmentRepositorySummarySchema).min(1),
  })
  .strict();

export const listHostedWorkspaceEnvironmentsInput = z
  .object({
    kilocodeOrganizationId: canonicalOrganizationUuidSchema.optional(),
    repository: RepositoryInputSchema,
    page: pageSchema.optional(),
  })
  .strict();

export const listHostedWorkspaceEnvironmentsOutput = z
  .object({
    hostedEnvironmentsVersion: z.literal(1),
    environments: z.array(hostedEnvironmentSummarySchema).max(HOSTED_ENVIRONMENT_PAGE_SIZE),
    nextPage: pageSchema.optional(),
  })
  .strict();

type HostedEnvironmentFailure =
  | 'draft'
  | 'foreign'
  | 'revoked'
  | 'incompatible'
  | 'unsupported'
  | 'repository_conflict'
  | 'catalog_unavailable';

export function hostedEnvironmentError(failure: HostedEnvironmentFailure): TRPCError {
  switch (failure) {
    case 'draft':
      return new TRPCError({
        code: 'BAD_REQUEST',
        message: 'hosted_workspace_environment_draft',
      });
    case 'foreign':
      return new TRPCError({
        code: 'FORBIDDEN',
        message: 'hosted_workspace_environment_foreign',
      });
    case 'revoked':
      return new TRPCError({
        code: 'NOT_FOUND',
        message: 'hosted_workspace_environment_revoked',
      });
    case 'incompatible':
      return new TRPCError({
        code: 'BAD_REQUEST',
        message: 'hosted_workspace_environment_incompatible',
      });
    case 'unsupported':
      return new TRPCError({
        code: 'BAD_REQUEST',
        message: 'hosted_workspace_environment_unsupported',
      });
    case 'repository_conflict':
      return new TRPCError({
        code: 'BAD_REQUEST',
        message: 'hosted_workspace_environment_repository_conflict',
      });
    case 'catalog_unavailable':
      return new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: 'hosted_workspace_environment_catalog_unavailable',
      });
  }
}

function hostedEnvironmentOwner(
  userId: string,
  organizationId: string | undefined
): EnvironmentOwner {
  return organizationId
    ? { type: 'organization', id: organizationId }
    : { type: 'user', id: userId };
}

export const listHostedWorkspaceEnvironments = protectedProcedure
  .input(listHostedWorkspaceEnvironmentsInput)
  .output(listHostedWorkspaceEnvironmentsOutput)
  .query(async ({ ctx, input }) => {
    assertHostedWorkspaceUser(ctx);
    const organizationId = input.kilocodeOrganizationId;
    assertHostedTenant(effectiveHostedTenant(ctx), organizationId);
    const db = getPgDb(ctx.env);
    if (organizationId !== undefined) {
      await assertOrganizationMembership(db, ctx.userId, organizationId);
    }

    const repository = launchRepositoryIdentity(
      repositoryInputToSessionRepository(input.repository)
    );
    if (repository === undefined) {
      return { hostedEnvironmentsVersion: 1 as const, environments: [] };
    }

    const page = input.page ?? 1;
    const result = await listHostedEnvironmentSummaries(db, {
      owner: hostedEnvironmentOwner(ctx.userId, organizationId),
      repository,
      limit: HOSTED_ENVIRONMENT_PAGE_SIZE,
      offset: (page - 1) * HOSTED_ENVIRONMENT_PAGE_SIZE,
    });
    if (result.hasMore && page === 100) {
      throw hostedEnvironmentError('catalog_unavailable');
    }
    return {
      hostedEnvironmentsVersion: 1 as const,
      environments: result.environments,
      ...(result.hasMore ? { nextPage: page + 1 } : {}),
    };
  });
