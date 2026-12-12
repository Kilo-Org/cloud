#!/usr/bin/env tsx
// Compares the provider id lists in inference-provider-id.ts with the providers that serve
// models in the live OpenRouter and Vercel AI Gateway catalogs. Read-only: it prints a report
// and changes nothing. See the inference-provider-sync skill for how to act on the report.
import process from 'node:process';

import {
  OpenRouterInferenceProviderIdSchema,
  VercelNonUserByokInferenceProviderIdSchema,
  VercelUserByokInferenceProviderIdSchema,
  openRouterToVercelInferenceProviderId,
} from '../packages/web-shared/src/lib/ai-gateway/providers/openrouter/inference-provider-id';

const OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';
const VERCEL_BASE_URL = 'https://ai-gateway.vercel.sh/v1';
const CONCURRENCY = 16;
const MAX_ATTEMPTS = 4;

type Catalog = {
  modelCount: number;
  failedModels: string[];
  /** Models whose endpoints route returns 404, such as Vercel's `-batch` variants. */
  modelsWithoutEndpoints: string[];
  /** Provider slug -> ids of the models it serves. */
  modelsByProvider: Map<string, Set<string>>;
};

type EndpointsResponse = {
  data?: { endpoints?: Array<{ tag?: string | null; provider_name?: string | null }> };
};

/** The parsed body, or null when the resource does not exist. */
async function fetchJson<T>(url: string): Promise<T | null> {
  for (let attempt = 1; ; attempt++) {
    let response: Response;
    try {
      response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
      if (response.ok) return (await response.json()) as T;
    } catch (error) {
      if (attempt >= MAX_ATTEMPTS) throw error;
      await new Promise(resolve => setTimeout(resolve, 1000 * 2 ** attempt));
      continue;
    }
    if (response.status === 404) return null;
    const retryable = response.status >= 500 || response.status === 429;
    if (!retryable || attempt >= MAX_ATTEMPTS) {
      throw new Error(`${url}: HTTP ${response.status}`);
    }
    await new Promise(resolve => setTimeout(resolve, 1000 * 2 ** attempt));
  }
}

async function mapConcurrent<T>(items: T[], worker: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      while (next < items.length) await worker(items[next++]);
    })
  );
}

async function loadCatalog(
  baseUrl: string,
  providerSlug: (endpoint: { tag?: string | null; provider_name?: string | null }) => string
): Promise<Catalog> {
  const models = await fetchJson<{ data: Array<{ id: string }> }>(`${baseUrl}/models`);
  if (!models) throw new Error(`${baseUrl}/models: HTTP 404`);
  const catalog: Catalog = {
    modelCount: models.data.length,
    failedModels: [],
    modelsWithoutEndpoints: [],
    modelsByProvider: new Map(),
  };
  await mapConcurrent(models.data, async ({ id }) => {
    let response: EndpointsResponse | null;
    try {
      response = await fetchJson<EndpointsResponse>(`${baseUrl}/models/${id}/endpoints`);
    } catch {
      catalog.failedModels.push(id);
      return;
    }
    if (!response) {
      catalog.modelsWithoutEndpoints.push(id);
      return;
    }
    for (const endpoint of response.data?.endpoints ?? []) {
      const slug = providerSlug(endpoint);
      if (!slug) continue;
      const served = catalog.modelsByProvider.get(slug) ?? new Set<string>();
      served.add(id);
      catalog.modelsByProvider.set(slug, served);
    }
  });
  return catalog;
}

/** Model ids without the `:free`-style variant suffix, for comparing the two catalogs. */
function baseModelIds(models: Set<string> | undefined): Set<string> {
  return new Set([...(models ?? [])].map(id => id.replace(/:[^/]*$/, '')));
}

function printList(title: string, lines: string[]): void {
  console.log(`\n${title} (${lines.length})`);
  for (const line of lines.length ? lines : ['(none)']) console.log(`  ${line}`);
}

function describe(catalog: Catalog, slug: string): string {
  const models = [...(catalog.modelsByProvider.get(slug) ?? [])].sort();
  const sample = models.slice(0, 3).join(', ');
  return `${slug}: ${models.length} models${sample ? ` (${sample}${models.length > 3 ? ', ...' : ''})` : ''}`;
}

