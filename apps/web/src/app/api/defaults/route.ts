import { NextResponse } from 'next/server';
import {
  KILO_AUTO_EFFICIENT_MODEL,
  KILO_AUTO_FREE_MODEL,
} from '@kilocode/web-shared/lib/ai-gateway/auto-model';

export const dynamic = 'force-static';

type DefaultsResponse = {
  defaultModel: string;
  defaultFreeModel: string;
};

export async function GET(): Promise<NextResponse<DefaultsResponse>> {
  return NextResponse.json(
    {
      defaultModel: KILO_AUTO_EFFICIENT_MODEL.id,
      defaultFreeModel: KILO_AUTO_FREE_MODEL.id,
    },
    {
      headers: {
        'Cache-Control': 'public, max-age=300, s-maxage=3600, stale-while-revalidate=86400',
      },
    }
  );
}
