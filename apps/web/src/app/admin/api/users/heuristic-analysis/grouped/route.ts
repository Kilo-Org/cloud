import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { readProfileUsage, type ProfileUsageScope } from '@/lib/profile-usage';
import { getUsageCoverage, type UsageCoverage } from '@/lib/usage-analytics/coverage';
import { timedUsageQuery } from '@/lib/usage-query';
import type {
  GroupByDimension,
  GroupedData,
  GroupedDataResponse,
  HeuristicAnalysisResponse,
  TimeDimension,
} from '../types';
import { parseTimeWindow, timeWindowSince } from '../timeWindow';
import { parseUsageScope } from '../usageScope';

// Grouping by model and feature over a long window can yield many groups, so cap the result.
const MAX_GROUPS = 500;

const TIME_DIMENSIONS: readonly GroupByDimension[] = ['day', 'week', 'month'];
const OTHER_DIMENSIONS = ['model', 'feature'] as const satisfies readonly GroupByDimension[];
type OtherDimension = (typeof OTHER_DIMENSIONS)[number];

function isTimeDimension(dimension: string | undefined): dimension is TimeDimension {
  return TIME_DIMENSIONS.includes(dimension as GroupByDimension);
}

function isOtherDimension(dimension: string): dimension is OtherDimension {
  return (OTHER_DIMENSIONS as readonly string[]).includes(dimension);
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
 * The UTC day, ISO week (Monday) or month a day falls in, labelled as PostgreSQL prints
 * `DATE(created_at)` and `DATE_TRUNC(...)` under a UTC session.
 */
function bucketStart(day: string, dimension: TimeDimension): string {
  if (dimension === 'day') return day;
  const date = new Date(`${day}T00:00:00.000Z`);
  if (dimension === 'week') date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
  if (dimension === 'month') date.setUTCDate(1);
  return `${date.toISOString().slice(0, 10)} 00:00:00+00`;
}

function compareNullsLast(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a < b ? -1 : 1;
}

/**
 * Time groups, optionally split by model and feature, from the per-day sums of
 * `readProfileUsage`. Newest first, then by model and feature.
 */
async function readGroups({
  userId,
  scope,
  timeDimension,
  otherDimensions,
  since,
}: {
  userId: string;
  scope: ProfileUsageScope;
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
        scope,
        since,
        groupBy: {
          model: otherDimensions.includes('model') ? 'served' : undefined,
          feature: otherDimensions.includes('feature'),
        },
        coverage,
      })
  );

  // Cost is summed in microdollars and converted once, so weeks and months round like days.
  const groups = new Map<string, GroupedData & { costMicrodollars: number }>();
  for (const day of days) {
    const groupValues: GroupedData['groups'] = {
      [timeDimension]: bucketStart(dayString(day.date as string | Date), timeDimension),
    };
    for (const dimension of otherDimensions) groupValues[dimension] = day[dimension] ?? null;
    const key = JSON.stringify(groupValues);
    let group = groups.get(key);
    if (!group) {
      group = {
        groups: groupValues,
        count: 0,
        costDollars: 0,
        costMicrodollars: 0,
        inputTokens: 0,
        outputTokens: 0,
      };
      groups.set(key, group);
    }
    group.count += day.request_count;
    group.costMicrodollars += day.total_cost;
    group.inputTokens += day.total_input_tokens;
    group.outputTokens += day.total_output_tokens;
  }

  const sorted = [...groups.values()]
    .map(({ costMicrodollars, ...group }) => ({
      ...group,
      costDollars: costMicrodollars / 1_000_000,
    }))
    .sort(
      (a, b) =>
        compareNullsLast(b.groups[timeDimension] ?? null, a.groups[timeDimension] ?? null) ||
        otherDimensions.reduce(
          (order, dimension) =>
            order || compareNullsLast(a.groups[dimension] ?? null, b.groups[dimension] ?? null),
          0
        )
    );
  return { groups: sorted, coverage };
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

    const scope = parseUsageScope(searchParams.get('scope'));
    if (!scope) {
      return NextResponse.json({ error: 'Invalid usage scope' }, { status: 400 });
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
          error: 'groupBy must be day, week or month, optionally followed by model and/or feature',
        },
        { status: 400 }
      );
    }

    const { groups, coverage } = await readGroups({
      userId,
      scope,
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
