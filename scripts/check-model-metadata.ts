#!/usr/bin/env tsx
// Compares hardcoded model metadata with OpenRouter's public catalogs. Read-only: it
// prints a report and changes nothing. See the model-metadata-refresh skill for how to act on it.
import process from 'node:process';

import { KILO_EMBEDDING_MODELS } from '../packages/web-shared/src/lib/ai-gateway/embeddings/kilo-embedding-models';
import { SECURITY_AGENT_MODELS } from '../packages/worker-utils/src/security-agent-config';

type ModelList = { data: Array<{ id: string; expiration_date?: string | null }> };

async function fetchJson<T>(url: string): Promise<T> {
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return (await response.json()) as T;
}

function section(title: string, lines: string[]) {
  console.log(`\n## ${title}`);
  console.log(lines.length > 0 ? lines.map(line => `- ${line}`).join('\n') : 'OK');
}

async function main() {
  const [openRouter, embeddings] = await Promise.all([
    fetchJson<ModelList>('https://openrouter.ai/api/v1/models'),
    fetchJson<ModelList>('https://openrouter.ai/api/v1/embeddings/models'),
  ]);
  const openRouterIds = new Set(openRouter.data.map(model => model.id));
  const embeddingIds = new Set(embeddings.data.map(model => model.id));
  const knownEmbeddingIds = new Set<string>(KILO_EMBEDDING_MODELS.map(model => model.id));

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
