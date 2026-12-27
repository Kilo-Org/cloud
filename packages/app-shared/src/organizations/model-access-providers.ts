/**
 * The canonical form of one inference provider slug: trimmed, cut at the first
 * `/` so a model-shaped entry names its provider, and lowercased. This module
 * is the single source of that rule; the web-shared `inference-provider-id`
 * module re-exports it for the web and gateway paths, so one stored value means
 * the same provider whatever wrote it.
 */
export function normalizeInferenceProviderId(providerId: string): string {
  const trimmed = providerId.trim();
  const slashIndex = trimmed.indexOf('/');
  return (slashIndex >= 0 ? trimmed.slice(0, slashIndex) : trimmed).toLowerCase();
}

/**
 * The canonical form of an allow list of provider slugs: each entry through
 * `normalizeInferenceProviderId`, entries that name no provider dropped, and
 * the first occurrence of a slug kept. Order is preserved.
 */
export function normalizeInferenceProviderIds(providerIds: readonly string[]): string[] {
  const canonical: string[] = [];
  const seen = new Set<string>();
  for (const providerId of providerIds) {
    const normalized = normalizeInferenceProviderId(providerId);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    canonical.push(normalized);
  }
  return canonical;
}

/**
 * Prefix of an organization's own upstream private provider, stored as a BYOK key whose provider
 * id is `private-` plus a random suffix.
 */
export const BYOK_PRIVATE_PROVIDER_ID_PREFIX = 'private-';

export type ByokPrivateProviderId = `${typeof BYOK_PRIVATE_PROVIDER_ID_PREFIX}${string}`;

export const BYOK_PRIVATE_PROVIDER_ID_SUFFIX_CHARACTER_CLASS = 'a-z0-9';
export const BYOK_PRIVATE_PROVIDER_ID_SUFFIX_LENGTH = 10;
export const BYOK_PRIVATE_PROVIDER_ID_SUFFIX_SOURCE = `[${BYOK_PRIVATE_PROVIDER_ID_SUFFIX_CHARACTER_CLASS}]{${BYOK_PRIVATE_PROVIDER_ID_SUFFIX_LENGTH}}`;
const BYOK_PRIVATE_PROVIDER_ID_PATTERN = new RegExp(
  `^${BYOK_PRIVATE_PROVIDER_ID_PREFIX}${BYOK_PRIVATE_PROVIDER_ID_SUFFIX_SOURCE}$`
);

export function isByokPrivateProviderId(value: unknown): value is ByokPrivateProviderId {
  return typeof value === 'string' && BYOK_PRIVATE_PROVIDER_ID_PATTERN.test(value);
}

/**
 * Provider ids whose models route to the user's own API key (direct BYOK) and
 * never bill Kilo credits. A model id is `<providerId>/<model...>` — see
 * `formatDirectByokModelId` in
 * packages/web-shared/src/lib/ai-gateway/providers/direct-byok/index.ts.
 *
 * This is the source of truth: it lives here so Cloudflare Workers and the web
 * app share it; `@kilocode/worker-utils/direct-byok-model` and
 * web-shared derive their direct BYOK schema and display names from it.
 */
export const DIRECT_BYOK_PROVIDER_IDS = [
  'alibaba-token-plan',
  'byteplus-coding',
  'chutes-byok',
  'edenai',
  'kimi-coding',
  'inceptron-byok',
  'morph-byok',
  'neuralwatt',
  'nvidia-byok',
  'ollama-cloud',
  'opencode-go',
  'orcarouter',
  'synthetic',
  'xiaomi-token-plan-ams',
  'xiaomi-token-plan-sgp',
  'zai-coding',
] as const;

export type DirectByokProviderId = (typeof DIRECT_BYOK_PROVIDER_IDS)[number];

const directByokProviderIds: ReadonlySet<string> = new Set(DIRECT_BYOK_PROVIDER_IDS);

/** Whether `modelId` names a direct BYOK provider or an organization's private provider. */
export function isDirectByokModelId(modelId: string | undefined | null): boolean {
  if (!modelId) return false;
  const providerId = modelId.toLowerCase().split('/')[0] ?? '';
  return directByokProviderIds.has(providerId) || isByokPrivateProviderId(providerId);
}
