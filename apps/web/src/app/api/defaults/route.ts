import { NextResponse } from 'next/server';
import { getPublicDefaultModels } from '@/lib/model-stats/public-default-models';

export const dynamic = 'force-static';

type DefaultsResponse = {
  defaultModel: string;
  defaultFreeModel: string;
};

export async function GET(): Promise<NextResponse<DefaultsResponse>> {
  return NextResponse.json(getPublicDefaultModels(), {
    headers: {
      'Cache-Control': 'public, max-age=300, s-maxage=3600, stale-while-revalidate=86400',
    },
  });
}
