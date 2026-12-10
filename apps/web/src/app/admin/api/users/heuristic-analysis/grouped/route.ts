import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { db, readDb } from '@kilocode/web-shared/lib/drizzle';
import { sql } from 'drizzle-orm';
import { readProfileUsage } from '@/lib/profile-usage';
import { getUsageCoverage } from '@/lib/usage-analytics/coverage';
import { timedUsageQuery } from '@/lib/usage-query';
import type {
  GroupByDimension,
  GroupedData,
  GroupedDataResponse,
  HeuristicAnalysisResponse,
} from '../types';
import { parseTimeWindow, timeWindowSince, timeWindowToInterval } from '../timeWindow';

// Grouping by user agent over a long window can yield many groups, so cap the result.
const MAX_GROUPS = 500;

const DIMENSION_MAPPINGS = {
  day: { sql: 'DATE(created_at)', select: (i: number) => `DATE(created_at) as group_${i}` },
  week: {
    sql: "DATE_TRUNC('week', created_at)",
    select: (i: number) => `DATE_TRUNC('week', created_at) as group_${i}`,
  },
  month: {
    sql: "DATE_TRUNC('month', created_at)",
    select: (i: number) => `DATE_TRUNC('month', created_at) as group_${i}`,
  },
  userAgent: { sql: 'http_user_agent', select: (i: number) => `http_user_agent as group_${i}` },
  model: { sql: 'model', select: (i: number) => `model as group_${i}` },
} as const;

type TimeDimension = 'day' | 'week' | 'month';

function isTimeDimension(dimension: GroupByDimension | undefined): dimension is TimeDimension {
  return dimension === 'day' || dimension === 'week' || dimension === 'month';
}

function capGroups(groups: GroupedData[]): GroupedDataResponse {
  const truncated = groups.length > MAX_GROUPS;
  return { data: truncated ? groups.slice(0, MAX_GROUPS) : groups, truncated };
}

