import {
  clearDefaultProfile,
  listProfileMetadata,
  resolveEffectiveDefaultProfileId,
  setDefaultProfile,
  type ProfileMetadata,
  type ProfileOwnerType,
} from '@kilocode/cloud-agent-profile';
import { hasOrganizationAccess } from '@kilocode/worker-utils';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';

import { getPgDb } from '../../db/pg.js';
import { assertHostedTenant, effectiveHostedTenant } from '../../hosted-tenant.js';
import { protectedProcedure } from '../auth.js';
import { canonicalOrganizationUuidSchema } from '../../shared/organization-id.js';
import { requireInteractiveSessionSso } from '../../interactive-session-sso.js';

const hostedWorkspaceProfileSummarySchema = z
  .object({
    id: z.uuid(),
    name: z.string().min(1),
    description: z.string().nullable(),
    ownerType: z.enum(['user', 'organization']),
    isPersonalDefault: z.boolean(),
    isOrganizationDefault: z.boolean(),
  })
  .strict();

export const listHostedWorkspaceProfilesInput = z
  .object({
    kilocodeOrganizationId: canonicalOrganizationUuidSchema.optional(),
  })
  .strict();

export const listHostedWorkspaceProfilesOutput = z
  .object({
    personalProfiles: z.array(hostedWorkspaceProfileSummarySchema),
    organizationProfiles: z.array(hostedWorkspaceProfileSummarySchema),
    personalDefaultProfileId: z.uuid().nullable(),
    organizationDefaultProfileId: z.uuid().nullable(),
    effectiveDefaultProfileId: z.uuid().nullable(),
  })
  .strict();

export type ListHostedWorkspaceProfilesOutput = z.infer<typeof listHostedWorkspaceProfilesOutput>;

export const setHostedWorkspacePersonalDefaultProfileInput = z
  .object({ profileId: z.uuid() })
  .strict();
export const setHostedWorkspacePersonalDefaultProfileOutput = z
  .object({ success: z.literal(true) })
  .strict();
export const clearHostedWorkspacePersonalDefaultProfileInput =
  setHostedWorkspacePersonalDefaultProfileInput;
export const clearHostedWorkspacePersonalDefaultProfileOutput =
  setHostedWorkspacePersonalDefaultProfileOutput;

function projectProfile(profile: ProfileMetadata, ownerType: ProfileOwnerType) {
  return {
    id: profile.id,
    name: profile.name,
    description: profile.description,
    ownerType,
    isPersonalDefault: ownerType === 'user' && profile.isDefault,
    isOrganizationDefault: ownerType === 'organization' && profile.isDefault,
  };
}

export const listHostedWorkspaceProfiles = protectedProcedure
  .input(listHostedWorkspaceProfilesInput)
  .output(listHostedWorkspaceProfilesOutput)
  .query(async ({ input, ctx }) => {
    const db = getPgDb(ctx.env);
    const organizationId = input.kilocodeOrganizationId;
    assertHostedTenant(effectiveHostedTenant(ctx), organizationId);
    if (
      organizationId !== undefined &&
      !(await hasOrganizationAccess(db, {
        kiloUserId: ctx.userId,
        organizationId,
      }))
    ) {
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Profile access denied' });
    }
    if (organizationId !== undefined) {
      await requireInteractiveSessionSso(ctx.env, organizationId);
    }

    // An organization-bound hosted CLI token sees no personal profiles or personal default.
    const effectiveTenant = effectiveHostedTenant(ctx);
    const personal = !effectiveTenant || effectiveTenant.organizationId === null;
    const [personalProfiles, organizationProfiles] = await Promise.all([
      personal ? listProfileMetadata(db, { type: 'user', id: ctx.userId }) : Promise.resolve([]),
      organizationId === undefined
        ? Promise.resolve([])
        : listProfileMetadata(db, { type: 'organization', id: organizationId }),
    ]);
    const personalDefaultProfileId =
      personalProfiles.find(profile => profile.isDefault)?.id ?? null;
    const organizationDefaultProfileId =
      organizationProfiles.find(profile => profile.isDefault)?.id ?? null;

    return {
      personalProfiles: personalProfiles.map(profile => projectProfile(profile, 'user')),
      organizationProfiles: organizationProfiles.map(profile =>
        projectProfile(profile, 'organization')
      ),
      personalDefaultProfileId,
      organizationDefaultProfileId,
      effectiveDefaultProfileId: resolveEffectiveDefaultProfileId({
        personalDefaultProfileId,
        organizationDefaultProfileId,
        includePersonalDefault: personal,
      }),
    };
  });

export const setHostedWorkspacePersonalDefaultProfile = protectedProcedure
  .input(setHostedWorkspacePersonalDefaultProfileInput)
  .output(setHostedWorkspacePersonalDefaultProfileOutput)
  .mutation(async ({ input, ctx }) => {
    // The personal default is personal data: an organization-bound token cannot change it.
    assertHostedTenant(effectiveHostedTenant(ctx), null);
    await setDefaultProfile(getPgDb(ctx.env), input.profileId, {
      type: 'user',
      id: ctx.userId,
    });
    return { success: true as const };
  });

export const clearHostedWorkspacePersonalDefaultProfile = protectedProcedure
  .input(clearHostedWorkspacePersonalDefaultProfileInput)
  .output(clearHostedWorkspacePersonalDefaultProfileOutput)
  .mutation(async ({ input, ctx }) => {
    assertHostedTenant(effectiveHostedTenant(ctx), null);
    await clearDefaultProfile(getPgDb(ctx.env), input.profileId, {
      type: 'user',
      id: ctx.userId,
    });
    return { success: true as const };
  });

export function createHostedWorkspaceProfileHandlers() {
  return {
    listHostedWorkspaceProfiles,
    setHostedWorkspacePersonalDefaultProfile,
    clearHostedWorkspacePersonalDefaultProfile,
  };
}
