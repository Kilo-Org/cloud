import { TRPCError } from '@trpc/server';
import { getMinimumVersions } from '@kilocode/web-shared/lib/trpc/min-version';
import { captureException } from '@sentry/nextjs';
import { NextResponse } from 'next/server';
import { withRestTiming } from '@kilocode/web-shared/lib/observability/request-timing';

export const GET = withRestTiming('/api/app/min-version', async (_request: Request) => {
  try {
    const versions = await getMinimumVersions();

    if (versions === null) {
      return NextResponse.json({ error: 'No min version configured' }, { status: 500 });
    }

    return NextResponse.json(versions, {
      headers: { 'Cache-Control': 'public, max-age=300, s-maxage=300' },
    });
  } catch (error) {
    // getMinimumVersions() already reports a read failure, timeout, or spent
    // live-read budget to Sentry once per backoff window; reporting the wrapped
    // TRPCError here would duplicate it.
    if (!(error instanceof TRPCError && error.code === 'SERVICE_UNAVAILABLE')) {
      captureException(error);
    }
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
});