async function main(): Promise<void> {
  const [openRouter, vercel] = await Promise.all([
    // OpenRouter tags are `<provider>` or `<provider>/<variant>`, such as `deepinfra/fp8`.
    loadCatalog(OPENROUTER_BASE_URL, endpoint => endpoint.tag?.split('/')[0] ?? ''),
    // Vercel slugs are case-sensitive, such as `vertexAnthropic`.
    loadCatalog(VERCEL_BASE_URL, endpoint => endpoint.provider_name ?? ''),
  ]);

  for (const [name, catalog] of [
    ['OpenRouter', openRouter],
    ['Vercel AI Gateway', vercel],
  ] as const) {
    console.log(
      `${name}: ${catalog.modelCount} models (${catalog.modelsWithoutEndpoints.length} without an endpoints route), ${catalog.modelsByProvider.size} providers`
    );
  }
  const failed = [...openRouter.failedModels, ...vercel.failedModels];
  if (failed.length) {
    console.log(
      `\nWARNING: endpoints could not be fetched for ${failed.length} models; rerun before removing ids: ${failed.join(', ')}`
    );
  }

  const openRouterIds = new Set<string>(OpenRouterInferenceProviderIdSchema.options);
  const vercelUserByokIds = new Set<string>(VercelUserByokInferenceProviderIdSchema.options);
  const vercelNonUserByokIds = new Set<string>(VercelNonUserByokInferenceProviderIdSchema.options);
  const vercelIds = new Set([...vercelUserByokIds, ...vercelNonUserByokIds]);
  const openRouterSlugs = [...openRouter.modelsByProvider.keys()].sort();
  const vercelSlugs = [...vercel.modelsByProvider.keys()].sort();

  const openRouterToAdd = openRouterSlugs.filter(slug => !openRouterIds.has(slug));
  const openRouterUnserved = [...openRouterIds].filter(id => !openRouter.modelsByProvider.has(id));
  const vercelToAdd = vercelSlugs.filter(slug => !vercelIds.has(slug));

  printList(
    'OpenRouter providers missing from OpenRouterInferenceProviderIdSchema',
    openRouterToAdd.map(slug => describe(openRouter, slug))
  );
  printList(
    'OpenRouterInferenceProviderIdSchema ids with no OpenRouter endpoints',
    openRouterUnserved.sort().map(id => {
      const vercelId = openRouterToVercelInferenceProviderId(id);
      return vercel.modelsByProvider.has(vercelId)
        ? `${id}: keep, Vercel serves it as ${vercelId}`
        : `${id}: no Vercel endpoints as ${vercelId} either; remove`;
    })
  );
  printList(
    'Vercel providers missing from both Vercel schemas (add to VercelNonUserByokInferenceProviderIdSchema)',
    vercelToAdd.map(slug => describe(vercel, slug))
  );
  printList(
    'VercelNonUserByokInferenceProviderIdSchema ids with no Vercel endpoints (remove)',
    [...vercelNonUserByokIds].filter(id => !vercel.modelsByProvider.has(id)).sort()
  );
  printList(
    'VercelUserByokInferenceProviderIdSchema ids with no Vercel endpoints (report only; do not remove in a sync)',
    [...vercelUserByokIds].filter(id => !vercel.modelsByProvider.has(id)).sort()
  );

  const mappedVercelIds = new Set(
    OpenRouterInferenceProviderIdSchema.options.map(openRouterToVercelInferenceProviderId)
  );
  printList(
    'OpenRouter ids whose Vercel id differs and is not served by Vercel (check the mapping)',
    OpenRouterInferenceProviderIdSchema.options
      .filter(id => openRouter.modelsByProvider.has(id))
      .map(id => [id, openRouterToVercelInferenceProviderId(id)] as const)
      .filter(([id, vercelId]) => id !== vercelId && !vercel.modelsByProvider.has(vercelId))
      .map(([id, vercelId]) => `${id} -> ${vercelId}`)
  );

  // An OpenRouter provider with no same-named Vercel provider may be served by Vercel under
  // another slug, such as pareto-inference and pareto. Suggest pairs that share models.
  const openRouterOnly = openRouterSlugs.filter(
    slug => !vercel.modelsByProvider.has(openRouterToVercelInferenceProviderId(slug))
  );
  const vercelOnly = vercelSlugs.filter(slug => !mappedVercelIds.has(slug));
  const candidates: string[] = [];
  for (const openRouterSlug of openRouterOnly) {
    const openRouterModels = baseModelIds(openRouter.modelsByProvider.get(openRouterSlug));
    for (const vercelSlug of vercelOnly) {
      const vercelModels = baseModelIds(vercel.modelsByProvider.get(vercelSlug));
      const shared = [...openRouterModels].filter(id => vercelModels.has(id));
      const nameMatch =
        openRouterSlug.startsWith(vercelSlug) || vercelSlug.startsWith(openRouterSlug);
      // Many providers serve the same popular open models, so require the two model sets to
      // mostly coincide unless the slugs already look alike.
      const union = new Set([...openRouterModels, ...vercelModels]).size;
      const mostlyShared = shared.length >= 2 && shared.length * 2 >= union;
      if (!nameMatch && !mostlyShared) continue;
      candidates.push(
        `${openRouterSlug} -> ${vercelSlug}: ${shared.length}/${openRouterModels.size} OpenRouter and ${shared.length}/${vercelModels.size} Vercel models shared${shared.length ? ` (${shared.slice(0, 4).join(', ')})` : ''}`
      );
    }
  }
  printList(
    'Possible OpenRouter -> Vercel mappings (confirm the shared models before mapping)',
    candidates
  );
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
