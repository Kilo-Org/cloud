declare const z: any;
declare const procedure: any;
declare const OrganizationIdInputSchema: any;
declare const canonicalOrganizationUuidSchema: any;
declare const canonicalOrganizationIdSchema: any;
declare const lowercaseUuidSchema: any;

export const lowercase = procedure.input(
  z.object({
    organizationId: z.uuid().toLowerCase(),
  })
);

export const transformed = procedure.input(
  z.object({
    organization_id: z
      .string()
      .uuid()
      .transform(value => value.toLowerCase()),
  })
);

export const overwritten = procedure.input(
  z.object({
    kilocodeOrganizationId: z.uuid().overwrite(value => value.toLowerCase()),
  })
);

export const piped = procedure.input(
  z.object({
    parentOrganizationId: z.uuid().pipe(canonicalOrganizationIdSchema),
  })
);

export const shared = procedure.input(OrganizationIdInputSchema);
export const shaped = procedure.input(OrganizationIdInputSchema.shape.organizationId);

export const helpers = procedure.input(
  z.object({
    organizationId: canonicalOrganizationUuidSchema.optional(),
    parentOrganizationId: canonicalOrganizationIdSchema,
    targetOrganizationId: lowercaseUuidSchema.nullable(),
  })
);

const CanonicalOrgId = OrganizationIdInputSchema.shape.organizationId;

export const boundCanonical = procedure.input(
  z.object({
    organizationId: CanonicalOrgId,
  })
);

const ValidInputSchema = z.object({
  organizationId: z.uuid().toLowerCase().optional(),
});

export const validVariable = procedure.input(ValidInputSchema);

export const unrelated = procedure.input(
  z.object({
    environmentId: z.uuid(),
    integrationId: z.string().uuid(),
    profileId: z.uuid(),
  })
);

const ResponseSchema = z.object({
  organizationId: z.uuid(),
});

export const output = procedure.output(ResponseSchema);
