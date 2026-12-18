import { loadOssSponsors } from '@/lib/public-reports';
import { NextResponse } from 'next/server';

export async function GET(): Promise<NextResponse> {
  const sponsors = await loadOssSponsors();

  return NextResponse.json(sponsors, {
    headers: {
      'Cache-Control': 'public, max-age=300',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET',
      'Access-Control-Allow-Headers': 'Content-Type',
    },
  });
}

/** Handle CORS preflight requests. */
export async function OPTIONS(): Promise<NextResponse> {
  return new NextResponse(null, {
    status: 204,
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET',
      'Access-Control-Allow-Headers': 'Content-Type',
    },
  });
}
