import { NextResponse } from 'next/server';
import { MARKETPLACE_CATALOG_URLS } from '@/lib/marketplace/catalog-urls';

export const dynamic = 'force-static';
export const revalidate = 3600; // 1 hour

/**
 * Plugins Marketplace API Route
 *
 * Fetches plugins.yaml directly from kilo-marketplace GitHub repo.
 * Uses Next.js ISR with 1 hour revalidation for caching.
 */
export async function GET() {
  try {
    const response = await fetch(MARKETPLACE_CATALOG_URLS.plugins, {
      next: { revalidate: 3600 },
      signal: AbortSignal.timeout(10_000),
    });

    if (!response.ok) {
      console.error(
        `Failed to fetch plugins from GitHub: ${response.status} ${response.statusText}`
      );
      return new NextResponse('items: []\n', {
        status: response.status,
        headers: {
          'Content-Type': 'application/x-yaml',
          'Cache-Control': 'no-store',
        },
      });
    }

    const yamlContent = await response.text();

    return new NextResponse(yamlContent, {
      headers: {
        'Content-Type': 'application/x-yaml',
        'Cache-Control': 'public, max-age=3600, s-maxage=3600, stale-while-revalidate=3600',
      },
    });
  } catch (error) {
    console.error('Error fetching plugins marketplace data:', error);

    return new NextResponse('items: []\n', {
      status: 500,
      headers: {
        'Content-Type': 'application/x-yaml',
        'Cache-Control': 'no-store',
      },
    });
  }
}
