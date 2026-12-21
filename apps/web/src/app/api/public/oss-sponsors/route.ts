import { CORS_HEADERS, publicReportOptions } from '@/lib/public-report';
import { ossSponsorsReport } from '@/lib/public-reports/oss-sponsors';
import { NextResponse } from 'next/server';

export async function GET(): Promise<NextResponse> {
  const sponsors = await ossSponsorsReport.loader.loadCached();
  if (sponsors === null) {
    return NextResponse.json(
      { error: ossSponsorsReport.errorMessage },
      {
        status: 502,
        headers: { ...CORS_HEADERS, 'Cache-Control': 'no-store' },
      }
    );
  }

  return NextResponse.json(sponsors, {
    headers: {
      ...CORS_HEADERS,
      'Cache-Control': 'public, max-age=300',
    },
  });
}

/** Handle CORS preflight requests. */
export const OPTIONS = publicReportOptions;
