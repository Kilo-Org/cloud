import { z } from 'zod';

export const OrganizationIdSchema = z.uuid(); // reported
export const organizationIdInput = z.object({
  organizationId: z.uuid().optional(), // reported
});

export const canonicalOrganizationIdSchema = z.uuid().toLowerCase();
export const canonicalOrganizationIdInput = z.object({
  organizationId: z.string().uuid().toLowerCase().optional(),
});
