import { NextResponse } from 'next/server';

import { CORS_HEADERS, publicReportOptions } from '@/lib/public-report';
import { FROZEN_PROVIDER_RACE } from './leaderboard-provider-race-data';

const CACHE_CONTROL = 'public, max-age=3600, s-maxage=86400, stale-while-revalidate=86400';

export function GET(): NextResponse {
  return NextResponse.json(FROZEN_PROVIDER_RACE, {
    headers: { ...CORS_HEADERS, 'Cache-Control': CACHE_CONTROL },
  });
}

export const OPTIONS = publicReportOptions;
