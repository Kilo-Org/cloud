import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { readProfileUsage } from '@/lib/profile-usage';
import { getUsageCoverage, type UsageCoverage } from '@/lib/usage-analytics/coverage';
import { timedUsageQuery } from '@/lib/usage-query';
import {
  OTHER_DIMENSIONS,
  TIME_DIMENSIONS,
  type OtherDimension,
  type GroupedData,
  type GroupedDataResponse,
  type HeuristicAnalysisResponse,
  type TimeDimension,
} from '../types';
import { parseTimeWindow, timeWindowSince } from '../timeWindow';

// Combining dimensions over a long window can yield many groups, so cap the result.
const MAX_GROUPS = 500;

function isTimeDimension(dimension: string | undefined): dimension is TimeDimension {
  return TIME_DIMENSIONS.some(option => option === dimension);
}

function isOtherDimension(dimension: string): dimension is OtherDimension {
  return OTHER_DIMENSIONS.some(option => option === dimension);
}

function capGroups(groups: GroupedData[], coverage: UsageCoverage | null): GroupedDataResponse {
  const truncated = groups.length > MAX_GROUPS;
  return { data: truncated ? groups.slice(0, MAX_GROUPS) : groups, truncated, coverage };
}

/** A `YYYY-MM-DD` UTC day, or a `DATE` the driver parsed as local midnight. */
function dayString(value: string | Date): string {
  if (typeof value === 'string') return value.slice(0, 10);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`;
}

/**
 * Labels a UTC day, ISO week (Monday) or month bucket as PostgreSQL prints `DATE(created_at)`
 * and `DATE_TRUNC(...)` under a UTC session.
 */
function timeBucketLabel(date: string, dimension: Exclude<TimeDimension, 'total'>): string {
  return dimension === 'day' ? date : `${date} 00:00:00+00`;
}

/**
 * Reads grouped sums in SQL, newest time bucket first, then by the selected dimensions.
 */
async function readGroups({
  userId,
  timeDimension,
  otherDimensions,
  since,
}: {
  userId: string;
  timeDimension: TimeDimension;
  otherDimensions: readonly OtherDimension[];
  since: string | null;
}): Promise<{ groups: GroupedData[]; coverage: UsageCoverage | null }> {
  // This screen is used to handle support tickets, which take days to resolve, so it reads only
  // the usage rollups and never raw `microdollar_usage`. The newest few hours, which the rollups
  // have not built yet, are missing. That lag is acceptable here, and in exchange the read puts
  // less load on the database and is much simpler. The raw view still lists the newest rows.
  const coverage = await getUsageCoverage();
  const days = await timedUsageQuery(
    {
      db: readDb,
      route: 'admin/users/heuristic-analysis/grouped',
      queryLabel: 'admin_user_usage_grouped',
      scope: 'admin',
      period: null,
      snapshot: true,
    },
    tx =>
      readProfileUsage(tx, {
        userId,
        scope: { kind: 'all' },
        since,
        groupBy: {
          organization: otherDimensions.includes('organization'),
          model: otherDimensions.includes('model') ? 'served' : undefined,
          feature: otherDimensions.includes('feature'),
        },
        coverage,
        timeBucket: timeDimension,
        limit: MAX_GROUPS + 1,
        orderBy: otherDimensions,
      })
  );

  // Cost is summed in microdollars in SQL and converted once, so weeks and months round like days.
  const groups: GroupedData[] = days.map(day => {
    const groupValues: GroupedData['groups'] = {};
    if (timeDimension !== 'total') {
      groupValues[timeDimension] = timeBucketLabel(dayString(day.date), timeDimension);
    }
    for (const dimension of otherDimensions) groupValues[dimension] = day[dimension] ?? null;
    return {
      groups: groupValues,
      count: day.request_count,
      costDollars: day.total_cost / 1_000_000,
      inputTokens: day.total_input_tokens,
      outputTokens: day.total_output_tokens,
    };
  });
  return { groups, coverage };
}

export async function GET(request: NextRequest): Promise<NextResponse<HeuristicAnalysisResponse>> {
  try {
    const { authFailedResponse } = await getUserFromAuth({ adminOnly: true });
    if (authFailedResponse) return authFailedResponse;

    const { searchParams } = new URL(request.url);
    const userId = searchParams.get('userId');
    const groupByParam = searchParams.get('groupBy');
    const timeWindow = parseTimeWindow(searchParams.get('since'));

    if (!userId) {
      return NextResponse.json({ error: 'userId parameter is required' }, { status: 400 });
    }

    if (!groupByParam) {
      return NextResponse.json({ error: 'groupBy is required' }, { status: 400 });
    }

    const [timeDimension, ...otherDimensions] = groupByParam.split(',').map(dim => dim.trim());
    if (
      !isTimeDimension(timeDimension) ||
      !otherDimensions.every(isOtherDimension) ||
      new Set(otherDimensions).size !== otherDimensions.length
    ) {
      return NextResponse.json(
        {
          error:
            'groupBy must start with day, week, month or total, optionally followed by organization, model and feature in any combination without duplicates',
        },
        { status: 400 }
      );
    }

    const { groups, coverage } = await readGroups({
      userId,
      timeDimension,
      otherDimensions,
      since: timeWindowSince(timeWindow, Date.now()),
    });
    return NextResponse.json(capGroups(groups, coverage));
  } catch (error) {
    console.error('Error in grouped heuristic analysis:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
