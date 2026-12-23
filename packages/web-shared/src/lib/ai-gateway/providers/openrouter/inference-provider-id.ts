import { DIRECT_BYOK_PROVIDER_IDS } from '@kilocode/worker-utils/direct-byok-model';
import * as z from 'zod';
import { ByokPrivateProviderIdSchema, type ByokPrivateProviderId } from '@kilocode/db/schema-types';
// The canonical provider-slug rule lives in app-shared so the mobile editor and
// every web read path compare with the same rule.
import { normalizeInferenceProviderId as normalizeInferenceProviderIdFromAppShared } from '@kilocode/app-shared/organizations/model-access-providers';

// To sync the provider lists in this file with the live OpenRouter and Vercel AI Gateway
// catalogs, follow the inference-provider-sync skill (.kilo/skills/inference-provider-sync).
export const OpenRouterInferenceProviderIdSchema = z.enum([
  'aion-labs',
  'akashml',
  'alibaba',
  'amazon-bedrock',
  'ambient',
  'antdigital',
  'anthropic',
  'azure',
  'baidu',
  'baseten',
  'cerebras',
  'chutes',
  'claude-on-aws',
  'cloudflare',
  'cohere',
  'coreweave',
  'crusoe',
  'darkbloom',
  'decart',
  'deepinfra',
  'deepseek',
  'digitalocean',
  'doubleword',
  'featherless',
  'fireworks',
  'friendli',
  'google-ai-studio',
  'google-vertex',
  'groq',
  'inceptron',
  'inferact-vllm',
  'inference-net',
  'io-net',
  'ionstream',
  'kt',
  'liquid',
  'makora',
  // Not an OpenRouter provider: served by Vercel AI Gateway.
  'meituan',
  'meta',
  'minimax',
  'mistral',
  'modal',
  'modelrun',
  'moonshotai',
  'morph',
  'near-ai',
  'nebius',
  'nex-agi',
  'nextbit',
  // Not an OpenRouter provider at the moment: served by Vercel AI Gateway.
  'novita',
  'nvidia',
  'open-inference',
  'openai',
  'parasail',
  'pareto-inference',
  'particle-ai',
  'pearl-research',
  'perceptron',
  'perplexity',
  'primalabs',
  'primeintellect',
  'recursive',
  // Not an OpenRouter provider: only Vercel AI Gateway serves reflection/beam-free.
  // OpenRouter offers Beam only as a paid model through third-party providers.
  'reflection',
  'reka',
  'relace',
  'river',
  'sail-research',
  'sakana',
  'sambanova',
  'scaledown',
  'seed',
  'siliconflow',
  'stealth',
  'stepfun',
  'streamlake',
  'tencent',
  'tenstorrent',
  'together',
  // Not an OpenRouter provider at the moment: served by Vercel AI Gateway as typesafe-ai.
  'typesafe',
  'upstage',
  'venice',
  'wafer',
  'xai',
  'xiaomi',
  'z-ai',
]);

export const VercelUserByokInferenceProviderIdSchema = z.enum([
  'anthropic',
  'azure',
  'bedrock',
  'cohere',
  'deepseek',
  'fireworks',
  'google', // Google AI Studio
  'openai',
  'minimax',
  'mistral',
  'moonshotai',
  'nebius',
  'novita',
  'vertex',
  'xai',
  'xiaomi',
  'zai',
]);

export type VercelUserByokInferenceProviderId = z.infer<
  typeof VercelUserByokInferenceProviderIdSchema
>;

export const DirectUserByokInferenceProviderIdSchema = z.enum(DIRECT_BYOK_PROVIDER_IDS);

export type DirectUserByokInferenceProviderId = z.infer<
  typeof DirectUserByokInferenceProviderIdSchema
>;

/**
 * Keys for a whole gateway rather than one inference provider. They serve the
 * regular catalog IDs. Enum order is the default, subject to the owner's
 * explicit priorities in `byok/route-order.ts`.
 */
export const GatewayUserByokProviderIdSchema = z.enum(['vercel-ai-gateway', 'openrouter']);

