import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import type { RevenueKpiResponse } from '@/lib/revenueKpi';
import { getCachedRevenueKpiData } from '@/lib/revenueKpi';
import { format, subDays } from 'date-fns';

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
/** One leap year: the query scans every ledger row in the range. */
const MAX_RANGE_DAYS = 366;

/** Days in an inclusive range of two valid `YYYY-MM-DD` dates. */
function inclusiveDays(startDate: string, endDate: string): number {
  return (Date.parse(endDate) - Date.parse(startDate)) / 86_400_000 + 1;
}

function isValidCalendarDate(value: string): boolean {
  if (!DATE_PATTERN.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return (
    !Number.isNaN(date.getTime()) &&
    date.toISOString().slice(0, 10) === value &&
    value >= '0001-01-01'
  );
}

export async function GET(
  request: NextRequest
): Promise<NextResponse<{ error: string } | RevenueKpiResponse>> {
  const { authFailedResponse } = await getUserFromAuth({ adminOnly: true });
  if (authFailedResponse) {
    return authFailedResponse;
  }

  const { searchParams } = new URL(request.url);
  const includeFirstTopupCategories = searchParams.get('includeFirstTopupCategories') === 'true';
  const startDateParam = searchParams.get('startDate');
  const endDateParam = searchParams.get('endDate');

  const now = new Date();
  const defaultEnd = subDays(now, 1); // end at yesterday by default to avoid partial today
  const defaultStart = subDays(defaultEnd, 6); // 7 days total

  const startDate = startDateParam ?? format(defaultStart, 'yyyy-MM-dd');
  const endDate = endDateParam ?? format(defaultEnd, 'yyyy-MM-dd');

  if (!isValidCalendarDate(startDate) || !isValidCalendarDate(endDate)) {
    return NextResponse.json({ error: 'Invalid date. Use YYYY-MM-DD.' }, { status: 400 });
  }
  if (startDate > endDate) {
    return NextResponse.json(
      { error: 'Start date must be on or before end date.' },
      { status: 400 }
    );
  }
  if (inclusiveDays(startDate, endDate) > MAX_RANGE_DAYS) {
    return NextResponse.json(
      { error: `Date range must not exceed ${MAX_RANGE_DAYS} days.` },
      { status: 400 }
    );
  }

  return NextResponse.json(
    await getCachedRevenueKpiData(includeFirstTopupCategories, startDate, endDate)
  );
}
