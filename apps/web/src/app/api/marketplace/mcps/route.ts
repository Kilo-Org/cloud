import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { MARKETPLACE_CATALOG_URLS } from '@/lib/marketplace/catalog-urls';

export const revalidate = 3600; // 1 hour

/**
 * MCPs Marketplace API Route
 *
 * Fetches mcps.yaml directly from kilo-marketplace GitHub repo.
 * Uses Next.js ISR with 1 hour revalidation for caching.
 */
export async function GET(_request: NextRequest) {
  try {
    const response = await fetch(MARKETPLACE_CATALOG_URLS.mcps);

    if (!response.ok) {
      console.error(`Failed to fetch MCPs from GitHub: ${response.status} ${response.statusText}`);
      return new NextResponse('items: []\n', {
        status: response.status,
        headers: { 'Content-Type': 'application/x-yaml' },
      });
    }

    const yamlContent = await response.text();

    return new NextResponse(yamlContent, {
      headers: {
        'Content-Type': 'application/x-yaml',
        'Cache-Control': 'public, max-age=3600, s-maxage=3600',
      },
    });
  } catch (error) {
    console.error('Error fetching MCPs marketplace data:', error);

    return new NextResponse('items: []\n', {
      status: 500,
      headers: { 'Content-Type': 'application/x-yaml' },
    });
  }
}
