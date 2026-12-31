import * as z from 'zod';

/**
 * An organization reached through an inherited parent membership. The server
 * also sends display fields such as its name and role; callers that only need
 * the scope decode the organization id and ignore the rest.
 */
export const OrganizationMembershipChildSchema = z.object({
  organizationId: z.string().min(1),
});

export type OrganizationMembershipChild = z.infer<typeof OrganizationMembershipChildSchema>;

/**
 * One row of the `organizations.list` answer: an organization the account
 * joined plus the child organizations it reaches through it. `inheritedChildren`
 * is nullish so older cached or deployed payloads without the field still
 * decode.
 */
export const OrganizationMembershipListEntrySchema = z.object({
  organizationId: z.string().min(1),
  inheritedChildren: z.array(OrganizationMembershipChildSchema).nullish(),
});

export type OrganizationMembershipListEntry = z.infer<typeof OrganizationMembershipListEntrySchema>;

export const OrganizationMembershipListSchema = z.array(OrganizationMembershipListEntrySchema);

export type OrganizationMembershipList = z.infer<typeof OrganizationMembershipListSchema>;
