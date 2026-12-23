#!/usr/bin/env tsx
// Compares hardcoded model and provider metadata with the public model catalogs. Read-only: it
// prints a report and changes nothing. See the model-metadata-refresh skill for how to act on it.
import process from 'node:process';

import { KILO_EMBEDDING_MODELS } from '../packages/web-shared/src/lib/ai-gateway/embeddings/kilo-embedding-models';
import {
  DirectUserByokInferenceProviderIdSchema,
  UserByokTestModels,
  VercelUserByokInferenceProviderIdSchema,
} from '../packages/web-shared/src/lib/ai-gateway/providers/openrouter/inference-provider-id';
import { SECURITY_AGENT_MODELS } from '../packages/worker-utils/src/security-agent-config';

type ModelList = { data: Array<{ id: string; expiration_date?: string | null }> };
type Endpoints = { data?: { endpoints?: Array<{ provider_name?: string | null }> } };
type ModelsDevCatalog = Record<string, { models: Record<string, unknown> } | undefined>;

// Providers whose own public model list the direct BYOK sync reads. It decides what users see, so
// it wins over models.dev, which can lag behind.
const PUBLIC_MODEL_LISTS: Record<string, string> = {
  'chutes-byok': 'https://llm.chutes.ai/v1/models',
  edenai: 'https://api.edenai.run/v3/models',
  'inceptron-byok': 'https://api.inceptron.io/v1/models',
  'morph-byok': 'https://www.morphllm.com/api/models/json',
  neuralwatt: 'https://api.neuralwatt.com/v1/models',
  'nvidia-byok': 'https://integrate.api.nvidia.com/v1/models',
  'ollama-cloud': 'https://ollama.com/v1/models',
  'opencode-go': 'https://opencode.ai/zen/go/v1/models',
  orcarouter: 'https://api.orcarouter.ai/v1/models',
  synthetic: 'https://api.synthetic.new/v1/models',
};

// Providers without such a list. The definitions cannot be imported here: they are server-only.
const MODELS_DEV_IDS: Record<string, string> = {
  'alibaba-token-plan': 'alibaba-token-plan',
  'kimi-coding': 'kimi-code-plan-global',
  'xiaomi-token-plan-ams': 'xiaomi-token-plan-ams',
  'xiaomi-token-plan-sgp': 'xiaomi-token-plan-sgp',
  'zai-coding': 'zai-coding-plan',
};

async function fetchJson<T>(url: string): Promise<T> {
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return (await response.json()) as T;
}

async function fetchModelIds(url: string): Promise<Set<string>> {
  return new Set((await fetchJson<ModelList>(url)).data.map(model => model.id));
}

function section(title: string, lines: string[]) {
  console.log(`\n## ${title}`);
  console.log(lines.length > 0 ? lines.map(line => `- ${line}`).join('\n') : 'OK');
}

async function checkVercelTestModels(): Promise<string[]> {
  const results = await Promise.all(
    VercelUserByokInferenceProviderIdSchema.options.map(async providerId => {
      const model = UserByokTestModels[providerId];
      try {
        const { data } = await fetchJson<Endpoints>(
          `https://ai-gateway.vercel.sh/v1/models/${model}/endpoints`
        );
        const served = data?.endpoints?.some(endpoint => endpoint.provider_name === providerId);
        return served ? [] : [`${providerId}: does not serve ${model}`];
      } catch (error) {
        return [`${providerId}: could not check ${model} (${String(error)})`];
      }
    })
  );
  return results.flat();
}

async function checkDirectTestModels(modelsDev: ModelsDevCatalog): Promise<string[]> {
  const results = await Promise.all(
    DirectUserByokInferenceProviderIdSchema.options.map(async providerId => {
      const model = UserByokTestModels[providerId];
      const publicList = PUBLIC_MODEL_LISTS[providerId];
      const modelsDevId = MODELS_DEV_IDS[providerId];
      if (!publicList && !modelsDevId) {
        return [`${providerId}: no public model list, check ${model} by hand`];
      }
      try {
        const modelsDevEntry = modelsDevId ? modelsDev[modelsDevId] : undefined;
        if (!publicList && !modelsDevEntry) {
          return [`${providerId}: models.dev has no ${modelsDevId} entry, update MODELS_DEV_IDS`];
        }
        const listed = publicList
          ? await fetchModelIds(publicList)
          : new Set(Object.keys(modelsDevEntry?.models ?? {}));
        return listed.has(model) ? [] : [`${providerId}: ${model} is not listed`];
      } catch (error) {
        return [`${providerId}: could not check ${model} (${String(error)})`];
      }
    })
  );
  return results.flat();
}

async function main() {
  const [openRouter, embeddings, modelsDev] = await Promise.all([
    fetchJson<ModelList>('https://openrouter.ai/api/v1/models'),
    fetchJson<ModelList>('https://openrouter.ai/api/v1/embeddings/models'),
    fetchJson<ModelsDevCatalog>('https://models.dev/api.json'),
  ]);
  const openRouterIds = new Set(openRouter.data.map(model => model.id));
  const embeddingIds = new Set(embeddings.data.map(model => model.id));
  const knownEmbeddingIds = new Set<string>(KILO_EMBEDDING_MODELS.map(model => model.id));

  section('Vercel BYOK test models', await checkVercelTestModels());
  section('Direct BYOK test models', await checkDirectTestModels(modelsDev));
  section(
    'Embedding models no longer listed',
    [...knownEmbeddingIds].filter(id => !embeddingIds.has(id))
  );
  section(
    'Embedding models without metadata',
    [...embeddingIds].filter(id => !knownEmbeddingIds.has(id))
  );
  section(
    'Embedding models with a retirement date',
    embeddings.data.flatMap(({ id, expiration_date }) =>
      expiration_date ? [`${id}: ${expiration_date}`] : []
    )
  );
  section(
    'Security agent models no longer listed',
    SECURITY_AGENT_MODELS.map(model => model.id).filter(
      id => !id.startsWith('kilo-auto/') && !openRouterIds.has(id)
    )
  );
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
