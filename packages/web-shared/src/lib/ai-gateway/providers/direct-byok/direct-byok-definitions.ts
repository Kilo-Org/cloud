import type { DirectByokProviderMetaId } from './direct-byok-meta';
import type { DirectByokModelSyncConfig, StaticDirectByokProvider } from './types';
import alibabaTokenPlan from './alibaba-token-plan';
import byteplusCoding from './byteplus-coding';
import chutesByok from './chutes-byok';
import edenai from './edenai';
import inceptronByok from './inceptron-byok';
import kimiCoding from './kimi-coding';
import morph from './morph';
import neuralwatt from './neuralwatt';
import nvidiaByok from './nvidia-byok';
import ollamaCloud from './ollama-cloud';
import openCodeGo from './opencode-go';
import orcarouter from './orcarouter';
import synthetic from './synthetic';
import xiaomiTokenPlanAms from './xiaomi-token-plan-ams';
import xiaomiTokenPlanSgp from './xiaomi-token-plan-sgp';
import zaiCoding from './zai-coding';

export type { DirectByokModelSyncConfig } from './types';

/** Fails to compile with the offending type when `T` is not `never`. */
export type AssertNever<T extends never> = T;

type DirectByokRegistryEntry = {
  provider: StaticDirectByokProvider;
  modelSync: DirectByokModelSyncConfig;
};

/**
 * Every direct BYOK provider paired with how its model list is produced and synced. Keying by
 * `DirectByokProviderMetaId` makes a provider without a model-sync declaration a compile error.
 */
export const DIRECT_BYOK_REGISTRY = {
  'alibaba-token-plan': {
    provider: alibabaTokenPlan,
    modelSync: { source: 'models-dev' },
  },
  'byteplus-coding': {
    provider: byteplusCoding,
    modelSync: { source: 'static' },
  },
  'chutes-byok': {
    provider: chutesByok,
    modelSync: { source: 'openai-compatible' },
  },
  edenai: {
    provider: edenai,
    modelSync: { source: 'models-dev', fetchAvailableModels: true },
  },
  'inceptron-byok': {
    provider: inceptronByok,
    modelSync: { source: 'openai-compatible' },
  },
  'kimi-coding': {
    provider: kimiCoding,
    modelSync: { source: 'static' },
  },
  'morph-byok': {
    provider: morph,
    modelSync: {
      source: 'openai-compatible',
      modelsUrl: 'https://www.morphllm.com/api/models/json',
    },
  },
  neuralwatt: {
    provider: neuralwatt,
    modelSync: { source: 'openai-compatible' },
  },
  'nvidia-byok': {
    provider: nvidiaByok,
    modelSync: { source: 'models-dev', fetchAvailableModels: true },
  },
  'ollama-cloud': {
    provider: ollamaCloud,
    modelSync: { source: 'models-dev', fetchAvailableModels: true },
  },
  'opencode-go': {
    provider: openCodeGo,
    modelSync: { source: 'models-dev', fetchAvailableModels: true },
  },
  orcarouter: {
    provider: orcarouter,
    modelSync: { source: 'openai-compatible' },
  },
  synthetic: {
    provider: synthetic,
    modelSync: { source: 'openai-compatible' },
  },
  'xiaomi-token-plan-ams': {
    provider: xiaomiTokenPlanAms,
    modelSync: { source: 'models-dev' },
  },
  'xiaomi-token-plan-sgp': {
    provider: xiaomiTokenPlanSgp,
    modelSync: { source: 'models-dev' },
  },
  'zai-coding': {
    provider: zaiCoding,
    modelSync: { source: 'models-dev' },
  },
} as const satisfies Record<DirectByokProviderMetaId, DirectByokRegistryEntry>;

/** Named alias for consumers that iterate the registry. */
export const directByokRegistry = DIRECT_BYOK_REGISTRY;

/**
 * The model-list URL of a synced provider: its explicit override, or `${apiUrl}/models` derived
 * from the provider definition when the provider publishes its list at the standard path.
 */
export function resolveDirectByokModelsUrl(
  provider: Pick<StaticDirectByokProvider, 'apiUrl'>,
  modelSync: Exclude<DirectByokModelSyncConfig, { source: 'static' }>
): string {
  return modelSync.modelsUrl ?? `${provider.apiUrl}/models`;
}

/**
 * The provider list as one widened list, in registry order, for lookups and iterations. It is also
 * this module's default export, so both specifiers carry one value and one type.
 */
export const directByokProviderList: ReadonlyArray<StaticDirectByokProvider> = Object.values(
  directByokRegistry
).map(entry => entry.provider);

/** A provider the shared metadata names without a definition; such a provider cannot be used. */
type UndefinedDirectByokProviderId = Exclude<
  DirectByokProviderMetaId,
  (typeof DIRECT_BYOK_REGISTRY)[DirectByokProviderMetaId]['provider']['id']
>;

export type EveryDirectByokProviderHasDefinition = AssertNever<UndefinedDirectByokProviderId>;

export default directByokProviderList;
