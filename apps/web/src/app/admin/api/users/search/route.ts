import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { kilocode_users } from '@kilocode/db/schema';
import { desc, eq, ilike, or } from 'drizzle-orm';
import { captureException } from '@sentry/nextjs';
import { escapeLikePattern } from '@/lib/sql-like';
import { sanitizeErrorForTelemetry } from '@/lib/sanitize-error-for-telemetry';
import {
  DEFAULT_SEARCH_USERS_LIMIT,
  MAX_SEARCH_USERS_LIMIT,
  type SearchUsersResponse,
} from './contract';

export type { SearchUser, SearchUsersResponse } from './contract';

function parseLimit(raw: string | null): number {
  if (raw === null) return DEFAULT_SEARCH_USERS_LIMIT;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return DEFAULT_SEARCH_USERS_LIMIT;
  return Math.min(MAX_SEARCH_USERS_LIMIT, Math.max(1, parsed));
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
  const pattern = `%${escapeLikePattern(search)}%`;

  try {
    const users = await readDb
      .select({
        id: kilocode_users.id,
        google_user_email: kilocode_users.google_user_email,
        google_user_name: kilocode_users.google_user_name,
      })
      .from(kilocode_users)
      .where(
        or(
          ilike(kilocode_users.google_user_email, pattern),
          ilike(kilocode_users.google_user_name, pattern),
          eq(kilocode_users.id, search)
        )
      )
      .orderBy(desc(kilocode_users.created_at))
      .limit(limit);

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
