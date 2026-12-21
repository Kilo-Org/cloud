import { NextResponse } from 'next/server';

const GITHUB_RAW_URL =
  'https://raw.githubusercontent.com/Kilo-Org/kilo-marketplace/main/skills/marketplace.yaml';

export const dynamic = 'force-static';
export const revalidate = 3600; // 1 hour

/**
 * Skills Marketplace API Route
 *
 * Fetches skills.yaml directly from kilo-marketplace GitHub repo.
 * Uses Next.js ISR with 1 hour revalidation for caching.
 */
export async function GET() {
  try {
    const response = await fetch(GITHUB_RAW_URL, {
      next: { revalidate: 3600 },
      signal: AbortSignal.timeout(10_000),
    });

    if (!response.ok) {
      console.error(
        `Failed to fetch skills from GitHub: ${response.status} ${response.statusText}`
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
    console.error('Error fetching skills marketplace data:', error);

    return new NextResponse('items: []\n', {
      status: 500,
      headers: {
        'Content-Type': 'application/x-yaml',
        'Cache-Control': 'no-store',
      },
    });
  }
}
