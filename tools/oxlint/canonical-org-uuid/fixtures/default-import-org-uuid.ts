import z from 'zod';

export const OrganizationIdSchema = z.uuid(); // reported
export const OrganizationIdsSchema = z.array(z.uuid()); // reported

export const canonicalOrganizationIdSchema = z.uuid().toLowerCase();
export const canonicalOrganizationIdsSchema = z.array(z.uuid().toLowerCase());
export const nonOrganizationSchema = z.object({ sessionId: z.uuid() });
