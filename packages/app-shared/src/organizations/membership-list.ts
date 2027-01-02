import * as z from 'zod';

/**
 * Wire contract for the organization membership rows returned by
 * `organizations.list` and the lean rows returned by `organizations.listSidebar`.
 *
 * `inheritedChildren` stays optional/nullable so sparse cache entries and
 * responses that omit it continue to decode. `organizationId` accepts any
 * non-empty string because legacy organization identifiers predate UUIDs.
 */
export const OrganizationMembershipRefSchema = z.object({
  organizationId: z.string().min(1),
});

export const OrganizationMembershipListEntrySchema = OrganizationMembershipRefSchema.extend({
  inheritedChildren: z.array(OrganizationMembershipRefSchema).nullish(),
});

export const OrganizationMembershipListSchema = z.array(OrganizationMembershipListEntrySchema);

export type OrganizationMembershipRef = z.infer<typeof OrganizationMembershipRefSchema>;
export type OrganizationMembershipListEntry = z.infer<typeof OrganizationMembershipListEntrySchema>;
export type OrganizationMembershipList = z.infer<typeof OrganizationMembershipListSchema>;
