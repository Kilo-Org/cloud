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

export const canonicalArrays = procedure.input(
  z.object({
    organizationIds: z.array(canonicalOrganizationIdSchema).min(1),
    enabledOrganizationIds: z.array(z.uuid().toLowerCase()),
  })
);

const CanonicalIdentityShape = {
  organizationId: canonicalOrganizationIdSchema.optional(),
};

export const canonicalSpread = procedure.input(
  z.object({
    ...CanonicalIdentityShape,
  })
);

function canonicalRefInput<T extends object>(extra: T) {
  return z.object({ ...extra, organizationId: canonicalOrganizationIdSchema });
}

export const canonicalHelper = procedure.input(canonicalRefInput({}));

const CanonicalShape = {
  organizationId: OrganizationIdInputSchema.shape.organizationId,
};

export const canonicalShapeArgument = procedure.input(z.object(CanonicalShape));

export const pipedLowercaseSchema = procedure.input(
  z.object({
    organizationId: z.string().uuid().pipe(z.string().toLowerCase()),
  })
);

export const pipedAfterLowercase = procedure.input(
  z.object({
    organizationId: z.uuid().toLowerCase().pipe(z.uuid()),
  })
);

export const transformedAfterLowercase = procedure.input(
  z.object({
    organizationId: z
      .uuid()
      .toLowerCase()
      .transform(value => value),
  })
);

const CanonicalScopedInputSchema = z.object({
  organizationId: z.uuid().toLowerCase(),
});

function nestedRawSchema() {
  const CanonicalScopedInputSchema = z.object({ organizationId: z.uuid() });
  return CanonicalScopedInputSchema;
}

export const canonicalLexicalScope = procedure.input(CanonicalScopedInputSchema);
export const nestedRawReference = nestedRawSchema;

function canonicalCyclicOuter(value: unknown) {
  return canonicalCyclicInner(value);
}

function canonicalCyclicInner(value: unknown) {
  return z.object({ organizationId: value });
}

export const canonicalCyclicSameNamedHelper = procedure.input(
  canonicalCyclicOuter(canonicalOrganizationIdSchema)
);

function canonicalDefaultParam(id = canonicalOrganizationIdSchema) {
  return z.object({ organizationId: id });
}

export const canonicalDefaultParameter = procedure.input(canonicalDefaultParam());

function canonicalDestructuredParam({ organizationId }: { organizationId: any }) {
  return z.object({ organizationId });
}

export const canonicalDestructuredParameter = procedure.input(
  canonicalDestructuredParam({ organizationId: canonicalOrganizationIdSchema })
);

export const nestedCallbackLowercase = procedure.input(
  z.object({
    organizationIds: z.array(z.uuid()).transform(ids => ids.map(id => id.toLowerCase())),
  })
);

const lower = (value: string) => value.toLowerCase();

export const helperCallbackLowercase = procedure.input(
  z.object({
    organizationId: z.uuid().transform(value => lower(value)),
  })
);

const CanonicalPipedSchema = z.uuid().toLowerCase().pipe(z.uuid());

export const canonicalPipeDestination = procedure.input(
  z.object({
    organizationId: z.uuid().pipe(CanonicalPipedSchema),
  })
);

function makeCanonicalShape() {
  return { organizationId: canonicalOrganizationIdSchema };
}

export const canonicalShapeReturningHelper = procedure.input(z.object(makeCanonicalShape()));

function identityShape<T extends object>(shape: T) {
  return shape;
}

export const canonicalIdentityShapeHelper = procedure.input(
  z.object(identityShape({ organizationId: canonicalOrganizationIdSchema }))
);
