import { proxyMarketplaceCatalog } from '@/lib/marketplace/catalog-route';

export const dynamic = 'force-static';
export const revalidate = 3600; // 1 hour

/**
 * Skills Marketplace API Route
 *
 * Fetches skills.yaml directly from kilo-marketplace GitHub repo.
 * Uses Next.js ISR with 1 hour revalidation for caching.
 */
export async function GET() {
  return proxyMarketplaceCatalog('skills');
}
