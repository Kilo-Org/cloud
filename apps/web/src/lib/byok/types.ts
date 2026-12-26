import { UserByokProviderIdSchema } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import {
  ByokPrivateBedrockEndpointSchema,
  ByokPrivateModelBaseSchema,
  ByokPrivateProviderConnectionSchema,
  ByokPrivateProviderConnectionSchemas,
  ByokPrivateProviderCredentialsSchema,
  ByokPrivateProviderDefinitionSchema,
  ByokPrivateVertexEndpointSchema,
  type ByokPrivateProviderCredentials,
} from '@kilocode/db/schema-types';
import { GatewayChatApiKindSchema } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import { canonicalOrganizationIdSchema } from '@kilocode/app-shared/organizations';
import * as z from 'zod';

// Shared wire constraints for the BYOK procedures.
/** The id of one stored key, carried by every procedure input and the response. */
const BYOKKeyIdSchema = z.string().uuid();
/** The pasted credential of a key that is created or replaced. */
const BYOKApiKeySchema = z.string().min(1);

// Optional organization ID schema - when not provided, uses the authenticated user's ID.
// The id is canonical lowercase: it reaches the KMS as the key's `owner_id` and is compared
// against the row's PostgreSQL-canonical spelling, so another case would bind or look up a
// different owner.
const OptionalOrganizationIdSchema = z.object({
  organizationId: canonicalOrganizationIdSchema.optional(),
});

// API response schema (never includes decrypted key)
export const BYOKApiKeyResponseSchema = z.object({
  id: BYOKKeyIdSchema,
  provider_id: z.string(),
  provider_name: z.string(),
  management_source: z.enum(['user', 'coding_plan']),
  is_enabled: z.boolean(),
  serve_catalog_models: z.boolean(),
  /** The provider maps at least one model to a Kilo catalog id. */
  supports_catalog_mode: z.boolean(),
  /** Organization keys need an owner or admin to change catalog mode. */
  can_change_catalog_mode: z.boolean(),
  created_at: z.string(),
  updated_at: z.string(),
  created_by: z.string(),
  /**
   * The private provider's non-secret configuration, or null for provider keys and for members who
   * may not read it. Private provider keys (`isByokPrivateProviderId`) are named after it in
   * `provider_name`.
   */
  private_provider: ByokPrivateProviderDefinitionSchema.nullable(),
});

export type BYOKApiKeyResponse = z.infer<typeof BYOKApiKeyResponseSchema>;

// Zod schemas for tRPC validation
// Note: organizationId is optional - if provided, enforces org owner/billing access
// If not provided, uses the authenticated user's kilo_user_id
export const CreateBYOKKeyInputSchema = OptionalOrganizationIdSchema.extend({
  provider_id: UserByokProviderIdSchema,
  api_key: BYOKApiKeySchema,
  /** Starts the key in catalog mode. Organization keys need an owner or admin. */
  serve_catalog_models: z.boolean().optional(),
});

export const UpdateBYOKKeyInputSchema = OptionalOrganizationIdSchema.extend({
  id: BYOKKeyIdSchema,
  api_key: BYOKApiKeySchema,
});

export const DeleteBYOKKeyInputSchema = OptionalOrganizationIdSchema.extend({
  id: BYOKKeyIdSchema,
});

export const SetBYOKKeyEnabledInputSchema = OptionalOrganizationIdSchema.extend({
  id: BYOKKeyIdSchema,
  is_enabled: z.boolean(),
});

export const SetBYOKKeyCatalogModeInputSchema = OptionalOrganizationIdSchema.extend({
  id: BYOKKeyIdSchema,
  serve_catalog_models: z.boolean(),
});

/** Every listed key of the scoped owner, highest priority first. */
export const ReorderBYOKKeysInputSchema = OptionalOrganizationIdSchema.extend({
  keyIds: z
    .array(BYOKKeyIdSchema)
    .min(1)
    .max(100)
    .refine(ids => new Set(ids).size === ids.length, 'Key ids must be unique'),
});

// List schema with optional organizationId
export const ListBYOKKeysInputSchema = OptionalOrganizationIdSchema;

