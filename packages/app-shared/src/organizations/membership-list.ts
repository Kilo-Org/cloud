import * as z from 'zod';

/**
 * The identifying shape of one organization membership row. Unknown fields the
 * server publishes alongside it are ignored during parsing.
 */
export const OrganizationMembershipRefSchema = z.object({
  organizationId: z.string().min(1),
});
export type OrganizationMembershipRef = z.infer<typeof OrganizationMembershipRefSchema>;

export const OrganizationMembershipListEntrySchema = OrganizationMembershipRefSchema.extend({
  inheritedChildren: z.array(OrganizationMembershipRefSchema).nullish(),
});
export type OrganizationMembershipListEntry = z.infer<typeof OrganizationMembershipListEntrySchema>;

export const OrganizationMembershipListSchema = z.array(OrganizationMembershipListEntrySchema);
export type OrganizationMembershipList = z.infer<typeof OrganizationMembershipListSchema>;