/** A `YYYY-MM-DD` UTC day, or a `DATE` the driver parsed as local midnight. */
function dayString(value: string | Date): string {
  if (typeof value === 'string') return value.slice(0, 10);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`;
}

/**
 * The UTC day, ISO week (Monday) or month a day falls in, labelled as PostgreSQL prints the raw
 * query's `DATE(created_at)` and `DATE_TRUNC(...)` under a UTC session.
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
 * Time (and model) groups from the per-day sums of `readProfileUsage`, which reads built hours
 * from the usage rollups instead of scanning every usage row. The rollups hold no user agent.
 * Newest first, then by model, as the raw query orders them.
 */
async function readDailyGroups({
  userId,
  timeDimension,
  groupByModel,
  since,
}: {
  userId: string;
  timeDimension: TimeDimension;
  groupByModel: boolean;
  since: string | null;
}): Promise<GroupedData[]> {
  // Without coverage the read sums raw usage only.
  const coverage = await getUsageCoverage().catch(() => null);
  const days = await timedUsageQuery(
    {
      db: readDb,
      route: 'admin/users/heuristic-analysis/grouped',
      queryLabel: 'admin_user_usage_grouped',
      scope: 'admin',
      period: null,
      snapshot: true,
    },
    (tx, { timeoutMs }) =>
      readProfileUsage(tx, {
        userId,
        scope: { kind: 'all' },
        since,
        groupByModel,
        modelSource: 'served',
        coverage,
        timeoutMs,
      })
  );

  // Cost is summed in microdollars and converted once, so it rounds as the raw query's sum does.
  const groups = new Map<string, GroupedData & { costMicrodollars: number }>();
  for (const day of days) {
    const time = bucketStart(dayString(day.date as string | Date), timeDimension);
    const model = groupByModel ? (day.model ?? null) : undefined;
    const key = JSON.stringify([time, model]);
    let group = groups.get(key);
    if (!group) {
      group = {
        groups: groupByModel ? { [timeDimension]: time, model } : { [timeDimension]: time },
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

  return [...groups.values()]
    .map(({ costMicrodollars, ...group }) => ({
      ...group,
      costDollars: costMicrodollars / 1_000_000,
    }))
    .sort(
      (a, b) =>
        compareNullsLast(b.groups[timeDimension] ?? null, a.groups[timeDimension] ?? null) ||
        compareNullsLast(a.groups.model ?? null, b.groups.model ?? null)
    );
}

export async function GET(request: NextRequest): Promise<NextResponse<HeuristicAnalysisResponse>> {
  try {
    const { authFailedResponse } = await getUserFromAuth({ adminOnly: true });
    if (authFailedResponse) return authFailedResponse;

    const { searchParams } = new URL(request.url);
    const userId = searchParams.get('userId');
    const groupByParam = searchParams.get('groupBy');
    const timeWindow = parseTimeWindow(searchParams.get('since'));
    const interval = timeWindowToInterval(timeWindow);

    if (!userId) {
      return NextResponse.json({ error: 'userId parameter is required' }, { status: 400 });
    }

    if (!groupByParam) {
      return NextResponse.json({ error: 'groupBy is required' }, { status: 400 });
    }

    const groupByDimensions = groupByParam.split(',').map(dim => dim.trim()) as GroupByDimension[];

    const validDimensions: GroupByDimension[] = ['day', 'week', 'month', 'userAgent', 'model'];
    const invalidDimensions = groupByDimensions.filter(dim => !validDimensions.includes(dim));
    if (invalidDimensions.length > 0) {
      return NextResponse.json(
        {
          error: `Invalid groupBy dimensions: ${invalidDimensions.join(', ')}`,
        },
        { status: 400 }
      );
    }

    const [timeDimension, ...otherDimensions] = groupByDimensions;
    if (
      isTimeDimension(timeDimension) &&
      otherDimensions.length <= 1 &&
      otherDimensions.every(dimension => dimension === 'model')
    ) {
      return NextResponse.json(
        capGroups(
          await readDailyGroups({
            userId,
            timeDimension,
            groupByModel: otherDimensions.length === 1,
            since: timeWindowSince(timeWindow, Date.now()),
          })
        )
      );
    }

    const selectClause = groupByDimensions
      .map((dimension, index) => DIMENSION_MAPPINGS[dimension].select(index))
      .join(', ');

    const groupByClause = groupByDimensions
      .map(dimension => DIMENSION_MAPPINGS[dimension].sql)
      .join(', ');

    const orderByClause = groupByDimensions
      .map(
        dimension =>
          DIMENSION_MAPPINGS[dimension].sql +
          (dimension === 'day' || dimension === 'week' || dimension === 'month' ? ' desc' : ' asc')
      )
      .join(', ');

    const query = sql`
      SELECT
        ${sql.raw(selectClause)},
        COUNT(*) as count,
        SUM(cost) / 1000000.0 as cost_dollars,
        SUM(input_tokens) as input_tokens,
        SUM(output_tokens) as output_tokens
      FROM microdollar_usage_view
      WHERE kilo_user_id = ${userId}
        ${interval ? sql`AND created_at >= NOW() - ${sql.raw(`INTERVAL '${interval}'`)}` : sql``}
      GROUP BY ${sql.raw(groupByClause)}
      ORDER BY ${sql.raw(orderByClause)}
      LIMIT ${MAX_GROUPS + 1}
    `;

    const groupedResults = await db.execute(query);

    const transformedData: GroupedData[] = groupedResults.rows.map(row => {
      const rowData = row as Record<string, string | number | boolean | Date | null>;

      const groups: GroupedData['groups'] = {};
      groupByDimensions.forEach((dimension, i) => {
        const value = rowData[`group_${i}`];
        groups[dimension] =
          value == null ? null : value instanceof Date ? value.toISOString() : String(value);
      });

      return {
        groups,
        count: Number(rowData.count),
        costDollars: Number(rowData.cost_dollars),
        inputTokens: Number(rowData.input_tokens),
        outputTokens: Number(rowData.output_tokens),
      };
    });

    return NextResponse.json(capGroups(transformedData));
  } catch (error) {
    console.error('Error in grouped heuristic analysis:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
