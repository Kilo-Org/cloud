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

export const pluralArray = procedure.input(
  z.object({
    organizationIds: z.array(z.uuid()).min(1).max(10), // reported
    enabledOrganizationIds: z.array(z.string().uuid()), // reported
  })
);

export const nestedArrayChain = procedure.input(
  z.object({
    allocations: z
      .array(
        z.object({
          childOrganizationId: z.uuid(), // reported
        })
      )
      .min(1)
      .max(200)
      .refine(() => true),
  })
);

const RawIdentityShape = {
  organizationId: z.uuid(), // reported
};

export const spreadShape = procedure.input(
  z.object({
    ...RawIdentityShape,
    environmentId: z.uuid(),
  })
);

const RawShapeHolder = {
  organizationId: z.string().uuid().optional(), // reported
};

export const objectIdentifierShape = procedure.input(z.object(RawShapeHolder));

const WrappedSourceSchema = z.object({
  organizationId: z.uuid(), // reported
});

export const wrappedShapeArgument = procedure.input(z.object(WrappedSourceSchema.shape));

function helperWithExtra<T extends object>(extra: T) {
  return z.object({ ...extra });
}

export const helperInput = procedure.input(
  helperWithExtra({
    organizationId: z.uuid(), // reported
  })
);

const HelperIdentityShape = {
  organizationId: z.uuid(), // reported
};

function helperDiscriminated<T extends object>(extra: T) {
  return z.discriminatedUnion('platform', [
    z.object({
      platform: z.literal('gitlab'),
      ...HelperIdentityShape,
      ...extra,
    }),
  ]);
}

export const discriminatedHelper = procedure.input(helperDiscriminated({}));

export const uppercaseTransform = procedure.input(
  z.object({
    organizationId: z.uuid().transform(value => value.toUpperCase()), // reported
  })
);

export const noopTransform = procedure.input(
  z.object({
    organizationId: z.uuid().transform(value => value), // reported
  })
);

export const rawPipe = procedure.input(
  z.object({
    organizationId: z.uuid().pipe(z.uuid()), // reported
  })
);

const toUpper = (value: string) => value.toUpperCase();

export const uppercaseTransformAfterLowercase = procedure.input(
  z.object({
    organizationId: z.uuid().toLowerCase().transform(toUpper), // reported
  })
);

const ScopedInputSchema = z.object({
  organizationId: z.uuid(), // reported
});

function shadowingHandler() {
  const ScopedInputSchema = z.object({ organizationId: z.uuid().toLowerCase() });
  return ScopedInputSchema;
}

export const lexicallyScoped = procedure.input(ScopedInputSchema);
export const shadowingReference = shadowingHandler;

function cyclicOuter(value: unknown) {
  return cyclicInner(value);
}

function cyclicInner(value: unknown) {
  return z.object({ organizationId: value }); // reported
}

export const cyclicSameNamedHelper = procedure.input(cyclicOuter(z.uuid()));

function cyclicShapeOuter(shape: any) {
  return cyclicShapeInner(shape);
}

function cyclicShapeInner(shape: any) {
  return z.object(shape);
}

const CyclicShape = {
  organizationId: z.uuid(), // reported
};

export const cyclicShapeHelper = procedure.input(cyclicShapeOuter(CyclicShape));

function rawDefaultParam(id = z.uuid()) {
  return z.object({ organizationId: id }); // reported
}

export const defaultParameterHelper = procedure.input(rawDefaultParam());

function rawDestructuredParam({ organizationId }: { organizationId: any }) {
  return z.object({ organizationId }); // reported
}

export const destructuredParameterHelper = procedure.input(
  rawDestructuredParam({ organizationId: z.uuid() })
);

export const nestedCallbackUppercase = procedure.input(
  z.object({
    organizationIds: z // reported
      .array(z.uuid())
      .transform(ids => ids.map(id => id.toUpperCase())),
  })
);

const upper = (value: string) => value.toUpperCase();

export const helperCallbackUppercase = procedure.input(
  z.object({
    organizationId: z.uuid().transform(value => upper(value)), // reported
  })
);

export const pipeUppercaseDestination = procedure.input(
  z.object({
    organizationId: z // reported
      .uuid()
      .toLowerCase()
      .pipe(z.uuid().transform(v => v.toUpperCase())),
  })
);

function makeRawShape() {
  return { organizationId: z.uuid() }; // reported
}

export const shapeReturningHelper = procedure.input(z.object(makeRawShape()));

function makeRawSpreadShape() {
  return { organizationId: z.uuid() }; // reported
}

export const spreadShapeReturningHelper = procedure.input(
  z.object({ ...makeRawSpreadShape(), environmentId: z.uuid() })
);

function rawIdentityShape<T extends object>(shape: T) {
  return shape;
}

export const identityShapeHelper = procedure.input(
  z.object(rawIdentityShape({ organizationId: z.string().uuid() })) // reported
);