export type GatewayUserByokProviderId = z.infer<typeof GatewayUserByokProviderIdSchema>;

export function isGatewayUserByokProviderId(
  providerId: string
): providerId is GatewayUserByokProviderId {
  return GatewayUserByokProviderIdSchema.safeParse(providerId).success;
}

/** An organization's own private provider (`ByokPrivateProviderDefinition`) under its random provider id. */
export { ByokPrivateProviderIdSchema, type ByokPrivateProviderId };

export const UserByokProviderIdSchema = VercelUserByokInferenceProviderIdSchema.or(
  DirectUserByokInferenceProviderIdSchema
)
  .or(GatewayUserByokProviderIdSchema)
  .or(ByokPrivateProviderIdSchema);

export type UserByokProviderId = z.infer<typeof UserByokProviderIdSchema>;

export const UserByokTestModels = {
  [VercelUserByokInferenceProviderIdSchema.enum.anthropic]: 'anthropic/claude-haiku-4.5',
  [VercelUserByokInferenceProviderIdSchema.enum.azure]: 'openai/gpt-5.4-nano',
  [VercelUserByokInferenceProviderIdSchema.enum.bedrock]: 'anthropic/claude-haiku-4.5',
  [VercelUserByokInferenceProviderIdSchema.enum.cohere]: 'cohere/command-a',
  [VercelUserByokInferenceProviderIdSchema.enum.deepseek]: 'deepseek/deepseek-v4.1-flash',
  [VercelUserByokInferenceProviderIdSchema.enum.fireworks]: 'zai/glm-5.3-flash',
  [VercelUserByokInferenceProviderIdSchema.enum.moonshotai]: 'moonshotai/kimi-k2.6',
  [VercelUserByokInferenceProviderIdSchema.enum.nebius]: 'openai/gpt-oss-120b',
  [VercelUserByokInferenceProviderIdSchema.enum.novita]: 'zai/glm-5.3-flash',
  [VercelUserByokInferenceProviderIdSchema.enum.google]: 'google/gemini-3.5-flash-lite',
  [VercelUserByokInferenceProviderIdSchema.enum.minimax]: 'minimax/minimax-m3.1-flash',
  [VercelUserByokInferenceProviderIdSchema.enum.mistral]: 'mistral/mistral-medium-3.5',
  [VercelUserByokInferenceProviderIdSchema.enum.openai]: 'openai/gpt-5.4-nano',
  [VercelUserByokInferenceProviderIdSchema.enum.vertex]: 'google/gemini-3.5-flash-lite',
  [VercelUserByokInferenceProviderIdSchema.enum.xai]: 'spacexai/grok-4.7',
  [VercelUserByokInferenceProviderIdSchema.enum.xiaomi]: 'xiaomi/mimo-v2.6-flash',
  [VercelUserByokInferenceProviderIdSchema.enum.zai]: 'zai/glm-4.7-flash',
  [DirectUserByokInferenceProviderIdSchema.enum['alibaba-token-plan']]: 'qwen3.8-flash',
  [DirectUserByokInferenceProviderIdSchema.enum['byteplus-coding']]: 'dola-seed-2.0-lite',
  [DirectUserByokInferenceProviderIdSchema.enum['chutes-byok']]: 'google/gemma-4-26B-A4B-it-TEE',
  [DirectUserByokInferenceProviderIdSchema.enum.edenai]: 'openai/gpt-5.6-luna',
  [DirectUserByokInferenceProviderIdSchema.enum['kimi-coding']]: 'kimi-for-coding',
  [DirectUserByokInferenceProviderIdSchema.enum['inceptron-byok']]: 'moonshotai/Kimi-K2.6',
  [DirectUserByokInferenceProviderIdSchema.enum['morph-byok']]: 'morph-qwen4-35b-a3b',
  [DirectUserByokInferenceProviderIdSchema.enum.neuralwatt]: 'qwen3.6-35b',
  [DirectUserByokInferenceProviderIdSchema.enum['nvidia-byok']]:
    'nvidia/nemotron-3.5-lightning-30b-a3b',
  [DirectUserByokInferenceProviderIdSchema.enum['orcarouter']]: 'google/gemini-3.6-flash',
  [DirectUserByokInferenceProviderIdSchema.enum['synthetic']]: 'hf:zai-org/GLM-5.3-Flash',
  [DirectUserByokInferenceProviderIdSchema.enum['ollama-cloud']]: 'gemma4:31b',
  [DirectUserByokInferenceProviderIdSchema.enum['opencode-go']]: 'qwen3.7-plus',
  [DirectUserByokInferenceProviderIdSchema.enum['xiaomi-token-plan-ams']]: 'mimo-v2.6-flash',
  [DirectUserByokInferenceProviderIdSchema.enum['xiaomi-token-plan-sgp']]: 'mimo-v2.6-flash',
  [DirectUserByokInferenceProviderIdSchema.enum['zai-coding']]: 'glm-5.3-flash',
  [GatewayUserByokProviderIdSchema.enum['vercel-ai-gateway']]: 'openai/gpt-5.4-nano',
  [GatewayUserByokProviderIdSchema.enum.openrouter]: 'openai/gpt-5.4-nano',
} satisfies Record<Exclude<UserByokProviderId, ByokPrivateProviderId>, string>;

