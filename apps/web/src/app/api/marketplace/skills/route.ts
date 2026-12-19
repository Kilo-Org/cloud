import {
  MARKETPLACE_CATALOG_SKILLS_CACHE_CONTROL,
  MARKETPLACE_CATALOG_TIMEOUT_MS,
  marketplaceCatalogRestResponse,
} from '@/lib/marketplace/catalog';

export const dynamic = 'force-static';
export const revalidate = 3600; // 1 hour

/**
 * Skills Marketplace API Route
 *
 * Fetches skills.yaml directly from kilo-marketplace GitHub repo.
 * Uses Next.js ISR with 1 hour revalidation for caching.
 */
export async function GET() {
  return marketplaceCatalogRestResponse('skills', {
    fetchInit: {
      next: { revalidate: 3600 },
      signal: AbortSignal.timeout(MARKETPLACE_CATALOG_TIMEOUT_MS),
    },
    successCacheControl: MARKETPLACE_CATALOG_SKILLS_CACHE_CONTROL,
    errorCacheControl: 'no-store',
  });
}