const KeyTestModelIdSchema = z.string().min(1).max(200).optional();

export const TestBYOKKeyInputSchema = OptionalOrganizationIdSchema.extend({
  id: BYOKKeyIdSchema,
  /**
   * The model to test with, by its `listModelDetails` id, or its id in the definition of a private
   * provider. When omitted, the provider's default test model, or the private provider's first one.
   */
  modelId: KeyTestModelIdSchema,
});

export const TestUnsavedBYOKKeyInputSchema = OptionalOrganizationIdSchema.extend({
  provider_id: UserByokProviderIdSchema,
  api_key: BYOKApiKeySchema,
  /** The model to test with, by its `listModelDetails` id; the default test model when omitted. */
  modelId: KeyTestModelIdSchema,
});

const OrganizationIdSchema = z.object({
  organizationId: canonicalOrganizationIdSchema,
});

export const CreateByokPrivateProviderInputSchema = OrganizationIdSchema.extend({
  definition: ByokPrivateProviderDefinitionSchema,
  credentials: ByokPrivateProviderCredentialsSchema,
});

/** Omitted credentials keep the stored ones. */
export const UpdateByokPrivateProviderInputSchema = OrganizationIdSchema.extend({
  id: BYOKKeyIdSchema,
  definition: ByokPrivateProviderDefinitionSchema,
  credentials: ByokPrivateProviderCredentialsSchema.optional(),
});

/**
 * Lists the models of `connection` with `credentials`, or with the stored credentials of private
 * provider key `id` when they are omitted.
 */
export const ListByokPrivateProviderModelsInputSchema = OrganizationIdSchema.extend({
  connection: ByokPrivateProviderConnectionSchema,
  credentials: ByokPrivateProviderCredentialsSchema.optional(),
  id: BYOKKeyIdSchema.optional(),
}).refine(input => input.credentials || input.id, 'Enter credentials to import models');

/** A model value an import filled in itself, rather than reading it from the source. */
export const ImportedModelGuessSchema = z.enum([
  'name',
  'context_length',
  'max_completion_tokens',
  'vision',
  'reasoning',
]);

export type ImportedModelGuess = z.infer<typeof ImportedModelGuessSchema>;

/**
 * A model an import proposes. `guessed` lists the values the source did not state, such as a
 * default context window: updating a model the user already has leaves those as they are. It is not
 * part of the saved model. Amazon Bedrock and Google Vertex AI models also name their endpoint.
 */
export const ImportedByokPrivateModelSchema = ByokPrivateModelBaseSchema.extend({
  endpoint: z.union([ByokPrivateBedrockEndpointSchema, ByokPrivateVertexEndpointSchema]).optional(),
  guessed: z.array(ImportedModelGuessSchema).optional(),
});

export type ImportedByokPrivateModel = z.infer<typeof ImportedByokPrivateModelSchema>;

export const ByokModelSchema = z.object({
  id: z.string(),
  name: z.string(),
  costTracking: z.boolean(),
  /** Only ChatGPT has a served-model lookup. Null means the lookup was unavailable. */
  available: z.boolean().nullable().optional(),
  /** Set on models a key test can call. The `default` one is tested when no model is chosen. */
  keyTest: z.enum(['default', 'supported']).optional(),
});
export type ByokModel = z.infer<typeof ByokModelSchema>;

export const ListByokPrivateProviderModelsResponseSchema = z.object({
  models: z.array(ImportedByokPrivateModelSchema),
  /** The list may hold more models than were read: a page limit or a failed later page cut it short. */
  truncated: z.boolean(),
});

export const ListModelsDevProvidersForPrivateProviderInputSchema = OrganizationIdSchema;

/** A models.dev provider that a private provider can be proposed from. */
export const ModelsDevProviderSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  /** The models the proposal would hold. */
  model_count: z.number().int().nonnegative(),
});

export type ModelsDevProviderSummary = z.infer<typeof ModelsDevProviderSummarySchema>;

export const ListModelsDevProvidersForPrivateProviderResponseSchema = z.array(
  ModelsDevProviderSummarySchema
);

