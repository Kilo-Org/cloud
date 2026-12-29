import type { DrizzleDatabase } from '@kilocode/web-shared/lib/drizzle';
import { backfillEstimate, createBackfillTelemetry } from '@/lib/usage-backfill-telemetry';

const CURSOR = '2026-01-01T00:00:00.000Z';
const END = '2026-01-02T00:00:00.000Z';
const START_MS = Date.parse('2026-01-01T02:00:00.000Z');

function createDb(planRows: number) {
  let calls = 0;
  const execute = jest.fn(async () => {
    calls += 1;
    return calls === 1
      ? { rows: [] }
      : { rows: [{ 'QUERY PLAN': [{ Plan: { 'Plan Rows': planRows } }] }] };
  });
  const transaction = jest.fn(async (run: (tx: { execute: typeof execute }) => Promise<unknown>) =>
    run({ execute })
  );
  return {
    db: { transaction } as unknown as DrizzleDatabase,
    transaction,
    execute,
  };
}

function createTelemetry(cursorAt: string | null, endAt: string | null) {
  const telemetry = createBackfillTelemetry();
  telemetry.context.cursorAt = cursorAt;
  telemetry.context.endAt = endAt;
  return telemetry;
}

afterEach(() => {
  jest.restoreAllMocks();
});

describe('backfillEstimate', () => {
  test('returns an empty estimate without planning when no rows were scanned', async () => {
    const { db, transaction, execute } = createDb(300);
    const telemetry = createTelemetry(CURSOR, END);

    await expect(backfillEstimate(db, telemetry, 0)).resolves.toEqual({});
    expect(transaction).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  test.each([
    { label: 'the cursor is missing', cursorAt: null, endAt: END },
    { label: 'the range end is missing', cursorAt: CURSOR, endAt: null },
  ])('returns an empty estimate without planning when $label', async ({ cursorAt, endAt }) => {
    const { db, transaction, execute } = createDb(300);
    const telemetry = createTelemetry(cursorAt, endAt);

    await expect(backfillEstimate(db, telemetry, 600)).resolves.toEqual({});
    expect(transaction).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  test('excludes the previous run’s lock hold from the scheduled rate and ETA', async () => {
    const now = START_MS + 33_000 + 58_000;
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(START_MS);
    const telemetry = createTelemetry(CURSOR, END);
    nowSpy.mockReturnValue(now);
    const { db } = createDb(300);

    await expect(backfillEstimate(db, telemetry, 600, 33_000)).resolves.toEqual({
      rowsPerSecond: 10,
      estimatedRemainingRows: 300,
      estimatedCompletionAt: new Date(now + 30_000).toISOString(),
    });
  });

  test('uses the full elapsed duration when more than 60 seconds have passed', async () => {
    const now = START_MS + 120_000;
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(START_MS);
    const telemetry = createTelemetry(CURSOR, END);
    nowSpy.mockReturnValue(now);
    const { db, transaction } = createDb(300);

    await expect(backfillEstimate(db, telemetry, 600)).resolves.toEqual({
      rowsPerSecond: 5,
      estimatedRemainingRows: 300,
      estimatedCompletionAt: new Date(now + 60_000).toISOString(),
    });
    expect(transaction).toHaveBeenCalledTimes(1);
  });
});
