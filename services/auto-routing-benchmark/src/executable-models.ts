import type { BenchmarkIdentity } from '@kilocode/auto-routing-contracts';
import { KILO_API_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import type * as z from 'zod';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  fetchBenchmarkUserToken,
  invalidateBenchmarkBotTokenCache,
  type BenchmarkBotTokenEnv,
} from './benchmark-token';
import { BenchmarkModelCatalogSchema, catalogModelIsBenchmarkEligible } from './platform-models';
import { currentTraceContext, withTraceRequestInit } from './trace';

// The organization catalog verifies the `kilo-api` audience, so it gets only a `kilo-api`
// token, never the gateway token the CLI container holds.
export async function fetchExecutableBenchmarkModelCatalog(
  env: BenchmarkBotTokenEnv,
  identity: BenchmarkIdentity,
  fetchImpl: typeof fetch = fetch,
  /** A `kilo-api` token the caller already minted, so one queue message mints it once. */
  mintedApiToken?: string,
  ctx?: SecretsExecutionContext
): Promise<z.infer<typeof BenchmarkModelCatalogSchema>> {
  const { benchmarkUserId, benchmarkOrgId } = identity;
  const token =
    mintedApiToken ??
    (await fetchBenchmarkUserToken(
      env,
      benchmarkUserId,
      benchmarkOrgId,
      KILO_API_AUDIENCE,
      fetchImpl,
      ctx
    ));
  const path = `/api/organizations/${encodeURIComponent(benchmarkOrgId)}/models`;
  const response = await fetchImpl(
    new URL(path, env.KILO_CLI_API_URL),
    withTraceRequestInit(
      {
        headers: {
          authorization: `Bearer ${token}`,
          'X-KiloCode-OrganizationId': benchmarkOrgId,
        },
        signal: AbortSignal.timeout(10_000),
        redirect: 'manual',
      },
      currentTraceContext()
    )
  );
  if (!response.ok) {
    if (response.status === 401) invalidateBenchmarkBotTokenCache();
    throw new Error(`benchmark executable model catalog failed: HTTP ${response.status}`);
  }
  const catalog = BenchmarkModelCatalogSchema.parse(await response.json());
  return { data: catalog.data.filter(catalogModelIsBenchmarkEligible) };
}
