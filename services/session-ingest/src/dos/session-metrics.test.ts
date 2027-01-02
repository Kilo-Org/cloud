import { describe, it, expect, vi } from 'vitest';
import type * as ZodModule from 'zod';
import { captureLogs, expectNoLeak } from '../test-fixtures/console-capture';
import {
  KNOWN_SESSION_PLATFORMS,
  MAX_SESSION_MODEL_ID_LENGTH,
  SessionMetricsParamsSchema,
  type SessionMetricsParams,
  type TerminationReasons,
} from '@kilocode/worker-utils';
import {
  adjustRunningAssistantCostUsd,
  assistantMessageCostUsd,
  clampAssistantCostUsd,
  computeSessionMetrics,
  decideLivePersist,
  missingActivityReason,
  MAX_ASSISTANT_COST_USD,
  runningAssistantCostMicrodollars,
  storedAssistantMessageCostUsd,
  storedMessageCostUsd,
  terminationReasonForClose,
  toolCallSignature,
  type DecideLivePersistArgs,
  type SessionMetrics,
  type TerminationReason,
} from '../dos/session-metrics';

const zodSafeParseCalls = vi.hoisted(() => ({ count: 0 }));

vi.mock('zod', async importOriginal => {
  const actual = await importOriginal<typeof ZodModule>();

  function wrapObjectSchema<T extends object>(schema: T): T {
    return new Proxy(schema, {
      get(target, prop, receiver) {
        if (prop === 'safeParse') {
          return (...args: unknown[]) => {
            zodSafeParseCalls.count++;
            const parse = Reflect.get(target, prop, receiver) as (
              ...parseArgs: unknown[]
            ) => unknown;
            return parse.apply(target, args);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
  }

  const object = new Proxy(actual.z.object, {
    apply(target, thisArg, argArray) {
      return wrapObjectSchema(Reflect.apply(target, thisArg, argArray) as object);
    },
  }) as typeof actual.z.object;

  return { ...actual, z: { ...actual.z, object } };
});

function makeItem(item_type: string, data: Record<string, unknown>) {
  return { item_type, item_data: JSON.stringify(data) };
}

describe('computeSessionMetrics', () => {
  it('returns zeroed metrics for empty items', () => {
    const result = computeSessionMetrics([], 'completed');
    expect(result.totalTurns).toBe(0);
    expect(result.totalSteps).toBe(0);
    expect(result.totalErrors).toBe(0);
    expect(result.totalCost).toBe(0);
    expect(result.compactionCount).toBe(0);
    expect(result.terminationReason).toBe('completed');
    expect(result.platform).toBe('unknown');
  });

  it('counts user messages as turns', () => {
    const items = [
      makeItem('message', { role: 'user', time: { created: 1000 } }),
      makeItem('message', { role: 'user', time: { created: 2000 } }),
      makeItem('message', { role: 'assistant', time: { created: 1500 } }),
    ];
    const result = computeSessionMetrics(items, 'completed');
    expect(result.totalTurns).toBe(2);
  });

  it('counts step-finish parts as steps', () => {
    const items = [
      makeItem('part', { type: 'step-finish', tokens: { input: 100, output: 50 } }),
      makeItem('part', { type: 'step-finish', tokens: { input: 200, output: 100 } }),
      makeItem('part', { type: 'text', text: 'hello' }),
    ];
    const result = computeSessionMetrics(items, 'completed');
    expect(result.totalSteps).toBe(2);
  });

  it('counts tool calls by type', () => {
    const items = [
      makeItem('part', {
        type: 'tool',
        tool: 'read_file',
        state: { status: 'completed', input: {} },
      }),
      makeItem('part', {
        type: 'tool',
        tool: 'read_file',
        state: { status: 'completed', input: {} },
      }),
      makeItem('part', {
        type: 'tool',
        tool: 'write_file',
        state: { status: 'completed', input: { path: '/a' } },
      }),
    ];
    const result = computeSessionMetrics(items, 'completed');
    expect(result.toolCallsByType).toEqual({ read_file: 2, write_file: 1 });
  });

  it('counts tool errors by type', () => {
    const items = [
      makeItem('part', {
        type: 'tool',
        tool: 'write_file',
        state: { status: 'error', input: {}, error: 'fail' },
      }),
      makeItem('part', {
        type: 'tool',
        tool: 'read_file',
        state: { status: 'completed', input: {} },
      }),
    ];
    const result = computeSessionMetrics(items, 'completed');
    expect(result.toolErrorsByType).toEqual({ write_file: 1 });
    expect(result.totalErrors).toBe(1);
  });

  it('detects stuck tool calls (3+ identical tool+input)', () => {
    const items = [
      makeItem('part', {
        type: 'tool',
        tool: 'read_file',
        state: { status: 'completed', input: { path: '/a' } },
      }),
      makeItem('part', {
        type: 'tool',
        tool: 'read_file',
        state: { status: 'completed', input: { path: '/a' } },
      }),
      makeItem('part', {
        type: 'tool',
        tool: 'read_file',
        state: { status: 'completed', input: { path: '/a' } },
      }),
      makeItem('part', {
        type: 'tool',
        tool: 'read_file',
        state: { status: 'completed', input: { path: '/b' } },
      }),
    ];
    const result = computeSessionMetrics(items, 'completed');
    // 3 calls with same input = 3 stuck; the unique /b call is not counted
    expect(result.stuckToolCallCount).toBe(3);
  });

  it('counts stuck tool calls with large inputs without retaining payload-sized keys', () => {
    const payload = 'x'.repeat(256_000);
    const items = Array.from({ length: 3 }, () =>
      makeItem('part', {
        type: 'tool',
        tool: 'write_file',
        state: { status: 'completed', input: { path: '/big', content: payload } },
      })
    );
    const result = computeSessionMetrics(items, 'completed');
    expect(result.stuckToolCallCount).toBe(3);
  });

  it('hashes tool signatures to a fixed bounded length', () => {
    const small = toolCallSignature('write_file', { content: 'a' });
    const huge = toolCallSignature('write_file', { content: 'a'.repeat(1_000_000) });
    expect(small).toMatch(/^[0-9a-f]{16}$/);
    expect(huge).toMatch(/^[0-9a-f]{16}$/);
    expect(huge.length).toBe(small.length);
  });

  it('distinguishes inputs that differ only at the end of a long shared prefix', () => {
    const prefix = 'shared-prefix-'.repeat(50_000);
    const left = toolCallSignature('write_file', { content: `${prefix}a` });
    const right = toolCallSignature('write_file', { content: `${prefix}b` });
    const leftArray = toolCallSignature('read_file', { items: [prefix, 'a'] });
    const rightArray = toolCallSignature('read_file', { items: [prefix, 'b'] });
    expect(left).not.toBe(right);
    expect(leftArray).not.toBe(rightArray);
  });

  it('mixes every code unit into both signature lanes regardless of position', () => {
    const base = toolCallSignature('write_file', { content: 'abcdefghij' });
    const evenChanged = toolCallSignature('write_file', { content: 'Xbcdefghij' });
    const oddChanged = toolCallSignature('write_file', { content: 'aXcdefghij' });

    expect(evenChanged.slice(0, 8)).not.toBe(base.slice(0, 8));
    expect(evenChanged.slice(8)).not.toBe(base.slice(8));
    expect(oddChanged.slice(0, 8)).not.toBe(base.slice(0, 8));
    expect(oddChanged.slice(8)).not.toBe(base.slice(8));
  });

  it('distinguishes scalar types, key boundaries, and array boundaries', () => {
    expect(toolCallSignature('tool', { value: '1' })).not.toBe(
      toolCallSignature('tool', { value: 1 })
    );
    expect(toolCallSignature('tool', { a: 'bc' })).not.toBe(toolCallSignature('tool', { ab: 'c' }));
    expect(toolCallSignature('tool', { value: ['ab', 'c'] })).not.toBe(
      toolCallSignature('tool', { value: ['a', 'bc'] })
    );
    expect(toolCallSignature('tool', { a: 1, b: 2 })).not.toBe(
      toolCallSignature('tool', { a: 1, b: '2' })
    );
  });

  it('treats omitted input as an empty object and hashes identical values equally', () => {
    expect(toolCallSignature('read_file', undefined)).toBe(toolCallSignature('read_file', {}));
    expect(toolCallSignature('read_file', { path: '/a', limit: 10 })).toBe(
      toolCallSignature('read_file', { path: '/a', limit: 10 })
    );
  });

  it('does not count 2 identical tool calls as stuck', () => {
    const items = [
      makeItem('part', {
        type: 'tool',
        tool: 'read_file',
        state: { status: 'completed', input: { path: '/a' } },
      }),
      makeItem('part', {
        type: 'tool',
        tool: 'read_file',
        state: { status: 'completed', input: { path: '/a' } },
      }),
    ];
    const result = computeSessionMetrics(items, 'completed');
    expect(result.stuckToolCallCount).toBe(0);
  });

  it('sums tokens from assistant messages', () => {
    const items = [
      makeItem('message', {
        role: 'assistant',
        time: { created: 1000 },
        tokens: { input: 100, output: 50, reasoning: 10, cache: { read: 20, write: 5 } },
        cost: 0.05,
      }),
      makeItem('message', {
        role: 'assistant',
        time: { created: 2000 },
        tokens: { input: 200, output: 100, reasoning: 20, cache: { read: 30, write: 10 } },
        cost: 0.1,
      }),
    ];
    const result = computeSessionMetrics(items, 'completed');
    expect(result.totalTokens).toEqual({
      input: 300,
      output: 150,
      reasoning: 30,
      cacheRead: 50,
      cacheWrite: 15,
    });
    expect(result.totalCost).toBeCloseTo(0.15);
  });

  it('clamps negative token and cost totals to 0', () => {
    const items = [
      makeItem('message', {
        role: 'assistant',
        time: { created: 1000 },
        tokens: {
          input: -10,
          output: -20,
          reasoning: -30,
          cache: { read: -40, write: -50 },
        },
        cost: -0.05,
      }),
    ];
    const result = computeSessionMetrics(items, 'completed');
    expect(result.totalTokens).toEqual({
      input: 0,
      output: 0,
      reasoning: 0,
      cacheRead: 0,
      cacheWrite: 0,
    });
    expect(result.totalCost).toBe(0);
  });

  it('counts compaction parts', () => {
    const items = [
      makeItem('part', { type: 'compaction', auto: true }),
      makeItem('part', { type: 'compaction', auto: false }),
      makeItem('part', { type: 'compaction', auto: true }),
    ];
    const result = computeSessionMetrics(items, 'completed');
    expect(result.compactionCount).toBe(3);
    expect(result.autoCompactionCount).toBe(2);
  });

  it('computes session duration from session timestamps', () => {
    const items = [makeItem('session', { time: { created: 1000, updated: 61000 } })];
    const result = computeSessionMetrics(items, 'completed');
    expect(result.sessionDurationMs).toBe(60000);
  });

  it('computes time to first response', () => {
    const items = [
      makeItem('message', { role: 'user', time: { created: 1000 } }),
      makeItem('message', {
        role: 'assistant',
        time: { created: 2500 },
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        cost: 0,
      }),
    ];
    const result = computeSessionMetrics(items, 'completed');
    expect(result.timeToFirstResponseMs).toBe(1500);
    expect(result.metricsBounded).toBe(false);
  });

  it('states a partial item set and omits a time to first response it cannot know', () => {
    const items = [
      makeItem('message', { role: 'user', time: { created: 6_000_000 } }),
      makeItem('message', {
        role: 'assistant',
        time: { created: 6_000_500 },
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        cost: 0,
      }),
    ];
    const result = computeSessionMetrics(items, 'completed', { bounded: true });
    // A partial item set holds no first message, so no response time is reported.
    expect(result.timeToFirstResponseMs).toBeUndefined();
    expect(result.metricsBounded).toBe(true);
    expect(result.totalTurns).toBe(1);
  });

  it('extracts platform from kilo_meta and ignores client-supplied orgId', () => {
    const items = [makeItem('kilo_meta', { platform: 'vscode', orgId: 'org-123' })];
    const result = computeSessionMetrics(items, 'completed');
    expect(result.platform).toBe('vscode');
    expect('organizationId' in result).toBe(false);
  });

  it('normalizes whitespace and case for known platforms', () => {
    const result = computeSessionMetrics(
      [makeItem('kilo_meta', { platform: '  VSCODE  ' })],
      'completed'
    );
    expect(result.platform).toBe('vscode');
  });

  it('collapses arbitrary, empty, whitespace-only, oversized, and prototype-key platforms', () => {
    const platforms = [
      '',
      '   ',
      'not-a-real-platform',
      '__proto__',
      'constructor',
      'x'.repeat(256),
    ];
    for (const platform of platforms) {
      const result = computeSessionMetrics([makeItem('kilo_meta', { platform })], 'completed');
      expect(result.platform).toBe('unknown');
    }
  });

  it('bounds emitted platform cardinality to known platforms plus unknown', () => {
    const seen = new Set<string>();
    for (const platform of KNOWN_SESSION_PLATFORMS) {
      seen.add(computeSessionMetrics([makeItem('kilo_meta', { platform })], 'completed').platform);
    }
    for (let i = 0; i < 25; i++) {
      seen.add(
        computeSessionMetrics(
          [makeItem('kilo_meta', { platform: `client-${i}-${'y'.repeat(64)}` })],
          'completed'
        ).platform
      );
    }
    for (const platform of seen) {
      expect(
        (KNOWN_SESSION_PLATFORMS as readonly string[]).includes(platform) || platform === 'unknown'
      ).toBe(true);
    }
    expect(seen.size).toBeLessThanOrEqual(KNOWN_SESSION_PLATFORMS.length + 1);
  });

  it('emits normalized, bounded platform to the telemetry sink and Analytics Engine label', async () => {
    // Computed at runtime so this package's typecheck does not pull the sibling service's Env types.
    const analyticsModulePath = '../../../o11y/src/session-metrics-analytics';
    const { writeSessionMetricsDataPoint } = await vi.importActual<{
      writeSessionMetricsDataPoint: (
        params: SessionMetricsParams,
        env: unknown,
        waitUntil: (promise: Promise<unknown>) => void
      ) => void;
    }>(analyticsModulePath);

    function emitCaptured(platform: string) {
      const metrics = computeSessionMetrics([makeItem('kilo_meta', { platform })], 'completed');
      const params = SessionMetricsParamsSchema.parse({
        kiloUserId: 'user-1',
        sessionId: 'session-1',
        ingestVersion: 1,
        ...metrics,
      });
      const aePoints: Array<{ indexes?: string[]; blobs?: string[] }> = [];
      const streamRecords: Array<{ platform?: string }> = [];
      const pending: Promise<unknown>[] = [];
      const env = {
        O11Y_SESSION_METRICS: {
          writeDataPoint: (point: { indexes?: string[]; blobs?: string[] }) => {
            aePoints.push(point);
          },
        },
        SESSION_METRICS_STREAM: {
          send: (records: Array<{ platform?: string }>) => {
            streamRecords.push(...records);
            return Promise.resolve();
          },
        },
      };
      writeSessionMetricsDataPoint(params, env, promise => pending.push(promise));
      return { aePoints, streamRecords, pending };
    }

    const cases: Array<{ platform: string; expected: string }> = [
      { platform: 'cli', expected: 'cli' },
      { platform: '  VSCODE  ', expected: 'vscode' },
      ...['not-a-real-platform', '__proto__', 'constructor', 'x'.repeat(256), '', '   '].map(
        platform => ({ platform, expected: 'unknown' })
      ),
      ...Array.from({ length: 25 }, (_, i) => ({
        platform: `client-${i}-${'y'.repeat(64)}`,
        expected: 'unknown',
      })),
    ];
    const aeIndexes = new Set<string>();
    const streamPlatforms = new Set<string>();
    for (const { platform, expected } of cases) {
      const { aePoints, streamRecords, pending } = emitCaptured(platform);
      await Promise.all(pending);
      expect(aePoints).toHaveLength(1);
      expect(streamRecords).toHaveLength(1);
      const [point] = aePoints;
      const [record] = streamRecords;
      expect(point?.indexes).toEqual([expected]);
      expect(point?.blobs?.[1]).toBe(expected);
      expect(record?.platform).toBe(expected);
      aeIndexes.add(point?.indexes?.[0] ?? '');
      streamPlatforms.add(record?.platform ?? '');
    }
    expect(aeIndexes).toEqual(new Set(['cli', 'vscode', 'unknown']));
    expect(streamPlatforms).toEqual(new Set(['cli', 'vscode', 'unknown']));
    expect(aeIndexes.size).toBeLessThanOrEqual(KNOWN_SESSION_PLATFORMS.length + 1);
  });

  it('tracks errors by type from assistant messages', () => {
    const items = [
      makeItem('message', {
        role: 'assistant',
        time: { created: 1000 },
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        cost: 0,
        error: { name: 'APIError', data: { message: 'rate limited' } },
      }),
      makeItem('message', {
        role: 'assistant',
        time: { created: 2000 },
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        cost: 0,
        error: { name: 'MessageOutputLengthError', data: {} },
      }),
      makeItem('message', { role: 'assistant', error: { name: 'UnknownError' } }),
    ];
    const result = computeSessionMetrics(items, 'completed');
    expect(result.totalErrors).toBe(3);
    expect(result.errorsByType).toEqual({
      APIError: 1,
      MessageOutputLengthError: 1,
      UnknownError: 1,
    });
  });

  it('reads independently present assistant message fields', () => {
    const items = [
      makeItem('message', { role: 'assistant', cost: 0.25 }),
      makeItem('message', { role: 'assistant', tokens: { input: 5 } }),
      makeItem('message', { role: 'assistant', time: { created: 2000 } }),
    ];
    const result = computeSessionMetrics(items, 'completed');
    expect(result.totalCost).toBeCloseTo(0.25);
    expect(result.totalTokens.input).toBe(5);
    expect(result.timeToFirstResponseMs).toBeUndefined();
  });

  it('counts tool parts with omitted input', () => {
    const items = [
      makeItem('part', {
        type: 'tool',
        tool: 'bash',
        state: { status: 'completed' },
      }),
      makeItem('part', {
        type: 'tool',
        tool: 'bash',
        state: { status: 'error' },
      }),
    ];
    const result = computeSessionMetrics(items, 'completed');
    expect(result.toolCallsByType).toEqual({ bash: 2 });
    expect(result.toolErrorsByType).toEqual({ bash: 1 });
    expect(result.totalErrors).toBe(1);
  });

  describe('termination reason', () => {
    it('uses explicit close reason when provided', () => {
      const result = computeSessionMetrics([], 'completed');
      expect(result.terminationReason).toBe('completed');
    });

    it('uses interrupted close reason', () => {
      const result = computeSessionMetrics([], 'interrupted');
      expect(result.terminationReason).toBe('interrupted');
    });

    it('uses error close reason', () => {
      const result = computeSessionMetrics([], 'error');
      expect(result.terminationReason).toBe('error');
    });

    it('uses abandoned close reason', () => {
      const result = computeSessionMetrics([], 'abandoned');
      expect(result.terminationReason).toBe('abandoned');
    });

    it('uses unknown close reason', () => {
      const result = computeSessionMetrics([], 'unknown');
      expect(result.terminationReason).toBe('unknown');
    });
  });

  it('handles malformed item_data gracefully', () => {
    const items = [
      { item_type: 'message', item_data: 'not json' },
      { item_type: 'message', item_data: 'null' },
      makeItem('message', { role: 'user', time: { created: 1000 } }),
    ];
    const result = computeSessionMetrics(items, 'completed');
    expect(result.totalTurns).toBe(1);
  });

  it('reports malformed and schema-invalid rows once with bounded sanitized counts', () => {
    const logs = captureLogs();
    try {
      const items = [
        { item_type: 'message', item_data: 'not json secret-json-token' },
        { item_type: 'message', item_data: '{broken secret-json-token-2' },
        makeItem('kilo_meta', { platform: 123, orgId: 'secret-kilo-org' }),
        makeItem('session', { time: { created: 'bad', secret: 'secret-session' } }),
        makeItem('message', {
          role: 'user',
          time: { created: 'bad' },
          secret: 'secret-user-message',
        }),
        makeItem('message', {
          role: 'assistant',
          cost: 'bad',
          secret: 'secret-assistant-message',
        }),
        { item_type: 'message', item_data: 'null' },
        { item_type: 'message', item_data: '["secret-message-array"]' },
        makeItem('part', {
          type: 'tool',
          tool: 'read_file',
          state: { status: 'unknown', secret: 'secret-tool-part' },
        }),
        makeItem('part', { type: 'compaction', auto: 'yes', secret: 'secret-compaction-part' }),
        { item_type: 'part', item_data: 'null' },
        { item_type: 'part', item_data: '"secret-part-string"' },
        // Supported-but-unmeasured and unknown discriminants stay intentionally ignored.
        makeItem('message', { role: 'system', secret: 'ignored-role' }),
        makeItem('part', { type: 'text', text: 'ignored-text' }),
        makeItem('part', { type: 'unknown_part', secret: 'ignored-type' }),
        // Valid rows keep contributing exactly as before.
        makeItem('kilo_meta', { platform: 'cli' }),
        makeItem('session', { time: { created: 1000, updated: 3000 } }),
        makeItem('message', { role: 'user', time: { created: 1000 } }),
        makeItem('message', {
          role: 'assistant',
          time: { created: 2000 },
          tokens: { input: 5, output: 2, reasoning: 1, cache: { read: 1, write: 1 } },
          cost: 0.25,
        }),
        makeItem('part', {
          type: 'tool',
          tool: 'bash',
          state: { status: 'completed', input: {} },
        }),
        makeItem('part', { type: 'compaction', auto: true }),
        makeItem('part', { type: 'step-finish', tokens: { input: 1, output: 1 } }),
      ];

      const result = computeSessionMetrics(items, 'completed');

      expect(logs.calls).toEqual([
        [
          'computeSessionMetrics skipped invalid session metric rows',
          {
            skippedRows: 12,
            skippedByCategory: {
              malformed_json: 2,
              invalid_kilo_meta: 1,
              invalid_session: 1,
              invalid_user_message: 1,
              invalid_assistant_message: 1,
              invalid_message: 2,
              invalid_tool_part: 1,
              invalid_compaction_part: 1,
              invalid_part: 2,
            },
          },
        ],
      ]);
      expectNoLeak(logs.calls, [
        'secret-json-token',
        'secret-json-token-2',
        'secret-kilo-org',
        'secret-session',
        'secret-user-message',
        'secret-assistant-message',
        'secret-message-array',
        'secret-tool-part',
        'secret-compaction-part',
        'secret-part-string',
        'ignored-role',
        'ignored-type',
      ]);

      expect(result.platform).toBe('cli');
      expect(result.sessionDurationMs).toBe(2000);
      expect(result.timeToFirstResponseMs).toBe(1000);
      expect(result.totalTurns).toBe(1);
      expect(result.totalSteps).toBe(1);
      expect(result.totalTokens).toEqual({
        input: 5,
        output: 2,
        reasoning: 1,
        cacheRead: 1,
        cacheWrite: 1,
      });
      expect(result.totalCost).toBeCloseTo(0.25);
      expect(result.totalErrors).toBe(0);
      expect(result.toolCallsByType).toEqual({ bash: 1 });
      expect(result.compactionCount).toBe(1);
      expect(result.autoCompactionCount).toBe(1);
    } finally {
      logs.restore();
    }
  });

  it('emits no skip warning for clean supported input', () => {
    const logs = captureLogs();
    try {
      const items = [
        makeItem('kilo_meta', { platform: 'vscode' }),
        makeItem('session', { time: { created: 1000, updated: 2000 } }),
        makeItem('message', { role: 'user', time: { created: 1000 } }),
        makeItem('message', { role: 'assistant', time: { created: 1500 }, cost: 0.1 }),
        makeItem('message', { role: 'system' }),
        makeItem('part', { type: 'step-finish' }),
        makeItem('part', { type: 'text', text: 'hello' }),
      ];
      const result = computeSessionMetrics(items, 'completed');

      expect(logs.calls).toHaveLength(0);
      expect(result.totalTurns).toBe(1);
      expect(result.totalSteps).toBe(1);
      expect(result.platform).toBe('vscode');
    } finally {
      logs.restore();
    }
  });

  it('ignores non-object and unknown-discriminant messages and parts', () => {
    const items = [
      { item_type: 'message', item_data: 'null' },
      { item_type: 'message', item_data: '[1,2]' },
      { item_type: 'message', item_data: '42' },
      makeItem('message', { role: 'system', time: { created: 1000 } }),
      { item_type: 'part', item_data: 'null' },
      { item_type: 'part', item_data: '[]' },
      makeItem('part', { type: 'text', text: 'ignored' }),
    ];
    const result = computeSessionMetrics(items, 'completed');
    expect(result.totalTurns).toBe(0);
    expect(result.totalSteps).toBe(0);
    expect(result.totalErrors).toBe(0);
    expect(result.toolCallsByType).toEqual({});
    expect(result.compactionCount).toBe(0);
  });

  it('dispatches on role and type without speculative Zod parses', () => {
    zodSafeParseCalls.count = 0;
    const items = [
      { item_type: 'message', item_data: 'null' },
      { item_type: 'message', item_data: '[1,2]' },
      makeItem('message', { role: 'system', time: { created: 1000 } }),
      makeItem('message', { role: 'user', time: { created: 1000 } }),
      makeItem('message', {
        role: 'assistant',
        time: { created: 1500 },
        tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
        cost: 0.1,
      }),
      { item_type: 'part', item_data: 'null' },
      makeItem('part', { type: 'step-finish', tokens: { input: 1, output: 1 } }),
      makeItem('part', { type: 'text', text: 'ignored' }),
      makeItem('part', {
        type: 'tool',
        tool: 'read_file',
        state: { status: 'completed', input: {} },
      }),
      makeItem('part', { type: 'compaction', auto: true }),
    ];

    const result = computeSessionMetrics(items, 'completed');
    expect(result.totalTurns).toBe(1);
    expect(result.totalSteps).toBe(1);
    expect(result.compactionCount).toBe(1);
    expect(result.toolCallsByType).toEqual({ read_file: 1 });
    // Only user, assistant, tool part, and compaction part are parsed.
    expect(zodSafeParseCalls.count).toBe(4);
  });

  it('clamps negative session duration to 0', () => {
    const items = [makeItem('session', { time: { created: 61000, updated: 1000 } })];
    const result = computeSessionMetrics(items, 'completed');
    expect(result.sessionDurationMs).toBe(0);
  });

  it('returns undefined timeToFirstResponseMs with only user messages', () => {
    const items = [
      makeItem('message', { role: 'user', time: { created: 1000 } }),
      makeItem('message', { role: 'user', time: { created: 2000 } }),
    ];
    const result = computeSessionMetrics(items, 'completed');
    expect(result.timeToFirstResponseMs).toBeUndefined();
  });

  it('returns undefined timeToFirstResponseMs with only assistant messages', () => {
    const items = [
      makeItem('message', {
        role: 'assistant',
        time: { created: 1000 },
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        cost: 0,
      }),
    ];
    const result = computeSessionMetrics(items, 'completed');
    expect(result.timeToFirstResponseMs).toBeUndefined();
  });

  it('uses last kilo_meta for platform without trusting client orgId', () => {
    const items = [
      makeItem('kilo_meta', { platform: 'vscode', orgId: 'org-1' }),
      makeItem('kilo_meta', { platform: 'cli', orgId: 'org-2' }),
    ];
    const result = computeSessionMetrics(items, 'completed');
    expect(result.platform).toBe('cli');
    expect('organizationId' in result).toBe(false);
  });

  it('uses last session item for duration timestamps', () => {
    const items = [
      makeItem('session', { time: { created: 1000, updated: 2000 } }),
      makeItem('session', { time: { created: 5000, updated: 10000 } }),
    ];
    const result = computeSessionMetrics(items, 'completed');
    expect(result.sessionDurationMs).toBe(5000);
  });

  it('clamps timeToFirstResponseMs to 0 when assistant precedes user', () => {
    const items = [
      makeItem('message', { role: 'user', time: { created: 5000 } }),
      makeItem('message', {
        role: 'assistant',
        time: { created: 1000 },
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        cost: 0,
      }),
    ];
    const result = computeSessionMetrics(items, 'completed');
    expect(result.timeToFirstResponseMs).toBe(0);
  });
});

describe('computeSessionMetrics cost aggregation', () => {
  it('aggregates cost and token metrics independently', () => {
    const items = [
      makeItem('message', {
        role: 'assistant',
        time: { created: 1000 },
        tokens: { input: 100, output: 50, reasoning: 10, cache: { read: 20, write: 5 } },
        cost: -100,
      }),
      makeItem('message', {
        role: 'assistant',
        time: { created: 2000 },
        tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
        cost: 0.05,
      }),
    ];
    const result = computeSessionMetrics(items, 'completed');
    expect(result.totalCost).toBeCloseTo(0.05);
    expect(result.totalTokens.input).toBe(110);
    expect(result.totalErrors).toBe(0);
  });

  it('uses bounded per-message cost contributions', () => {
    const items = [
      makeItem('message', {
        role: 'assistant',
        time: { created: 1000 },
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        cost: 0.5,
      }),
      makeItem('message', {
        role: 'assistant',
        time: { created: 2000 },
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        cost: -1000,
      }),
    ];
    expect(computeSessionMetrics(items, 'completed').totalCost).toBeCloseTo(0.5);
  });

  it('applies the per-message cost maximum', () => {
    const items = [
      makeItem('message', {
        role: 'assistant',
        time: { created: 1000 },
        tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
        cost: 1e308,
      }),
    ];
    expect(computeSessionMetrics(items, 'completed').totalCost).toBe(1000);
  });

  it('uses non-negative token contributions', () => {
    const items = [
      makeItem('message', {
        role: 'assistant',
        time: { created: 1000 },
        tokens: { input: 100, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        cost: 0,
      }),
      makeItem('message', {
        role: 'assistant',
        time: { created: 2000 },
        tokens: { input: -500, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        cost: 0,
      }),
    ];
    expect(computeSessionMetrics(items, 'completed').totalTokens.input).toBe(100);
  });

  it('allows aggregate cost above the per-message maximum', () => {
    const items = [
      makeItem('message', {
        role: 'assistant',
        time: { created: 1000 },
        tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
        cost: 5000,
      }),
      makeItem('message', {
        role: 'assistant',
        time: { created: 2000 },
        tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
        cost: 500,
      }),
    ];
    expect(computeSessionMetrics(items, 'completed').totalCost).toBe(1500);
  });
});

describe('clampAssistantCostUsd', () => {
  it('passes normal costs through', () => {
    expect(clampAssistantCostUsd(0.05)).toBe(0.05);
  });

  it('normalizes assistant-message cost values', () => {
    expect(clampAssistantCostUsd(-0.5)).toBe(0);
    expect(clampAssistantCostUsd(Number.NaN)).toBe(0);
    expect(clampAssistantCostUsd(Number.POSITIVE_INFINITY)).toBe(0);
  });

  it('applies the maximum assistant-message cost', () => {
    expect(clampAssistantCostUsd(5000)).toBe(1000);
  });
});

function assistantMessage(cost: number) {
  return makeItem('message', {
    role: 'assistant',
    time: { created: 1000 },
    tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
    cost,
  });
}

describe('storedAssistantMessageCostUsd', () => {
  it('reads an inline assistant message body', () => {
    expect(
      storedAssistantMessageCostUsd({ ...assistantMessage(0.15), item_data_r2_key: null })
    ).toBeCloseTo(0.15);
  });

  it('contributes nothing for an offloaded body', () => {
    expect(storedAssistantMessageCostUsd({ item_data: '{}', item_data_r2_key: 'items/blob' })).toBe(
      0
    );
  });

  it('contributes nothing for a missing, user or malformed row', () => {
    expect(storedAssistantMessageCostUsd(undefined)).toBe(0);
    expect(
      storedAssistantMessageCostUsd({
        item_data: JSON.stringify({ role: 'user', time: { created: 1000 } }),
        item_data_r2_key: null,
      })
    ).toBe(0);
    expect(storedAssistantMessageCostUsd({ item_data: 'not json', item_data_r2_key: null })).toBe(
      0
    );
  });

  it('applies the maximum message cost', () => {
    const row = { ...assistantMessage(1e308), item_data_r2_key: null };
    expect(storedAssistantMessageCostUsd(row)).toBe(MAX_ASSISTANT_COST_USD);
  });
});

describe('assistantMessageCostUsd', () => {
  it('reads the cost of an in-memory assistant message', () => {
    expect(assistantMessageCostUsd(JSON.parse(assistantMessage(0.4).item_data))).toBeCloseTo(0.4);
  });

  it('contributes nothing for other item shapes', () => {
    expect(assistantMessageCostUsd({ role: 'user', time: { created: 1000 } })).toBe(0);
    expect(assistantMessageCostUsd(undefined)).toBe(0);
  });

  it('returns zero without parsing non-assistant payloads', () => {
    zodSafeParseCalls.count = 0;
    expect(assistantMessageCostUsd(null)).toBe(0);
    expect(assistantMessageCostUsd([])).toBe(0);
    expect(assistantMessageCostUsd('assistant')).toBe(0);
    expect(assistantMessageCostUsd({ role: 'user', time: { created: 1000 } })).toBe(0);
    expect(zodSafeParseCalls.count).toBe(0);
  });
});

describe('storedMessageCostUsd', () => {
  it('uses the contribution stored beside the body', () => {
    expect(
      storedMessageCostUsd({ cost_usd: 0.15, legacy_item_data: null, item_data_r2_key: null })
    ).toBeCloseTo(0.15);
    // The stored value decides, whatever a later body would parse to.
    expect(
      storedMessageCostUsd({
        cost_usd: 0,
        legacy_item_data: assistantMessage(0.4).item_data,
        item_data_r2_key: null,
      })
    ).toBe(0);
  });

  it('reads the body of a row stored before the column', () => {
    expect(
      storedMessageCostUsd({
        cost_usd: null,
        legacy_item_data: assistantMessage(0.25).item_data,
        item_data_r2_key: null,
      })
    ).toBeCloseTo(0.25);
    expect(
      storedMessageCostUsd({
        cost_usd: null,
        legacy_item_data: '{}',
        item_data_r2_key: 'items/blob',
      })
    ).toBe(0);
  });

  it('contributes nothing for a missing row or one without a body to read', () => {
    expect(storedMessageCostUsd(undefined)).toBe(0);
    expect(
      storedMessageCostUsd({ cost_usd: null, legacy_item_data: null, item_data_r2_key: null })
    ).toBe(0);
  });
});

describe('adjustRunningAssistantCostUsd', () => {
  it('replaces the previous contribution with the next one', () => {
    expect(adjustRunningAssistantCostUsd(0.5, 0.25, 0.4)).toBeCloseTo(0.65);
  });

  it('subtracts a removed contribution and never goes negative', () => {
    expect(adjustRunningAssistantCostUsd(0.25, 0.25, 0)).toBe(0);
    expect(adjustRunningAssistantCostUsd(0.1, 0.5, 0)).toBe(0);
  });

  it('matches the total over the stored contributions across replacements', () => {
    const rows = new Map<string, number>([
      ['a', 0.25],
      ['b', 0.125],
    ]);
    let running = [...rows.values()].reduce((sum, cost) => sum + cost, 0);
    for (const [id, cost] of [
      ['a', 0.5],
      ['b', 0.0625],
      ['c', 0.25],
    ] as const) {
      const previous = rows.get(id) ?? 0;
      rows.set(id, cost);
      running = adjustRunningAssistantCostUsd(running, previous, cost);
    }
    expect(running).toBeCloseTo(
      [...rows.values()].reduce((sum, cost) => sum + cost, 0),
      10
    );
  });
});

describe('runningAssistantCostMicrodollars', () => {
  it('converts a running USD total to the stored column value', () => {
    expect(runningAssistantCostMicrodollars(0.15)).toBe(150_000);
    expect(runningAssistantCostMicrodollars(-1)).toBe(0);
  });
});

function baseDecideArgs(overrides: Partial<DecideLivePersistArgs> = {}): DecideLivePersistArgs {
  return {
    nowMs: 100_000,
    wroteActivityItem: false,
    wroteAssistantMessageItem: false,
    idleTransition: false,
    lastActivityValueMs: 100_000,
    lastActivityPersistedAtMs: null,
    lastActivityPersistedValueMs: null,
    currentCostMicrodollars: null,
    lastCostPersistedAtMs: null,
    lastCostPersistedMicrodollars: null,
    ...overrides,
  };
}

describe('missingActivityReason', () => {
  const base = {
    decision: { persistActivity: false, persistCost: false },
    currentCostMicrodollars: null,
    lastActivityPersistedValueMs: null,
    activityPersistInFlight: false,
    isClonedSession: false,
    hasStoredActivityItem: true,
    idleTransition: false,
    hadPriorStatus: false,
  };

  it('reports cost recorded with no activity ever written', () => {
    expect(
      missingActivityReason({
        ...base,
        decision: { persistActivity: false, persistCost: true },
        currentCostMicrodollars: 500,
      })
    ).toBe('cost_without_activity');
  });

  it('reports a completed turn with stored messages and no activity ever written', () => {
    expect(missingActivityReason({ ...base, idleTransition: true, hadPriorStatus: true })).toBe(
      'turn_without_activity'
    );
  });

  it('stays silent when activity is written now, already persisted, or in flight', () => {
    expect(
      missingActivityReason({
        ...base,
        decision: { persistActivity: true, persistCost: true },
        currentCostMicrodollars: 500,
        idleTransition: true,
        hadPriorStatus: true,
      })
    ).toBeNull();
    expect(
      missingActivityReason({
        ...base,
        decision: { persistActivity: false, persistCost: true },
        currentCostMicrodollars: 500,
        lastActivityPersistedValueMs: 90_000,
        idleTransition: true,
        hadPriorStatus: true,
      })
    ).toBeNull();
    expect(
      missingActivityReason({
        ...base,
        decision: { persistActivity: false, persistCost: true },
        currentCostMicrodollars: 500,
        activityPersistInFlight: true,
        idleTransition: true,
        hadPriorStatus: true,
      })
    ).toBeNull();
  });

  it('stays silent for empty busy->idle turns, cloned sessions, fresh sessions, and zero cost', () => {
    expect(
      missingActivityReason({
        ...base,
        idleTransition: true,
        hadPriorStatus: true,
        hasStoredActivityItem: false,
      })
    ).toBeNull();
    expect(
      missingActivityReason({
        ...base,
        decision: { persistActivity: false, persistCost: true },
        currentCostMicrodollars: 500,
        isClonedSession: true,
        idleTransition: true,
        hadPriorStatus: true,
      })
    ).toBeNull();
    expect(missingActivityReason({ ...base, idleTransition: true })).toBeNull();
    expect(
      missingActivityReason({
        ...base,
        decision: { persistActivity: false, persistCost: true },
        currentCostMicrodollars: 0,
      })
    ).toBeNull();
    expect(missingActivityReason(base)).toBeNull();
  });
});

describe('decideLivePersist', () => {
  it('no-ops when nothing was written and cost was not computed', () => {
    expect(decideLivePersist(baseDecideArgs())).toEqual({
      persistActivity: false,
      persistCost: false,
    });
  });

  it('persists activity on first activity write', () => {
    expect(
      decideLivePersist(baseDecideArgs({ wroteActivityItem: true, lastActivityValueMs: 50_000 }))
    ).toEqual({ persistActivity: true, persistCost: false });
  });

  it('throttles activity within 15s', () => {
    expect(
      decideLivePersist(
        baseDecideArgs({
          nowMs: 100_000,
          wroteActivityItem: true,
          lastActivityValueMs: 100_000,
          lastActivityPersistedAtMs: 90_000,
          lastActivityPersistedValueMs: 90_000,
        })
      )
    ).toEqual({ persistActivity: false, persistCost: false });
  });

  it('allows activity after 15s when value is newer', () => {
    expect(
      decideLivePersist(
        baseDecideArgs({
          nowMs: 110_000,
          wroteActivityItem: true,
          lastActivityValueMs: 110_000,
          lastActivityPersistedAtMs: 90_000,
          lastActivityPersistedValueMs: 90_000,
        })
      )
    ).toEqual({ persistActivity: true, persistCost: false });
  });

  it('blocks activity when candidate value is not newer (monotonic)', () => {
    expect(
      decideLivePersist(
        baseDecideArgs({
          nowMs: 200_000,
          wroteActivityItem: true,
          lastActivityValueMs: 50_000,
          lastActivityPersistedAtMs: 10_000,
          lastActivityPersistedValueMs: 50_000,
        })
      )
    ).toEqual({ persistActivity: false, persistCost: false });
  });

  it('persists cost on first assistant message when cost differs', () => {
    expect(
      decideLivePersist(
        baseDecideArgs({
          wroteAssistantMessageItem: true,
          currentCostMicrodollars: 150_000,
        })
      )
    ).toEqual({ persistActivity: false, persistCost: true });
  });

  it('throttles cost within 30s even with assistant message', () => {
    expect(
      decideLivePersist(
        baseDecideArgs({
          nowMs: 100_000,
          wroteAssistantMessageItem: true,
          currentCostMicrodollars: 200_000,
          lastCostPersistedAtMs: 80_000,
          lastCostPersistedMicrodollars: 100_000,
        })
      )
    ).toEqual({ persistActivity: false, persistCost: false });
  });

  it('allows cost after 30s when value changed', () => {
    expect(
      decideLivePersist(
        baseDecideArgs({
          nowMs: 120_000,
          wroteAssistantMessageItem: true,
          currentCostMicrodollars: 200_000,
          lastCostPersistedAtMs: 80_000,
          lastCostPersistedMicrodollars: 100_000,
        })
      )
    ).toEqual({ persistActivity: false, persistCost: true });
  });

  it('skips cost when microdollars unchanged', () => {
    expect(
      decideLivePersist(
        baseDecideArgs({
          wroteAssistantMessageItem: true,
          currentCostMicrodollars: 100_000,
          lastCostPersistedMicrodollars: 100_000,
        })
      )
    ).toEqual({ persistActivity: false, persistCost: false });
  });

  it('skips cost when recomputed value decreased (monotonic, matches SQL CASE)', () => {
    expect(
      decideLivePersist(
        baseDecideArgs({
          wroteAssistantMessageItem: true,
          currentCostMicrodollars: 50_000,
          lastCostPersistedMicrodollars: 100_000,
        })
      )
    ).toEqual({ persistActivity: false, persistCost: false });
  });

  it('skips decreased cost even on idleTransition', () => {
    expect(
      decideLivePersist(
        baseDecideArgs({
          idleTransition: true,
          currentCostMicrodollars: 80_000,
          lastCostPersistedMicrodollars: 100_000,
        })
      )
    ).toEqual({ persistActivity: false, persistCost: false });
  });

  it('persists cost 0 when never persisted before (null last → -1)', () => {
    expect(
      decideLivePersist(
        baseDecideArgs({
          wroteAssistantMessageItem: true,
          currentCostMicrodollars: 0,
          lastCostPersistedMicrodollars: null,
        })
      )
    ).toEqual({ persistActivity: false, persistCost: true });
  });

  it('forces cost on idleTransition without assistant message or throttle window', () => {
    expect(
      decideLivePersist(
        baseDecideArgs({
          nowMs: 100_000,
          idleTransition: true,
          currentCostMicrodollars: 250_000,
          lastCostPersistedAtMs: 99_000,
          lastCostPersistedMicrodollars: 100_000,
        })
      )
    ).toEqual({ persistActivity: false, persistCost: true });
  });

  it('does not persist cost when currentCostMicrodollars is null', () => {
    expect(
      decideLivePersist(
        baseDecideArgs({
          wroteAssistantMessageItem: true,
          idleTransition: true,
          currentCostMicrodollars: null,
        })
      )
    ).toEqual({ persistActivity: false, persistCost: false });
  });

  it('can fire both activity and cost in one decision', () => {
    expect(
      decideLivePersist(
        baseDecideArgs({
          wroteActivityItem: true,
          wroteAssistantMessageItem: true,
          lastActivityValueMs: 100_000,
          currentCostMicrodollars: 50_000,
        })
      )
    ).toEqual({ persistActivity: true, persistCost: true });
  });
});

describe('terminationReasonForClose', () => {
  it.each(['completed', 'error', 'interrupted'] as const)(
    'keeps the %s close reason unchanged',
    reason => {
      expect(terminationReasonForClose(reason)).toBe(reason);
    }
  );

  it('counts a superseded handoff as a completed turn', () => {
    expect(terminationReasonForClose('superseded')).toBe('completed');
  });
});

type AssertEqual<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : never;

describe('session metrics schema contract', () => {
  it('derives TerminationReason from the shared schema enum', () => {
    const canonical: AssertEqual<TerminationReason, (typeof TerminationReasons)[number]> = true;
    expect(canonical).toBe(true);
  });

  it('types every emitted field from SessionMetricsParams', () => {
    const canonical: AssertEqual<
      SessionMetrics,
      Omit<
        SessionMetricsParams,
        'kiloUserId' | 'sessionId' | 'organizationId' | 'model' | 'ingestVersion'
      >
    > = true;
    expect(canonical).toBe(true);
  });

  it('emits payloads accepted by SessionMetricsParamsSchema', () => {
    const parsed = SessionMetricsParamsSchema.safeParse({
      kiloUserId: 'user_123',
      sessionId: 'session_123',
      model: 'test-model',
      ingestVersion: 0,
      ...computeSessionMetrics([], 'completed'),
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.organizationId).toBe('');
      expect(parsed.data.metricsBounded).toBe(false);
      expect(parsed.data.terminationReason).toBe('completed');
    }
  });

  it('rejects oversized model ids in SessionMetricsParamsSchema', () => {
    const base = {
      kiloUserId: 'user_123',
      sessionId: 'session_123',
      ingestVersion: 0,
      ...computeSessionMetrics([], 'completed'),
    };
    expect(
      SessionMetricsParamsSchema.safeParse({
        ...base,
        model: 'm'.repeat(MAX_SESSION_MODEL_ID_LENGTH),
      }).success
    ).toBe(true);
    expect(
      SessionMetricsParamsSchema.safeParse({
        ...base,
        model: 'm'.repeat(MAX_SESSION_MODEL_ID_LENGTH + 1),
      }).success
    ).toBe(false);
  });
});