// This is a registry of provider IDs referenced explicitly in our mappings, not
// an exhaustive schema for the open-ended provider IDs returned by Vercel.
export const VercelNonUserByokInferenceProviderIdSchema = z.enum([
  'alibaba',
  'assemblyai',
  'baseten',
  'bfl',
  'boundless',
  'bytedance',
  'callstack',
  'cerebras',
  'claudeaws',
  'crusoe',
  'deepinfra',
  'digitalocean',
  'elevenlabs',
  'elorian',
  'fish-audio',
  'friendli',
  'groq',
  'heygen',
  'humansand',
  'inference-net',
  'interfaze',
  'klingai',
  'liquid',
  'meituan',
  'meta',
  'mixedbread',
  'modaic',
  'modal',
  'morph',
  'nace-ai',
  'nvidia',
  'parallel',
  'parasail',
  'pareto',
  'particle',
  'perplexity',
  'piris',
  'prodia',
  'quiverai',
  'recraft',
  'recursive',
  'reflection',
  'relace',
  'runinfra',
  'runware',
  'sail-research',
  'sakana',
  'scaledown',
  'scx-ai',
  'stealth',
  'stepfun',
  'streamlake',
  'subconscious',
  'subquadratic',
  'telnyx',
  'tencent',
  'thinkingmachines',
  'togetherai',
  'topaz',
  'typesafe-ai',
  'vertexAnthropic',
  'voyage',
  'wafer',
]);

export const VercelInferenceProviderIdSchema = VercelUserByokInferenceProviderIdSchema.or(
  VercelNonUserByokInferenceProviderIdSchema
);

export type OpenRouterInferenceProviderId = z.infer<typeof OpenRouterInferenceProviderIdSchema>;

export type VercelInferenceProviderId = z.infer<typeof VercelInferenceProviderIdSchema>;

