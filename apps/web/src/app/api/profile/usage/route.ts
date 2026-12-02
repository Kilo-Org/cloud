import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import type { FailureResult } from '@kilocode/web-shared/lib/maybe-result';
import { KILO_API_UTS_SCOPES } from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { timedUsageQuery } from '@/lib/usage-query';
import { microdollar_usage } from '@kilocode/db/schema';
import { eq, sql, desc, isNull, and, gte } from 'drizzle-orm';
import { getDateThreshold, type Period } from '@/routers/user-router';

const VALID_PERIODS = new Set(['week', 'month', 'year', 'all']);

/**
 * The refusal of a legacy Kilo API key whose signature verified but whose lifetime ended: the
 * same status, headers and generic message, plus `code: 'token_expired'` so a client can ask
 * the user for a new key instead of reporting the key as invalid.
 */
async function withTokenExpiredCode(refusal: NextResponse<FailureResult<string>>) {
  const body = await refusal.json();
  const headers = new Headers(refusal.headers);
  headers.delete('content-length');
  return NextResponse.json({ ...body, code: 'token_expired' }, { status: refusal.status, headers });
}

export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const groupByModel = searchParams.get('groupByModel') === 'true';
  const viewType = searchParams.get('viewType') || 'personal'; // 'personal', 'all', or organization ID
  const periodParam = searchParams.get('period') || 'week';
  const period: Period = VALID_PERIODS.has(periodParam) ? (periodParam as Period) : 'week';

  const { user, authFailedResponse, userBearerFamily, tokenExpired } = await getUserFromAuth({
    adminOnly: false,
    uts: {
      scope: KILO_API_UTS_SCOPES.profileRead,
      // An organization view acts in that organization, so an org-bound token must name it.
      ...(viewType !== 'personal' && viewType !== 'all' && { organizationId: viewType }),
    },
  });

  if (authFailedResponse) {
    return tokenExpired ? withTokenExpiredCode(authFailedResponse) : authFailedResponse;
  }

  const userId = user.id;

  // Build the select object conditionally
  const selectFields = {
    date: sql<string>`DATE(${microdollar_usage.created_at})`,
    ...(groupByModel && {
      model: sql<
        string | null
      >`COALESCE(${microdollar_usage.requested_model}, ${microdollar_usage.model})`,
    }),
    total_cost: sql<number>`SUM(${microdollar_usage.cost})::float`,
    request_count: sql<number>`COUNT(*)::float`,
    total_input_tokens: sql<number>`SUM(${microdollar_usage.input_tokens})::float`,
    total_output_tokens: sql<number>`SUM(${microdollar_usage.output_tokens})::float`,
    total_cache_write_tokens: sql<number>`SUM(${microdollar_usage.cache_write_tokens})::float`,
    total_cache_hit_tokens: sql<number>`SUM(${microdollar_usage.cache_hit_tokens})::float`,
  };

  // Build the group by and order by clauses conditionally
  const groupByClause = [
    sql`DATE(${microdollar_usage.created_at})`,
    ...(groupByModel
      ? [sql`COALESCE(${microdollar_usage.requested_model}, ${microdollar_usage.model})`]
      : []),
  ];
  const orderByClause = [
    desc(sql`DATE(${microdollar_usage.created_at})`),
    ...(groupByModel
      ? [sql`COALESCE(${microdollar_usage.requested_model}, ${microdollar_usage.model})`]
      : []),
  ];

  // Build where conditions based on view type
  const conditions = [eq(microdollar_usage.kilo_user_id, userId)];

  // A UTS bearer reaches `all` only without a signed organization: the gate refuses any `org`
  // other than the route's, which `all` leaves unset. That personal credential proves no
  // organization, so it reads personal rows only, never rows attributed to an organization,
  // including one the user has since left. Other credentials keep the existing `all` view.
  const personalRowsOnly =
    viewType === 'personal' || (viewType === 'all' && userBearerFamily === 'uts');

  if (personalRowsOnly) {
    conditions.push(isNull(microdollar_usage.organization_id));
  } else if (viewType !== 'all') {
    conditions.push(eq(microdollar_usage.organization_id, viewType));
  }

  const dateThreshold = getDateThreshold(period);
  if (dateThreshold) {
    conditions.push(gte(microdollar_usage.created_at, dateThreshold));
  }

  // Query usage data
  const usage = await timedUsageQuery(
    {
      db: readDb,
      route: 'profile/usage',
      queryLabel: 'profile_usage_by_date',
      scope: 'user',
      period,
      // A failed query's message names its bound parameters, the UTS subject among them.
      omitErrorMessage: userBearerFamily === 'uts',
    },
    tx =>
      tx
        .select(selectFields)
        .from(microdollar_usage)
        .where(and(...conditions))
        .groupBy(...groupByClause)
        .orderBy(...orderByClause)
  );

  return NextResponse.json({
    usage,
  });
}
