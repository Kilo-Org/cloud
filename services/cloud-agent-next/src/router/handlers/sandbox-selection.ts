import { z } from 'zod';
import { TRPCError } from '@trpc/server';
import {
  getSandboxAllocationRequest,
  sandboxSelectionCapabilitiesSchema,
  type SandboxSelectionCapabilities,
} from '@kilocode/worker-utils/sandbox-allocation';
import { getPgDb } from '../../db/pg.js';
import {
  getSandboxSelectionCapabilities,
  resolveVercelSelectionReadiness,
} from '../../sandbox-selection.js';
import { resolveSavedSandboxAllocation } from '../../session/sandbox-allocation-resolution.js';
import { cloudAgentAllocationOffersReadProcedure } from '../auth.js';
import { assertOrganizationMembership } from './organization-membership.js';

export const getSandboxSelectionOptions = cloudAgentAllocationOffersReadProcedure
  .input(
    z
      .object({
        kilocodeOrganizationId: z.string().uuid().optional(),
        devcontainer: z.boolean().optional(),
        repositoryType: z.enum(['github', 'gitlab', 'bitbucket', 'git']).optional(),
        repositoryFullName: z.string().min(1).max(500).optional(),
      })
      .strict()
  )
  .output(sandboxSelectionCapabilitiesSchema)
  .query(async ({ input, ctx }) => {
    const scopedUserId = ctx.utsAllocationOffersUserId;
    // The scope names one organization; a request for another (or for none) is refused.
    if (
      scopedUserId !== undefined &&
      input.kilocodeOrganizationId?.toLowerCase() !== ctx.utsAllocationOffersOrganizationId
    ) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'Sandbox allocation offers access denied',
      });
    }
    const userId = scopedUserId ?? ctx.userId;
    if (input.kilocodeOrganizationId) {
      await assertOrganizationMembership(getPgDb(ctx.env), userId, input.kilocodeOrganizationId);
    }
    const owner = { userId, orgId: input.kilocodeOrganizationId };
    const readiness = await resolveVercelSelectionReadiness(
      ctx.env,
      owner,
      undefined,
      ctx.executionCtx
    );
    const capabilities = await getSandboxSelectionCapabilities(ctx.env, owner, {
      ...(input.repositoryType ? { repositoryType: input.repositoryType } : {}),
      ...readiness,
      ...(ctx.executionCtx === undefined ? {} : { ctx: ctx.executionCtx }),
    });
    if (!capabilities.enabled || !input.repositoryType) return capabilities;

    const { repositoryType, repositoryFullName } = input;
    const saved = await resolveSavedSandboxAllocation({
      db: getPgDb(ctx.env),
      env: ctx.env,
      ...(ctx.executionCtx === undefined ? {} : { ctx: ctx.executionCtx }),
      owner,
      repositoryType,
      readiness,
      ...(repositoryFullName && (repositoryType === 'github' || repositoryType === 'gitlab')
        ? { target: { platform: repositoryType, fullName: repositoryFullName } }
        : {}),
    });
    const effectiveDestination: SandboxSelectionCapabilities['effectiveDestination'] = saved
      ? getSandboxAllocationRequest(saved)
      : capabilities.defaultDestination;
    return { ...capabilities, effectiveDestination };
  });
