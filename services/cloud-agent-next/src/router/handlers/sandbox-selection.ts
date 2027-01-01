import { z } from 'zod';
import { TRPCError } from '@trpc/server';
import type { WorkerDb } from '@kilocode/db/client';
import {
  getSandboxAllocationRequest,
  sandboxSelectionCapabilitiesSchema,
  type SandboxSelectionCapabilities,
} from '@kilocode/worker-utils/sandbox-allocation';
import { getPgDb } from '../../db/pg.js';
import { getSandboxSelectionSnapshot } from '../../sandbox-selection.js';
import { resolveSavedSandboxAllocation } from '../../session/sandbox-allocation-resolution.js';
import { cloudAgentAllocationOffersReadProcedure } from '../auth.js';
import { assertOrganizationMembership } from './organization-membership.js';
import { assertHostedTenant, effectiveHostedTenant } from '../../hosted-tenant.js';
import { canonicalOrganizationUuidSchema } from '../../shared/organization-id.js';

export const getSandboxSelectionOptions = cloudAgentAllocationOffersReadProcedure
  .input(
    z
      .object({
        kilocodeOrganizationId: canonicalOrganizationUuidSchema.optional(),
        devcontainer: z.boolean().optional(),
        repositoryType: z.enum(['github', 'gitlab', 'bitbucket', 'git']).optional(),
        repositoryFullName: z.string().min(1).max(500).optional(),
        /**
         * The work the choice is for. `review` hides allocations that cannot run
         * that work (and scopes eligibility to the organization); omission keeps
         * the general Cloud Agent offer.
         */
        capability: z.literal('review').optional(),
      })
      .strict()
  )
  .output(sandboxSelectionCapabilitiesSchema)
  .query(async ({ input, ctx }) => {
    assertHostedTenant(effectiveHostedTenant(ctx), input.kilocodeOrganizationId);
    const scopedUserId = ctx.utsAllocationOffersUserId;
    // The scope names one organization; a request for another (or for none) is refused.
    if (
      (scopedUserId !== undefined &&
        (!ctx.utsAllocationOffersOrganizationId ||
          input.kilocodeOrganizationId !== ctx.utsAllocationOffersOrganizationId)) ||
      (ctx.utsReviewOffersOnly && input.capability !== 'review')
    ) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'Sandbox allocation offers access denied',
      });
    }
    const userId = scopedUserId ?? ctx.userId;
    // A scoped read uses the verified canonical tenant; legacy input is canonicalized at parsing,
    // so every downstream lookup uses the same spelling.
    const organizationId =
      scopedUserId === undefined
        ? input.kilocodeOrganizationId
        : ctx.utsAllocationOffersOrganizationId;
    // One Postgres client per request, shared by the sequential membership
    // check and the saved-candidate lookup. Created only when one is needed.
    let db: WorkerDb | undefined;
    const requestDb = () => (db ??= getPgDb(ctx.env));
    if (organizationId) {
      await assertOrganizationMembership(requestDb(), userId, organizationId);
    }
    const owner = { userId, orgId: organizationId };
    const capability = input.capability;
    const snapshotPromise = getSandboxSelectionSnapshot(ctx.env, owner, {
      ...(capability ? { capability } : {}),
      ...(ctx.executionCtx === undefined ? {} : { ctx: ctx.executionCtx }),
    });
    // A review choice never reads Cloud Agent saved settings: the picker only
    // needs the offers, and the review config owns the saved value.
    if (capability !== undefined || !input.repositoryType) {
      return (await snapshotPromise).capabilities;
    }

    const { repositoryType, repositoryFullName } = input;
    const savedPromise = resolveSavedSandboxAllocation({
      db: requestDb(),
      env: ctx.env,
      ...(ctx.executionCtx === undefined ? {} : { ctx: ctx.executionCtx }),
      owner,
      ...(repositoryFullName && (repositoryType === 'github' || repositoryType === 'gitlab')
        ? { target: { platform: repositoryType, fullName: repositoryFullName } }
        : {}),
      capabilities: snapshotPromise,
    });
    // The speculative lookup runs concurrently with capabilities. Mark any
    // rejection as handled so a failure that this request ignores (capabilities
    // failed or selection is disabled) never becomes an unhandled rejection;
    // awaiting the original promise still propagates it when selection is enabled.
    void savedPromise.catch(() => {});
    const capabilities = (await snapshotPromise).capabilities;
    if (!capabilities.enabled) return capabilities;
    const saved = await savedPromise;
    const effectiveDestination: SandboxSelectionCapabilities['effectiveDestination'] = saved
      ? getSandboxAllocationRequest(saved)
      : capabilities.defaultDestination;
    return { ...capabilities, effectiveDestination };
  });
