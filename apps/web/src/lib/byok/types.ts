import { UserByokProviderIdSchema } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import {
  ByokPrivateProviderCredentialsSchema,
  type ByokPrivateProviderCredentials,
  ByokPrivateProviderDefinitionSchema,
  ByokPrivateProviderReasoningFormatSchema,
  ByokPrivateProviderRequestFormatSchema,
  ByokPrivateModelSchema,
  CustomLlmApiKindSchema,
  CustomLlmProviderSchema,
} from '@kilocode/db/schema-types';
import * as z from 'zod';

// Shared wire constraints for the BYOK procedures.
/** The id of one stored key, carried by every procedure input and the response. */
const BYOKKeyIdSchema = z.string().uuid();
/** The pasted credential of a key that is created or replaced. */
const BYOKApiKeySchema = z.string().min(1);

// Optional organization ID schema - when not provided, uses the authenticated user's ID
const OptionalOrganizationIdSchema = z.object({
  organizationId: z.string().uuid().optional(),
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
  /** The key is an organization's own private provider; its `provider_name` is the private provider name. */
  is_private_provider: z.boolean(),
  /** The private provider's non-secret configuration, or null for provider keys. */
  private_provider: ByokPrivateProviderDefinitionSchema.nullable(),
});

export type BYOKApiKeyResponse = z.infer<typeof BYOKApiKeyResponseSchema>;

// Zod schemas for tRPC validation
// Note: organizationId is optional - if provided, enforces org owner/billing access
// If not provided, uses the authenticated user's kilo_user_id
export const CreateBYOKKeyInputSchema = OptionalOrganizationIdSchema.extend({
  provider_id: UserByokProviderIdSchema,
  api_key: BYOKApiKeySchema,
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

export const TestBYOKKeyInputSchema = OptionalOrganizationIdSchema.extend({
  id: BYOKKeyIdSchema,
  /** For private provider keys, the model to test; the first model when omitted. */
  modelId: z.string().min(1).max(200).optional(),
});

const OrganizationIdSchema = z.object({ organizationId: z.string().uuid() });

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

/** Uses `credentials`, or the stored credentials of private provider key `id` when they are omitted. */
export const ListByokPrivateProviderModelsInputSchema = OrganizationIdSchema.extend({
  base_url: ByokPrivateProviderDefinitionSchema.shape.base_url,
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
 * part of the saved model.
 */
export const ImportedByokPrivateModelSchema = ByokPrivateModelSchema.extend({
  guessed: z.array(ImportedModelGuessSchema).optional(),
});

export type ImportedByokPrivateModel = z.infer<typeof ImportedByokPrivateModelSchema>;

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

/**
 * A proposed private provider definition. The base URLs are plain strings, not URLs, because they
 * may hold `${NAME}` templates, or be empty when models.dev does not know the API root, until the
 * user has filled them in.
 */
export const ProposedByokPrivateProviderDefinitionSchema = z.object({
  name: z.string(),
  base_url: z.string(),
  request_format: ByokPrivateProviderRequestFormatSchema.optional(),
  api_kinds: z.array(CustomLlmApiKindSchema).min(1),
  client_provider: CustomLlmProviderSchema,
  reasoning_format: ByokPrivateProviderReasoningFormatSchema,
  models: z.array(ImportedByokPrivateModelSchema.extend({ base_url: z.string().optional() })),
});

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
  /** The `${NAME}` variables of the base URLs, to ask the user for. */
  placeholders: z.array(z.object({ name: z.string(), default_value: z.string().optional() })),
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
    outcome: z.literal('deprecated-provider'),
    success: z.boolean(),
    message: z.string(),
  }),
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

export const PreviewBYOKRoutingInputSchema = OptionalOrganizationIdSchema.extend({
  modelId: z.string().trim().min(1).max(256),
  apiKind: z.enum(['chat_completions', 'responses', 'messages']).default('chat_completions'),
});
