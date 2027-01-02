import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { captureException } from '@sentry/nextjs';
import { getModelStatsSnapshot } from '@kilocode/web-shared/lib/model-stats/model-stats-cache';
import { publishModelStatsBySlug } from '@kilocode/web-shared/lib/model-stats/public-model-stats';

export const revalidate = 0;
export const dynamic = 'force-dynamic';

const headers = { 'Cache-Control': 'no-store' };

/**
 * GET /api/models/stats/[slug]
 * Returns model statistics for a specific model by slug
 */
export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ slug: string }> }
) {
  try {
    const { slug } = await params;

    const snapshot = await getModelStatsSnapshot();
    const published = publishModelStatsBySlug(snapshot, slug);

    if (!published) {
      return NextResponse.json(
        { error: `Model with slug "${slug}" not found` },
        { status: 404, headers }
      );
    }

    return NextResponse.json(published, { headers });
  } catch (error) {
    console.error('Error fetching model stat by slug:', error);
    captureException(error, {
      tags: { endpoint: 'api/models/stats/[slug]' },
    });

    return NextResponse.json(
      { error: 'Failed to fetch model statistics' },
      { status: 500, headers }
    );
  }
}
