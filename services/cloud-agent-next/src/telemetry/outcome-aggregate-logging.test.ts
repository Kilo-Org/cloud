import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CLOUD_AGENT_FAILURE_CODES,
  CLOUD_AGENT_FAILURE_REASONS,
  CLOUD_AGENT_FAILURE_STAGES,
  CLOUD_AGENT_SESSION_FAILURE_CODES,
  CLOUD_AGENT_SESSION_FAILURE_STAGES,
} from '@kilocode/worker-utils/cloud-agent-failure';
import type { RunCountRow, SessionSetupFailureRow } from './outcome-aggregate.js';

const { getPgDbMock } = vi.hoisted(() => ({
  getPgDbMock: vi.fn(),
}));

vi.mock('../db/pg.js', () => ({ getPgDb: getPgDbMock }));

import {
  AGENT_EXECUTION_METRIC,
  AGENT_FAILURE_METRIC,
  AGENT_INTERRUPTION_METRIC,
  AGENT_SETUP_FAILURE_METRIC,
  COLLECTION_METRIC,
  runCloudAgentOutcomeCollection,
} from './outcome-aggregate.js';

type QueryResult = unknown[] | Error;

function makeDb(results: QueryResult[]) {
  const tx = {
    select() {
      const result = results.shift();
      const chain = {
        from: () => chain,
        innerJoin: () => chain,
        leftJoin: () => chain,
        where: () => chain,
        groupBy: () => chain,
        then(resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown): unknown {
          if (result instanceof Error) return reject(result);
          return resolve(result ?? []);
        },
      };
      return chain;
    },
  };
  const db = {
    transaction: vi.fn(async (operation: (transaction: typeof tx) => Promise<unknown>) =>
      operation(tx)
    ),
  };
  return { db };
}

function runRow(input: {
  status: 'completed' | 'failed' | 'interrupted';
  responsibility?: string;
  failureStage?: string;
  failureCode?: string;
  failureReason?: string;
  runCount: number;
}): RunCountRow {
  return {
    generation: 'legacy',
    role: 'initial',
    origin: 'code-review',
    runtimeHarness: 'kilo',
    status: input.status,
    responsibility: (input.responsibility ?? 'unknown') as RunCountRow['responsibility'],
    failureStage: input.failureStage ?? 'unknown',
    failureCode: input.failureCode ?? 'unclassified',
    failureReason: input.failureReason ?? 'unclassified',
    runCount: input.runCount,
  };
}

function setupRow(input: {
  failureStage: string;
  failureCode: string;
  failureCount: number;
}): SessionSetupFailureRow {
  return {
    generation: 'legacy',
    origin: 'code-review',
    failureStage: input.failureStage,
    failureCode: input.failureCode,
    failureCount: input.failureCount,
  };
}

