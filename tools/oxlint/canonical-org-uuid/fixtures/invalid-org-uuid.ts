import * as z from 'zod';

export const OrganizationIdSchema = z.uuid(); // reported
export const FooOrgIdSchema = z.string().uuid(); // reported
export const organizationIdSchema = z.uuid().optional(); // reported

export const scopeInput = z.object({ organizationId: z.uuid().optional() }); // reported
export const strictScopeInput = z.strictObject({
  organizationId: z.uuid().nullable(), // reported
});
export const orgIdInput = z.object({ orgId: z.string().uuid() }); // reported
export const parentInput = z.object({
  parentOrganizationId: z.string().uuid().nullable(), // reported
});
export const targetInput = z.object({ targetOrganizationId: z.uuid() }); // reported
export const quotedKeyInput = z.object({ organizationIds: z.array(z.uuid()) }); // reported
export const stringArrayInput = z.object({
  organizationIds: z.array(z.string().uuid()).min(1), // reported
});
export const methodArrayInput = z.object({ organizationIds: z.uuid().array() }); // reported
export const pipedInput = z.object({
  organizationId: z.string().pipe(z.uuid()), // reported
});
export const nonLowercaseTransformInput = z.object({
  organizationId: z.uuid().transform(value => value.trim()), // reported
});

const rawOrganizationUuid = z.uuid();
export const referencedInput = z.object({
  organizationId: rawOrganizationUuid.optional(), // reported
});
export const OrganizationIdsSchema = z.array(z.uuid()); // reported
export const orgIdsSchema = z.array(z.string().uuid()); // reported
