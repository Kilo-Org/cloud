import type { NextRequest } from 'next/server';
import { marketplaceCatalogRestResponse } from '@/lib/marketplace/catalog';

export const revalidate = 3600; // 1 hour

/**
 * Modes Marketplace API Route
 *
 * Fetches modes.yaml directly from kilo-marketplace GitHub repo.
 * Uses Next.js ISR with 1 hour revalidation for caching.
 */
export async function GET(_request: NextRequest) {
  return marketplaceCatalogRestResponse('modes');
}
