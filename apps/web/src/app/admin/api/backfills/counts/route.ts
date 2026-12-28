import { NextResponse } from 'next/server';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { countMissingUserBackfills, type MissingBackfillCounts } from '@/lib/backfills/counts';

export type BackfillCountsResponse = MissingBackfillCounts;

export async function GET(): Promise<NextResponse<BackfillCountsResponse | { error: string }>> {
  const { authFailedResponse } = await getUserFromAuth({ adminOnly: true });
  if (authFailedResponse) return authFailedResponse;

  return NextResponse.json(await countMissingUserBackfills());
}
