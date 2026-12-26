declare const z: any;
declare const procedure: any;
declare const BaseSchema: any;

export const inline = procedure.input(
  z.object({
    organizationId: z.uuid(), // reported
  })
);

export const extended = procedure.input(
  BaseSchema.extend({
    organization_id: z.string().uuid(), // reported
  })
);

export const intersected = procedure.input(
  z.intersection(
    z.object({ organizationId: z.uuid().optional() }), // reported
    z.object({ environmentId: z.uuid() })
  )
);

export const strict = procedure.input(
  z.strictObject({
    kilocodeOrganizationId: z.uuid().nullable(), // reported
  })
);

export const snake = procedure.input(
  z.object({
    parent_organization_id: z.string().uuid().optional(), // reported
  })
);

export const suffixed = procedure.input(
  z.object({
    targetOrganizationId: z.uuid().describe('target'), // reported
  })
);

export const defaulted = procedure.input(
  z.object({
    organizationId: z.uuid().default('00000000-0000-4000-8000-000000000001'), // reported
  })
);

export const chained = procedure.input(
  z.object({ environmentId: z.uuid() }).and(
    z.object({
      organizationId: z.uuid(), // reported
    })
  )
);

const LegacyInputSchema = z.object({
  organizationId: z.uuid().optional(), // reported
});

export const variable = procedure.input(LegacyInputSchema);

const RawOrganizationId = z.uuid();

export const alias = procedure.input(
  z.object({
    organizationId: RawOrganizationId, // reported
  })
);

const AliasedInputSchema = z.object({
  organizationId: z.string().uuid().nullish(), // reported
});

export const aliasVariable = procedure.input(AliasedInputSchema);
