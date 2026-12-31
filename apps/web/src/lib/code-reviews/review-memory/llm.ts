import { createOpenAICompatible, type OpenAICompatibleProvider } from '@ai-sdk/openai-compatible';
import { generateText, jsonSchema, Output, zodSchema, type LanguageModel } from 'ai';
import * as z from 'zod';

import { getAgentConfigForOwner } from '@/lib/agent-config/db/agent-configs';
import { ensureBotUserForOrg } from '@/lib/bot-users/bot-user-service';
import { DEFAULT_CODE_REVIEW_MODEL } from '@/lib/code-reviews/core/constants';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { FEATURE_HEADER, type FeatureValue } from '@kilocode/web-shared/lib/feature-detection';
import { generateApiToken, TOKEN_EXPIRY } from '@/lib/auth/kilo-token-signing';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import type { User } from '@kilocode/db/schema';
import type { ReviewMemoryPlatform } from '@kilocode/db/schema-types';
import type { ReviewMemoryOwner } from './db';

// These JSON Schema keywords are stripped from the wire schema because Claude rejects
// them at the provider boundary. IMPORTANT: the model therefore never receives these
// constraints, so callers must NOT enforce them in the schema used to validate output
// (e.g. Zod .min()/.max()). Doing so rejects complete, valid responses with
// "No object generated: response did not match schema". Apply length limits in the
// caller's `validate` callback instead (see review-md-integration.ts).
const UNSUPPORTED_WIRE_SCHEMA_KEYWORDS = new Set([
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
  'minLength',
  'maxLength',
  'maxItems',
  'uniqueItems',
  'contains',
  'minContains',
  'maxContains',
  'minProperties',
  'maxProperties',
  'patternProperties',
  'propertyNames',
  'dependencies',
  'dependentRequired',
  'dependentSchemas',
  'unevaluatedProperties',
  'unevaluatedItems',
  'not',
  'if',
  'then',
  'else',
]);

const ReviewMemoryModelConfigSchema = z.object({
  model_slug: z.string().optional(),
});

type GenerateReviewMemoryStructuredOutputInput<OUTPUT> = {
  model: LanguageModel;
  prompt: string;
  maxOutputTokens: number;
  schemaName: string;
  schema: z.ZodType<OUTPUT>;
  wireSchema?: z.ZodType;
  validate: (output: OUTPUT) => OUTPUT;
  abortSignal?: AbortSignal;
};

export async function resolveReviewMemoryActor(owner: ReviewMemoryOwner): Promise<User> {
  if (owner.type === 'org') {
    return await ensureBotUserForOrg(owner.id, 'code-review');
  }

  const user = await findUserById(owner.id);
  if (!user) throw new Error('Review Memory owner user not found');
  return user;
}

export async function resolveReviewMemoryModel(input: {
  owner: ReviewMemoryOwner;
  platform: ReviewMemoryPlatform;
}): Promise<{ modelSlug: string }> {
  const agentConfig = await getAgentConfigForOwner(input.owner, 'code_review', input.platform);
  const parsed = ReviewMemoryModelConfigSchema.safeParse(agentConfig?.config);
  if (!parsed.success) {
    return { modelSlug: DEFAULT_CODE_REVIEW_MODEL };
  }

  return { modelSlug: parsed.data.model_slug || DEFAULT_CODE_REVIEW_MODEL };
}