export const ProposeByokPrivateProviderFromModelsDevInputSchema = OrganizationIdSchema.extend({
  modelsDevProviderId: z.string().min(1).max(100),
});

const ProposedModelsSchema = z.array(ImportedByokPrivateModelSchema);
const connections = ByokPrivateProviderConnectionSchemas;
const proposedCommon = { name: z.string(), models: ProposedModelsSchema };
/** May hold `${NAME}` templates, or be empty when models.dev does not know the API root. */
const ProposedBaseUrlSchema = z.string();

/**
 * A proposed private provider definition, without the credentials type and the settings models.dev
 * says nothing about. The location values are plain strings, not validated, because the user still
 * has to fill some in: a base URL may hold `${NAME}` templates or be empty, and the Amazon Bedrock
 * region and Google Cloud project are empty.
 */
export const ProposedByokPrivateProviderDefinitionSchema = z.discriminatedUnion('type', [
  connections.standard
    .pick({
      type: true,
      api_kinds: true,
      reasoning_format: true,
      send_max_completion_tokens: true,
    })
    .extend({ ...proposedCommon, base_url: ProposedBaseUrlSchema }),
  connections.bedrock.pick({ type: true }).extend({ ...proposedCommon, region: z.string() }),
  connections.vertex
    .pick({ type: true })
    .extend({ ...proposedCommon, project: z.string(), location: z.string() }),
]);

export type ProposedByokPrivateProviderDefinition = z.infer<
  typeof ProposedByokPrivateProviderDefinitionSchema
>;

/** The credentials a proposed private provider is most likely to need. */
export const ProposedByokPrivateProviderCredentialsTypeSchema = z.enum([
  'api_key',
  'x-api-key',
  'aws_bedrock',
  'service_account',
] as const satisfies readonly ByokPrivateProviderCredentials['type'][]);

export const ByokPrivateProviderModelsDevProposalSchema = z.object({
  definition: ProposedByokPrivateProviderDefinitionSchema,
  /** The suggested type of the credentials, which the user still has to enter. */
  credentials_type: ProposedByokPrivateProviderCredentialsTypeSchema,
  /** The `${NAME}` variables of the base URL, to ask the user for. */
  placeholders: z.array(z.object({ name: z.string() })),
});

export type ByokPrivateProviderModelsDevProposal = z.infer<
  typeof ByokPrivateProviderModelsDevProposalSchema
>;

/**
 * The outcome of testing a stored key. `outcome` is what both current clients
 * render, so a test failure is a value rather than a message the server words
 * for one client.
 *
 * `success` and `message` are legacy: installed app builds predate the union
 * and read only these two fields, so the server keeps sending the sentence
 * those builds already know. They go with the next release train.
 */
export const BYOKKeyTestResultSchema = z.discriminatedUnion('outcome', [
  z.object({
    outcome: z.literal('ok'),
    provider: z.string(),
    model: z.string(),
    success: z.boolean(),
    message: z.string(),
  }),
  z.object({ outcome: z.literal('incomplete'), success: z.boolean(), message: z.string() }),
  z.object({
    outcome: z.literal('unsupported-provider'),
    success: z.boolean(),
    message: z.string(),
  }),
  z.object({ outcome: z.literal('unreadable-key'), success: z.boolean(), message: z.string() }),
  z.object({
    outcome: z.literal('rejected'),
    success: z.boolean(),
    message: z.string(),
  }),
  z.object({
    outcome: z.literal('failed'),
    detail: z.string().optional(),
    success: z.boolean(),
    message: z.string(),
  }),
]);
export type BYOKKeyTestResult = z.infer<typeof BYOKKeyTestResultSchema>;

export const KiloCreditsFallbackSchema = z.object({ enabled: z.boolean() });

export const SetKiloCreditsFallbackInputSchema = OptionalOrganizationIdSchema.extend({
  enabled: z.boolean(),
});

export const PreviewBYOKRoutingInputSchema = OptionalOrganizationIdSchema.extend({
  modelId: z.string().trim().min(1).max(256),
  apiKind: GatewayChatApiKindSchema.default('chat_completions'),
});