function decodeLogLine(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object') return value as Record<string, unknown>;
  if (typeof value !== 'string') return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function captureLogs() {
  const records: Record<string, unknown>[] = [];
  const capture = (...args: unknown[]) => {
    const record = decodeLogLine(args[0]);
    if (record) records.push(record);
  };
  for (const method of ['log', 'info', 'warn', 'error'] as const) {
    vi.spyOn(console, method).mockImplementation(capture);
  }
  return records;
}

beforeEach(() => {
  getPgDbMock.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('outcome aggregate log capture', () => {
  it('emits only bounded failure labels and preserves counts across normalized rows', async () => {
    const records = captureLogs();
    getPgDbMock.mockReturnValue(
      makeDb([
        [
          runRow({
            status: 'failed',
            responsibility: 'platform',
            failureStage: 'arbitrary stage with spaces',
            failureCode: 'arbitrary_code_from_database',
            failureReason: 'arbitrary_reason_from_database',
            runCount: 2,
          }),
          runRow({
            status: 'failed',
            responsibility: 'platform',
            runCount: 3,
          }),
          runRow({
            status: 'failed',
            responsibility: 'platform',
            failureStage: 'agent_activity',
            failureCode: 'assistant_error',
            failureReason: 'invalid_request',
            runCount: 1,
          }),
          runRow({
            status: 'interrupted',
            failureStage: 'interruption',
            failureCode: 'removed_failure_code',
            runCount: 4,
          }),
          runRow({
            status: 'interrupted',
            failureStage: 'unknown',
            failureCode: 'unclassified',
            runCount: 1,
          }),
        ],
        [
          setupRow({
            failureStage: 'registration',
            failureCode: 'arbitrary setup code',
            failureCount: 2,
          }),
          setupRow({
            failureStage: 'arbitrary setup stage',
            failureCode: 'do_registration_rejected',
            failureCount: 3,
          }),
          setupRow({
            failureStage: 'arbitrary setup stage',
            failureCode: 'arbitrary setup code',
            failureCount: 4,
          }),
          setupRow({
            failureStage: 'unknown',
            failureCode: 'unclassified',
            failureCount: 5,
          }),
          setupRow({
            failureStage: 'registration',
            failureCode: 'do_registration_rejected',
            failureCount: 6,
          }),
        ],
      ]).db
    );

    await runCloudAgentOutcomeCollection({} as never, new Date('2026-02-01T00:10:00.000Z'));

    const failures = records.filter(record => record.metric === AGENT_FAILURE_METRIC);
    expect(failures).toHaveLength(2);
    expect(failures[0]).toMatchObject({
      metric: AGENT_FAILURE_METRIC,
      observedAt: '2026-02-01T00:10:00.000Z',
      windowStart: '2026-02-01T00:00:00.000Z',
      windowEnd: '2026-02-01T00:05:00.000Z',
      generation: 'legacy',
      role: 'initial',
      productOrigin: 'code-review',
      runtimeHarness: 'kilo',
      responsibility: 'platform',
      stage: 'agent_activity',
      code: 'assistant_error',
      reason: 'invalid_request',
      count: 1,
    });
    expect(failures[1]).toMatchObject({
      metric: AGENT_FAILURE_METRIC,
      observedAt: '2026-02-01T00:10:00.000Z',
      windowStart: '2026-02-01T00:00:00.000Z',
      windowEnd: '2026-02-01T00:05:00.000Z',
      generation: 'legacy',
      role: 'initial',
      productOrigin: 'code-review',
      runtimeHarness: 'kilo',
      responsibility: 'platform',
      stage: 'unknown',
      code: 'unclassified',
      reason: 'unclassified',
      count: 5,
    });

    const interruptions = records.filter(record => record.metric === AGENT_INTERRUPTION_METRIC);
    expect(interruptions).toHaveLength(1);
    expect(interruptions[0]).toMatchObject({
      metric: AGENT_INTERRUPTION_METRIC,
      observedAt: '2026-02-01T00:10:00.000Z',
      windowStart: '2026-02-01T00:00:00.000Z',
      windowEnd: '2026-02-01T00:05:00.000Z',
      generation: 'legacy',
      role: 'initial',
      productOrigin: 'code-review',
      runtimeHarness: 'kilo',
      status: 'interrupted',
      responsibility: 'unknown',
      code: 'unclassified',
      reason: 'unclassified',
      count: 5,
    });

    const setupFailures = records.filter(record => record.metric === AGENT_SETUP_FAILURE_METRIC);
    expect(setupFailures).toHaveLength(4);
    expect(
      setupFailures.map(record => ({
        stage: record.stage,
        code: record.code,
        count: record.count,
      }))
    ).toEqual([
      { stage: 'registration', code: 'do_registration_rejected', count: 6 },
      { stage: 'registration', code: 'unclassified', count: 2 },
      { stage: 'unknown', code: 'do_registration_rejected', count: 3 },
      { stage: 'unknown', code: 'unclassified', count: 9 },
    ]);

    const failureStages = new Set<string>(CLOUD_AGENT_FAILURE_STAGES);
    const failureCodes = new Set<string>(CLOUD_AGENT_FAILURE_CODES);
    const failureReasons = new Set<string>(CLOUD_AGENT_FAILURE_REASONS);
    for (const record of failures) {
      expect(failureStages.has(String(record.stage))).toBe(true);
      expect(failureCodes.has(String(record.code))).toBe(true);
      expect(failureReasons.has(String(record.reason))).toBe(true);
    }

    const setupStages = new Set<string>([...CLOUD_AGENT_SESSION_FAILURE_STAGES, 'unknown']);
    const setupCodes = new Set<string>([...CLOUD_AGENT_SESSION_FAILURE_CODES, 'unclassified']);
    for (const record of setupFailures) {
      expect(setupStages.has(String(record.stage))).toBe(true);
      expect(setupCodes.has(String(record.code))).toBe(true);
    }

    for (const record of interruptions) {
      expect(failureCodes.has(String(record.code))).toBe(true);
      expect(failureReasons.has(String(record.reason))).toBe(true);
    }

    const serialized = JSON.stringify(records);
    expect(serialized).not.toContain('arbitrary');
    expect(serialized).not.toContain('removed_failure_code');

    const headline = records.find(
      record =>
        record.metric === AGENT_EXECUTION_METRIC &&
        record.generation === 'legacy' &&
        record.role === 'initial' &&
        record.productOrigin === 'code-review' &&
        record.runtimeHarness === 'kilo'
    );
    expect(headline).toMatchObject({
      platformFailed: 6,
      interrupted: 5,
    });
    expect(failures.reduce((sum, record) => sum + Number(record.count), 0)).toBe(6);
    expect(interruptions.reduce((sum, record) => sum + Number(record.count), 0)).toBe(5);
    expect(setupFailures.reduce((sum, record) => sum + Number(record.count), 0)).toBe(20);
  });

  it('logs collection failures through the collection error event', async () => {
    const records = captureLogs();
    getPgDbMock.mockReturnValue(makeDb([[], new Error('collection detail')]).db);

    await expect(
      runCloudAgentOutcomeCollection({} as never, new Date('2026-02-01T00:10:00.000Z'))
    ).resolves.toBeUndefined();

    expect(records.filter(record => record.metric === AGENT_EXECUTION_METRIC)).toHaveLength(0);
    const collectionFailures = records.filter(record => record.metric === COLLECTION_METRIC);
    expect(collectionFailures).toHaveLength(1);
    expect(collectionFailures[0]).toMatchObject({
      metric: COLLECTION_METRIC,
      collector: AGENT_EXECUTION_METRIC,
      observedAt: '2026-02-01T00:10:00.000Z',
      status: 'failed',
      errorName: 'Error',
    });
  });
});