export async function createReviewMemoryGatewayProvider(input: {
  owner: ReviewMemoryOwner;
  actor: User;
  userAgent: string;
  fetch?: typeof globalThis.fetch;
}): Promise<OpenAICompatibleProvider> {
  const headers: Record<string, string> = {
    'User-Agent': input.userAgent,
    // Must be a value in FEATURE_VALUES or the gateway stores NULL (unattributed usage).
    // 'code-review-memory' is not in the allow-list; reuse the 'code-review' feature.
    [FEATURE_HEADER]: 'code-review' satisfies FeatureValue,
  };
  if (input.owner.type === 'org') {
    headers['X-KiloCode-OrganizationId'] = input.owner.id;
  }

  return createOpenAICompatible({
    name: 'kilo-gateway',
    baseURL: `${APP_URL}/api/openrouter`,
    apiKey: await generateApiToken(
      input.actor,
      { internalApiUse: true },
      { expiresIn: TOKEN_EXPIRY.oneHour }
    ),
    headers,
    fetch: input.fetch,
    supportsStructuredOutputs: true,
    transformRequestBody: args => {
      if (args.response_format?.type !== 'json_schema') return args;
      return {
        ...args,
        provider: {
          ...args.provider,
          require_parameters: true,
        },
      };
    },
  });
}

/**
 * The one place that prepares a review-memory LLM call for an owner: resolve the
 * actor, then the model, then mint a provider from that actor. Callers supply only
 * their own user-agent label.
 */
export async function createReviewMemoryGatewayForOwner(input: {
  owner: ReviewMemoryOwner;
  platform: ReviewMemoryPlatform;
  userAgent: string;
}): Promise<{
  modelSlug: string;
  provider: OpenAICompatibleProvider;
}> {
  const actor = await resolveReviewMemoryActor(input.owner);
  const { modelSlug } = await resolveReviewMemoryModel({
    owner: input.owner,
    platform: input.platform,
  });
  const provider = await createReviewMemoryGatewayProvider({
    owner: input.owner,
    actor,
    userAgent: input.userAgent,
  });
  return { modelSlug, provider };
}

export async function generateReviewMemoryStructuredOutput<OUTPUT>(
  input: GenerateReviewMemoryStructuredOutputInput<OUTPUT>
): Promise<{
  output: OUTPUT;
  tokensIn: number | null;
  tokensOut: number | null;
}> {
  const sourceSchema = zodSchema(input.schema);
  const providerSchema = zodSchema(input.wireSchema ?? input.schema);
  const transformedProviderSchema = structuredClone(await providerSchema.jsonSchema);
  transformReviewMemoryWireSchema(transformedProviderSchema);
  const wireSchema = jsonSchema<OUTPUT>(transformedProviderSchema, {
    validate: sourceSchema.validate,
  });
  const prompt = `${input.prompt}

Output requirements:
- Return only a JSON object matching the schema below.
- Do not include Markdown fences or explanatory text.

JSON Schema:
${JSON.stringify(transformedProviderSchema)}`;

  const result = await generateText({
    model: input.model,
    prompt,
    maxOutputTokens: input.maxOutputTokens,
    output: Output.object({
      schema: wireSchema,
      name: input.schemaName,
    }),
    abortSignal: input.abortSignal,
  });

  return {
    output: input.validate(result.output),
    tokensIn: result.usage.inputTokens ?? null,
    tokensOut: result.usage.outputTokens ?? null,
  };
}

function transformReviewMemoryWireSchema(schema: unknown): void {
  const pending: unknown[] = [schema];

  while (pending.length > 0) {
    const value = pending.pop();
    if (Array.isArray(value)) {
      pending.push(...value);
      continue;
    }
    if (!isRecord(value)) continue;

    if (Array.isArray(value.oneOf)) {
      const existingAnyOf = Array.isArray(value.anyOf) ? value.anyOf : [];
      value.anyOf = [...existingAnyOf, ...value.oneOf];
      delete value.oneOf;
    }
    if ('const' in value) {
      const constValue = value.const;
      delete value.const;
      if (!Array.isArray(value.enum)) {
        value.enum = [constValue];
      }
    }
    if (value.type === 'object') {
      value.additionalProperties = false;
    }

    for (const [key, nestedValue] of Object.entries(value)) {
      if (
        UNSUPPORTED_WIRE_SCHEMA_KEYWORDS.has(key) ||
        (key === 'minItems' && nestedValue !== 0 && nestedValue !== 1)
      ) {
        delete value[key];
        continue;
      }
      pending.push(nestedValue);
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
