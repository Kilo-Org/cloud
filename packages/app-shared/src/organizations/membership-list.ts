import * as z from 'zod';

/**
 * The minimal `organizations.list` membership shape: one row per organization the account joined,
 * plus the inherited child organizations it reaches through each one. Objects are non-strict so
 * extra server fields parse forward-compatibly.
 */
export const organizationMembershipChildSchema = z.object({
  organizationId: z.string().min(1),
});

export const organizationMembershipEntrySchema = z.object({
  organizationId: z.string().min(1),
  inheritedChildren: z.array(organizationMembershipChildSchema).nullish(),
});

export const organizationMembershipListSchema = z.array(organizationMembershipEntrySchema);

export type OrganizationMembershipChild = z.infer<typeof organizationMembershipChildSchema>;
export type OrganizationMembershipEntry = z.infer<typeof organizationMembershipEntrySchema>;
export type OrganizationMembershipList = z.infer<typeof organizationMembershipListSchema>;
