import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { KILO_API_UTS_SCOPES } from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { timedUsageQuery } from '@/lib/usage-query';
import { getUsageCoverage } from '@/lib/usage-analytics/coverage';
import { readProfileUsage, type ProfileUsageScope } from '@/lib/profile-usage';
import { getDateThreshold, type Period } from '@/routers/user-router';

const VALID_PERIODS = new Set(['week', 'month', 'year', 'all']);

export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const groupByModel = searchParams.get('groupByModel') === 'true';
  const viewType = searchParams.get('viewType') || 'personal'; // 'personal', 'all', or organization ID
  const periodParam = searchParams.get('period') || 'week';
  const period: Period = VALID_PERIODS.has(periodParam) ? (periodParam as Period) : 'week';

  const { user, authFailedResponse, userBearerFamily } = await getUserFromAuth({
    adminOnly: false,
    uts: {
      scope: KILO_API_UTS_SCOPES.profileRead,
      // An organization view acts in that organization, so an org-bound token must name it.
      ...(viewType !== 'personal' && viewType !== 'all' && { organizationId: viewType }),
    },
  });

  if (authFailedResponse) return authFailedResponse;

  // A UTS bearer reaches `all` only without a signed organization: the gate refuses any `org`
  // other than the route's, which `all` leaves unset. That personal credential proves no
  // organization, so it reads personal rows only, never rows attributed to an organization,
  // including one the user has since left. Other credentials keep the existing `all` view.
  const personalRowsOnly =
    viewType === 'personal' || (viewType === 'all' && userBearerFamily === 'uts');

  const scope: ProfileUsageScope = personalRowsOnly
    ? { kind: 'personal' }
    : viewType === 'all'
      ? { kind: 'all' }
      : { kind: 'organization', organizationId: viewType };

  const since = getDateThreshold(period);
  // This is a legacy API that first-party clients no longer call, so it reads only the usage
  // rollups and never raw `microdollar_usage`. The newest few hours, which the rollups have not
  // built yet, are missing. That lag is acceptable here, and in exchange the read puts less load
  // on the database and is much simpler.
  const coverage = await getUsageCoverage();
  const usage = await timedUsageQuery(
    {
      db: readDb,
      route: 'profile/usage',
      queryLabel: 'profile_usage_by_date',
      scope: 'user',
      period,
      // A failed query's message names its bound parameters, the UTS subject among them.
      omitErrorMessage: userBearerFamily === 'uts',
      snapshot: true,
    },
    tx =>
      readProfileUsage(tx, {
        userId: user.id,
        scope,
        since,
        groupBy: groupByModel ? { model: 'requested' } : {},
        coverage,
      })
  );

  return NextResponse.json({
    usage,
  });
}
