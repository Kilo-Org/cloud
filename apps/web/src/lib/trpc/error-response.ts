import { NextResponse } from 'next/server';
import { TRPCError } from '@trpc/server';
import type { StaffRequestRefusal } from '@kilocode/web-shared/routers/organizations/utils';

// Avoid importing the organization utilities at module load: they pull in the full
// tRPC/Sentry middleware chain even for routes that only need this mapping.
function isStaffRequestRefusal(error: unknown): error is StaffRequestRefusal {
  return (
    error instanceof Error &&
    error.name === 'StaffRequestRefusal' &&
    'response' in error &&
    error.response instanceof NextResponse
  );
}

export function trpcErrorResponse(error: unknown): NextResponse | null {
  if (isStaffRequestRefusal(error)) return error.response;
  if (!(error instanceof TRPCError)) return null;
  if (isStaffRequestRefusal(error.cause)) return error.cause.response;
  const status =
    error.code === 'UNAUTHORIZED'
      ? 401
      : error.code === 'FORBIDDEN'
        ? 403
        : error.code === 'NOT_FOUND'
          ? 404
          : error.code === 'SERVICE_UNAVAILABLE'
            ? 503
            : 500;
  return NextResponse.json({ error: error.message }, { status });
}