const openRouterToVercelInferenceProviderMapping = {
  [OpenRouterInferenceProviderIdSchema.enum['amazon-bedrock']]:
    VercelUserByokInferenceProviderIdSchema.enum.bedrock,
  [OpenRouterInferenceProviderIdSchema.enum['claude-on-aws']]:
    VercelNonUserByokInferenceProviderIdSchema.enum.claudeaws,
  [OpenRouterInferenceProviderIdSchema.enum['google-ai-studio']]:
    VercelUserByokInferenceProviderIdSchema.enum.google,
  [OpenRouterInferenceProviderIdSchema.enum['google-vertex']]:
    VercelUserByokInferenceProviderIdSchema.enum.vertex,
  [OpenRouterInferenceProviderIdSchema.enum['pareto-inference']]:
    VercelNonUserByokInferenceProviderIdSchema.enum.pareto,
  [OpenRouterInferenceProviderIdSchema.enum['particle-ai']]:
    VercelNonUserByokInferenceProviderIdSchema.enum.particle,
  [OpenRouterInferenceProviderIdSchema.enum.seed]:
    VercelNonUserByokInferenceProviderIdSchema.enum.bytedance,
  [OpenRouterInferenceProviderIdSchema.enum['z-ai']]:
    VercelUserByokInferenceProviderIdSchema.enum.zai,
  [OpenRouterInferenceProviderIdSchema.enum.together]:
    VercelNonUserByokInferenceProviderIdSchema.enum.togetherai,
  [OpenRouterInferenceProviderIdSchema.enum.typesafe]:
    VercelNonUserByokInferenceProviderIdSchema.enum['typesafe-ai'],
} satisfies Partial<Record<OpenRouterInferenceProviderId, VercelInferenceProviderId>>;

const vercelInferenceProviderIdByOpenRouterId = new Map<string, VercelInferenceProviderId>(
  Object.entries(openRouterToVercelInferenceProviderMapping)
);

// The rule itself lives in app-shared; this wrapper keeps the `undefined`
// overload that callers pass an optional provider tag through.
export function normalizeInferenceProviderId(providerId: string): string;
export function normalizeInferenceProviderId(providerId: string | undefined): string | undefined;
export function normalizeInferenceProviderId(providerId: string | undefined) {
  if (!providerId) return providerId;
  return normalizeInferenceProviderIdFromAppShared(providerId);
}

/**
 * The canonical form of an allow list of provider slugs: each entry trimmed and
 * through `normalizeInferenceProviderId`, entries that name no provider dropped,
 * and the first occurrence of a slug kept. Writers store this form and every
 * comparison against catalog slugs builds its set from it, so one stored value
 * means the same provider whatever wrote it.
 */
export { normalizeInferenceProviderIds } from '@kilocode/app-shared/organizations/model-access-providers';

export function normalizeProviderPreferenceId(providerId: string): string {
  const normalized = normalizeInferenceProviderId(providerId);
  if (!normalized) return '';
  if (
    normalized === VercelNonUserByokInferenceProviderIdSchema.enum.vertexAnthropic.toLowerCase()
  ) {
    return VercelUserByokInferenceProviderIdSchema.enum.vertex;
  }
  return normalizeVercelInferenceProviderIdForRouting(
    vercelInferenceProviderIdByOpenRouterId.get(normalized) ?? normalized
  );
}

/**
 * Canonical provider ids named by an `only` list. An absent or empty list (including entries that
 * name no provider) means no only-restriction.
 */
export function providerOnlyIds(only: readonly string[] | undefined): string[] | undefined {
  const canonical = (only ?? []).map(normalizeProviderPreferenceId).filter(id => id !== '');
  return canonical.length > 0 ? canonical : undefined;
}

/**
 * Provider ids `ignore` excludes at provider level. Entries containing `/` are endpoint tags and
 * leave the provider's other endpoints eligible.
 */
export function providerIgnoreIds(ignore: readonly string[] | undefined): string[] {
  return (ignore ?? [])
    .filter(providerId => !providerId.includes('/'))
    .map(normalizeProviderPreferenceId)
    .filter(id => id !== '');
}

/** Whether the provider-level `only`/`ignore` settings admit `providerId`. */
export function providerPreferenceAllows(
  providerId: string,
  provider: { only?: readonly string[]; ignore?: readonly string[] } | undefined
): boolean {
  if (!provider) return true;
  const canonical = normalizeProviderPreferenceId(providerId);
  if (!canonical) return true;
  const only = providerOnlyIds(provider.only);
  if (only && !only.includes(canonical)) return false;
  return !providerIgnoreIds(provider.ignore).includes(canonical);
}

/** Whether the settings restrict providers at provider level (endpoint ignores do not). */
export function hasProviderPreferenceRestriction(
  provider: { only?: readonly string[]; ignore?: readonly string[] } | undefined
): boolean {
  return Boolean(
    provider &&
    (providerOnlyIds(provider.only) !== undefined || providerIgnoreIds(provider.ignore).length > 0)
  );
}

