import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { captureException } from '@sentry/nextjs';
import { sanitizeErrorForTelemetry } from '@/lib/sanitize-error-for-telemetry';
import { clampSearchUsersLimit, searchAdminUsers } from '@/lib/admin/user-search';
import { type SearchUsersResponse } from './contract';

export type { SearchUser, SearchUsersResponse } from './contract';

function parseLimit(raw: string | null): number {
  if (raw === null) return clampSearchUsersLimit(Number.NaN);
  return clampSearchUsersLimit(Number.parseInt(raw, 10));
}

export async function GET(
  request: NextRequest
): Promise<NextResponse<{ error: string } | SearchUsersResponse>> {
  const { authFailedResponse } = await getUserFromAuth({ adminOnly: true });
  if (authFailedResponse) {
    return authFailedResponse;
  }

  const { searchParams } = new URL(request.url);
  const search = searchParams.get('search')?.trim() ?? '';
  if (!search) {
    return NextResponse.json({ users: [] });
  }

  const limit = parseLimit(searchParams.get('limit'));

  try {
    const users = await searchAdminUsers(search, limit);

    return NextResponse.json({ users });
  } catch (error) {
    const safeError = sanitizeErrorForTelemetry(error);
    console.error('Error searching users:', safeError);
    captureException(safeError, {
      tags: { source: 'admin_search_users' },
      extra: { limit },
      level: 'error',
    });
    return NextResponse.json({ error: 'Failed to search users' }, { status: 500 });
  }
}
