import {
  DirectUserByokInferenceProviderIdSchema,
  GatewayUserByokProviderIdSchema,
  VercelUserByokInferenceProviderIdSchema,
  type GatewayUserByokProviderId,
  type UserByokProviderId,
  type VercelUserByokInferenceProviderId,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import { DIRECT_BYOK_PROVIDERS_META } from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok/direct-byok-meta';
import {
  OPENAI_CHATGPT_PROVIDER_ID,
  OPENAI_CHATGPT_PROVIDER_NAME,
} from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/provider-id';
import {
  BYOK_PRIVATE_PROVIDER_ID_PREFIX,
  isByokPrivateProviderId,
} from '@kilocode/db/schema-types';

// Exhaustive map of Vercel BYOK providers to their display names. The `satisfies`
// clause forces new entries here whenever a provider is added to
// VercelUserByokInferenceProviderIdSchema. The `openai` entry names the pasted
// API key: the personal BYOK page also renders the "Sign in with ChatGPT"
// connection card, so a bare 'OpenAI' there and here would be two different
// things with one name.
export const VERCEL_BYOK_PROVIDER_NAMES = {
  anthropic: 'Anthropic',
  azure: 'Azure Foundry',
  bedrock: 'AWS Bedrock',
  cohere: 'Cohere',
  deepseek: 'DeepSeek',
  openai: 'OpenAI API key',
  fireworks: 'Fireworks',
  google: 'Google AI Studio',
  minimax: 'MiniMax',
  mistral: 'Mistral AI',
  moonshotai: 'Moonshot AI',
  nebius: 'Nebius Token Factory',
  novita: 'Novita AI',
  vertex: 'Google Vertex AI',
  xai: 'SpaceXSI',
  xiaomi: 'Xiaomi (pay as you go)',
  zai: 'Z.ai (pay as you go)',
} satisfies Record<VercelUserByokInferenceProviderId, string>;

/**
 * One row of a provider picker. The id carries the provider union rather than a
 * bare string, because it is the value a key is created with: the lists are built
 * from the enum itself, so a provider added to the schema appears here without a
 * second edit and an id the create procedure rejects cannot be produced.
 */
export type ByokProviderOption = { readonly id: UserByokProviderId; readonly name: string };

const VERCEL_BYOK_PROVIDERS: readonly ByokProviderOption[] =
  VercelUserByokInferenceProviderIdSchema.options.map(id => ({
    id,
    name: VERCEL_BYOK_PROVIDER_NAMES[id],
  }));

export const DIRECT_BYOK_PROVIDERS_LIST: readonly ByokProviderOption[] =
  DirectUserByokInferenceProviderIdSchema.options.map(id => ({
    id,
    name: DIRECT_BYOK_PROVIDERS_META[id],
  }));

const GATEWAY_BYOK_PROVIDER_NAMES = {
  'vercel-ai-gateway': 'Vercel AI Gateway',
  openrouter: 'OpenRouter',
} satisfies Record<GatewayUserByokProviderId, string>;

const GATEWAY_BYOK_PROVIDERS_LIST: readonly ByokProviderOption[] =
  GatewayUserByokProviderIdSchema.options.map(id => ({
    id,
    name: GATEWAY_BYOK_PROVIDER_NAMES[id],
  }));

export const BYOK_PROVIDERS: readonly ByokProviderOption[] = [
  ...DIRECT_BYOK_PROVIDERS_LIST,
  ...VERCEL_BYOK_PROVIDERS,
  ...GATEWAY_BYOK_PROVIDERS_LIST,
].toSorted((a, b) => a.name.localeCompare(b.name));

/**
 * Keys the table stores that no list offers. Their own surface owns them, or
 * their provider was removed and they serve no request, so they never reach a
 * picker, but a reader who is shown one must still get a name instead of the
 * row's raw id.
 */
const STORED_ONLY_BYOK_PROVIDER_NAMES = new Map<string, string>([
  [OPENAI_CHATGPT_PROVIDER_ID, OPENAI_CHATGPT_PROVIDER_NAME],
  // Vercel AI Gateway no longer offers GMI Cloud, so these keys can only be deleted.
  ['gmicloud', 'GMI Cloud (no longer supported)'],
  // Codestral-only keys served the removed autocomplete endpoint, so these keys can only be deleted.
  ['codestral', 'Codestral (no longer supported)'],
  // Perplexity keys went unused, so the provider was removed and these keys can only be deleted.
  ['perplexity', 'Perplexity (no longer supported)'],
]);

/**
 * The display name of a provider. Private providers are named by their organization, which only the key
 * row knows, so callers that have the row should prefer its name.
 */
export function getByokProviderDisplayName(providerId: string): string {
  const storedOnlyName = STORED_ONLY_BYOK_PROVIDER_NAMES.get(providerId);
  if (storedOnlyName !== undefined) {
    return storedOnlyName;
  }
  if (isByokPrivateProviderId(providerId)) {
    return `Private provider ${providerId.slice(BYOK_PRIVATE_PROVIDER_ID_PREFIX.length)}`;
  }
  const provider = BYOK_PROVIDERS.find(p => p.id === providerId);
  return provider?.name || providerId;
}

/** Some display names already name the credential ("OpenAI API key"), so they keep one "key". */
export function byokKeyLabel(names: string[]): string {
  const providers = names.map(name => name.replace(/\s+key$/i, ''));
  return `${providers.join(', ')} ${names.length === 1 ? 'key' : 'keys'}`;
}