export function openRouterToVercelInferenceProviderId(providerId: string): string {
  return normalizeProviderPreferenceId(providerId);
}

/**
 * The Vercel providers the request's own `provider.ignore` names. Kilo's provider preferences are
 * added to the request later and never apply to the caller's keys.
 */
export function getRequestIgnoredVercelProviderIds(
  provider: { ignore?: string[] } | undefined
): ReadonlySet<string> {
  return new Set(providerIgnoreIds(provider?.ignore));
}

const providerPolicyVercelProviderIds: ReadonlySet<string> = new Set(
  OpenRouterInferenceProviderIdSchema.options.map(openRouterToVercelInferenceProviderId)
);

/**
 * Whether the organization provider allow-list admits a provider key sent through Vercel.
 * `allowedProviders` holds the OpenRouter provider slugs the policy allows for the model, or is
 * undefined when the policy does not restrict providers. A key whose provider has no OpenRouter
 * slug cannot be named on the provider policy screen, so the allow-list does not apply to it.
 * Gateway keys are not affected, and catalog-mode direct BYOK keys are decided per provider
 * instead (see `isModelAllowedForProviderKey`).
 */
export function isVercelUserByokProviderAllowed(
  providerId: string,
  allowedProviders: ReadonlySet<string> | undefined
): boolean {
  if (!allowedProviders) return true;
  const vercelProviderId = VercelUserByokInferenceProviderIdSchema.safeParse(providerId).data;
  if (!vercelProviderId) return true;
  const canonicalProviderId = normalizeProviderPreferenceId(vercelProviderId);
  if (!providerPolicyVercelProviderIds.has(canonicalProviderId)) return true;
  for (const provider of allowedProviders) {
    if (normalizeProviderPreferenceId(provider) === canonicalProviderId) return true;
  }
  return false;
}

/**
 * `isVercelUserByokProviderAllowed` against an allow-list already normalized by
 * `normalizeAllowedVercelProviders`, so a catalog pass pays for the slug normalization once.
 */
export function isVercelUserByokProviderAllowedInNormalizedSet(
  providerId: string,
  normalizedAllowedProviders: ReadonlySet<string> | undefined
): boolean {
  if (!normalizedAllowedProviders) return true;
  const vercelProviderId = VercelUserByokInferenceProviderIdSchema.safeParse(providerId).data;
  if (!vercelProviderId) return true;
  const canonicalProviderId = normalizeProviderPreferenceId(vercelProviderId);
  if (!providerPolicyVercelProviderIds.has(canonicalProviderId)) return true;
  return normalizedAllowedProviders.has(canonicalProviderId);
}

export function getVercelUserByokProviderIdForEndpoint(
  providerId: string | undefined
): VercelUserByokInferenceProviderId | undefined {
  return VercelUserByokInferenceProviderIdSchema.safeParse(
    normalizeVercelInferenceProviderIdForRouting(providerId)
  ).data;
}

export function normalizeVercelInferenceProviderIdForRouting(providerId: string): string;
export function normalizeVercelInferenceProviderIdForRouting(
  providerId: string | undefined
): string | undefined;
export function normalizeVercelInferenceProviderIdForRouting(providerId: string | undefined) {
  return providerId?.toLowerCase() ===
    VercelNonUserByokInferenceProviderIdSchema.enum.vertexAnthropic.toLowerCase()
    ? VercelUserByokInferenceProviderIdSchema.enum.vertex
    : providerId;
}

// The credential shapes live in app-shared so the mobile key form validates a
// credential with exactly the rule this file's callers apply. They are
// re-exported here because every existing web import reads them from this path.
export {
  AwsCredentialsSchema,
  BedrockCredentialsSchema,
  AzureCredentialsSchema,
  VertexCredentialsSchema,
  type BedrockCredentials,
  type AzureCredentials,
  type VertexCredentials,
} from '@kilocode/app-shared/byok-credentials';
