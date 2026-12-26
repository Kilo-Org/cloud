import * as z from 'zod';

const canonicalOrganizationIdSchema = z
  .string()
  .transform(value => value.toLowerCase())
  .pipe(z.uuid());

export const OrganizationIdSchema = z.uuid().toLowerCase();
export const FooOrgIdSchema = z
  .string()
  .uuid()
  .transform(value => value.toLowerCase());
export const organizationIdSchema = canonicalOrganizationIdSchema;

export const directCases = z.object({
  organizationId: z.uuid().toLowerCase().optional(),
  orgId: z.string().uuid().toLowerCase(),
  parentOrganizationId: z.uuid().toLowerCase().nullable(),
  targetOrganizationId: z
    .string()
    .uuid()
    .transform((value: string) => value.trim().toLowerCase()),
  organizationIds: z.array(z.uuid().toLowerCase()),
});

export const pipeCases = z.object({
  organizationId: canonicalOrganizationIdSchema.optional(),
  orgId: z
    .string()
    .transform(value => value.toLowerCase())
    .pipe(z.uuid()),
  organizationIds: z.array(
    z
      .string()
      .transform(value => value.toLowerCase())
      .pipe(z.uuid())
  ),
});

export const localeAndBlockTransformCases = z.object({
  organizationId: z.string().uuid().toLocaleLowerCase(),
  orgId: z
    .string()
    .uuid()
    .transform(value => {
      const normalized = value.trim().toLowerCase();
      return normalized;
    }),
});

export const nonOrganizationUuidFields = z.object({
  sessionId: z.uuid(),
  connectionId: z.string().uuid(),
  userId: z.uuid(),
  otherOrganizationId: z.uuid(),
});

export const nonUuidOrganizationStrings = z.object({
  organizationId: z.string().min(1),
  orgId: z.string(),
  parentOrganizationId: z.string().transform(value => value.trim()),
  targetOrganizationId: z.enum(['primary']),
  organizationIds: z.array(z.string()),
});

export const NonOrganizationSchema = z.uuid();
export const OrganizationIdStringSchema = z.string();
export const OrgIdTransformSchema = z.string().transform(value => value.trim());
export const OrganizationIdsSchema = z.array(z.uuid().toLowerCase());
export const orgIdsSchema = z.array(z.string().uuid().toLowerCase());
