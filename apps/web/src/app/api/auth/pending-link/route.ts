import { NextResponse } from 'next/server';
import {
  PENDING_LINK_ERROR_CODES,
  type PendingLinkClientSummary,
  type PendingLinkErrorResponse,
} from '@kilocode/app-shared/auth';
import { loadPendingLinkClientSummary } from '@/lib/auth/pending-link-summary';
import { withRestTiming } from '@kilocode/web-shared/lib/observability/request-timing';

/** Every answer depends on the caller's cookies, so no shared or browser cache may keep it. */
const headers = { 'Cache-Control': 'no-store' };

export const GET = withRestTiming('/api/auth/pending-link', async () => {
  const summary = await loadPendingLinkClientSummary();
  if (!summary) {
    return NextResponse.json<PendingLinkErrorResponse>(
      { error: PENDING_LINK_ERROR_CODES.expired },
      { status: 404, headers }
    );
  }
  return NextResponse.json<PendingLinkClientSummary>(summary, { headers });
});
