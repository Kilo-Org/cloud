import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { sql } from 'drizzle-orm';
import type { GroupByDimension, GroupedData, HeuristicAnalysisResponse } from '../types';
import { parseTimeWindow, timeWindowToInterval } from '../timeWindow';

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

    const truncated = groupedResults.rows.length > MAX_GROUPS;
    const rows = truncated ? groupedResults.rows.slice(0, MAX_GROUPS) : groupedResults.rows;

    const transformedData: GroupedData[] = rows.map(row => {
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

    return NextResponse.json({ data: transformedData, truncated });
  } catch (error) {
    console.error('Error in grouped heuristic analysis:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
