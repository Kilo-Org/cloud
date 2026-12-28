import {
  INFERENCE_PROVIDER_NAMES,
  titleCaseProvider,
} from '@kilocode/app-shared/inference-provider-names';
import { isByokPrivateProviderId } from '@kilocode/db/schema-types';
import {
  OpenRouterInferenceProviderIdSchema,
  openRouterToVercelInferenceProviderId,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';

const LEGACY_PROVIDER_ALIASES: Record<string, string> = {
  ai21labs: 'ai21',
  amazonbedrock: 'bedrock',
  blackboxai: 'blackbox',
  claudeaws: 'claudeplatformonaws',
  claudeonaws: 'claudeplatformonaws',
  custom: 'other',
  directbyok: 'other',
  fireworksai: 'fireworks',
  friendliai: 'friendli',
  googleaistudio: 'google',
  longcat: 'meituan',
  martian: 'stealth',
  meituanlongcat: 'meituan',
  novitaai: 'novita',
  particleai: 'particle',
  sakanaai: 'sakana',
  seed: 'bytedance',
  spacexai: 'xai',
  spacexsi: 'xai',
  togetherai: 'together',
  unknown: 'other',
  vertex: 'google',
  vertexanthropic: 'google',
  weightsbiases: 'wandb',
};

function compactProviderKey(provider: string): string {
  return provider.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function buildProviderAliases(): Record<string, string> {
  const aliases: Record<string, string> = { ...LEGACY_PROVIDER_ALIASES };

  for (const openRouterId of OpenRouterInferenceProviderIdSchema.options) {
    const openRouterKey = compactProviderKey(openRouterId);
    const vercelKey = compactProviderKey(openRouterToVercelInferenceProviderId(openRouterId));
    if (openRouterKey === vercelKey) continue;

    const openRouterTarget = aliases[openRouterKey] ?? openRouterKey;
    const vercelTarget = aliases[vercelKey] ?? vercelKey;
    const target =
      openRouterTarget === vercelTarget
        ? openRouterTarget
        : INFERENCE_PROVIDER_NAMES[openRouterTarget]
          ? openRouterTarget
          : INFERENCE_PROVIDER_NAMES[vercelTarget]
            ? vercelTarget
            : openRouterTarget;

    aliases[openRouterKey] = target;
    aliases[vercelKey] = target;
  }

  return aliases;
}

const PROVIDER_ALIASES = buildProviderAliases();

/** Every organization's own private provider, whose stored ids are generated. */
export const PRIVATE_INFERENCE_PROVIDER = 'private';

/** Usage without an inference provider. */
export const UNKNOWN_INFERENCE_PROVIDER = 'unknown';

function buildCanonicalInferenceProviderIds(): Record<string, string> {
  const readableIds = new Map(
    OpenRouterInferenceProviderIdSchema.options.map(id => [compactProviderKey(id), id])
  );
  // An unnamed provider keeps its separators, which its fallback name is made from.
  const idFor = (key: string) =>
    INFERENCE_PROVIDER_NAMES[key] ? key : (readableIds.get(key) ?? key);
  return Object.fromEntries([
    ...[...readableIds.keys(), ...Object.keys(INFERENCE_PROVIDER_NAMES)].map(key => [
      key,
      idFor(key),
    ]),
    ...Object.entries(PROVIDER_ALIASES).map(([alias, key]) => [alias, idFor(key)]),
    [UNKNOWN_INFERENCE_PROVIDER, UNKNOWN_INFERENCE_PROVIDER],
  ]);
}

/**
 * The canonical id of each known inference provider, by its id or alias in lowercase letters and
 * digits. Gateways store different ids for one provider, such as `bedrock` and `amazon-bedrock`.
 */
export const CANONICAL_INFERENCE_PROVIDER_IDS: Readonly<Record<string, string>> =
  buildCanonicalInferenceProviderIds();

/** Usage analytics computes the same id in SQL (`canonicalInferenceProviderSql`). */
export function canonicalInferenceProviderId(provider: string): string {
  if (isByokPrivateProviderId(provider.trim())) return PRIVATE_INFERENCE_PROVIDER;
  const key = compactProviderKey(provider);
  if (Object.hasOwn(CANONICAL_INFERENCE_PROVIDER_IDS, key)) {
    return CANONICAL_INFERENCE_PROVIDER_IDS[key];
  }
  const slug = provider
    .trim()
    .toLowerCase()
    .replace(/[-_\s]+/g, '-');
  return slug || UNKNOWN_INFERENCE_PROVIDER;
}

export type NormalizedPublicInferenceProvider = {
  key: string;
  name: string;
};

export function normalizePublicInferenceProvider(
  provider: string
): NormalizedPublicInferenceProvider {
  const normalizedKey = compactProviderKey(provider);
  const key = PROVIDER_ALIASES[normalizedKey] ?? normalizedKey;

  return { key, name: INFERENCE_PROVIDER_NAMES[key] ?? titleCaseProvider(provider) };
}
