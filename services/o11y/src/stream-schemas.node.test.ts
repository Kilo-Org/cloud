import { ApiMetricsParamsSchema } from '@kilocode/app-shared/observability';
import { describe, expect, it } from 'vitest';
import { SessionMetricsParamsSchema } from './session-metrics-schema';
import { writeApiMetricsDataPoint } from './o11y-analytics';
import { writeSessionMetricsDataPoint } from './session-metrics-analytics';
import {
  API_METRICS_STREAM_SCHEMA,
  SESSION_METRICS_STREAM_SCHEMA,
  STREAM_SCHEMAS,
  type StreamSchemaDescriptor,
} from './stream-schemas';

function captureStreamRecord(write: (env: Env, waitUntil: (p: Promise<unknown>) => void) => void) {
  const records: unknown[][] = [];
  const waitUntilPromises: Promise<unknown>[] = [];
  const aeDataPoints: AnalyticsEngineDataPoint[] = [];
  const env = {
    O11Y_API_METRICS: {
      writeDataPoint: (point: AnalyticsEngineDataPoint) => aeDataPoints.push(point),
    },
    O11Y_SESSION_METRICS: {
      writeDataPoint: (point: AnalyticsEngineDataPoint) => aeDataPoints.push(point),
    },
    API_METRICS_STREAM: {
      send: (batch: unknown[]) => {
        records.push(batch);
        return Promise.resolve();
      },
    },
    SESSION_METRICS_STREAM: {
      send: (batch: unknown[]) => {
        records.push(batch);
        return Promise.resolve();
      },
    },
  } as unknown as Env;
  write(env, promise => waitUntilPromises.push(promise));
  return { records, waitUntilPromises, aeDataPoints };
}

function assertConformsToSchema(record: Record<string, unknown>, schema: StreamSchemaDescriptor) {
  const fieldNames = schema.fields.map(field => field.name).sort();
  expect(Object.keys(record).sort()).toEqual(fieldNames);

  for (const field of schema.fields) {
    const value = record[field.name];
    if (!field.required) {
      if (value === undefined) continue;
    } else {
      expect(value, `required field ${field.name}`).toBeDefined();
    }
    const actualType = typeof value;
    const expectedType =
      field.type === 'string' ? 'string' : field.type === 'bool' ? 'boolean' : 'number';
    expect(actualType, `field ${field.name}`).toBe(expectedType);
    if (field.type.startsWith('int')) {
      expect(Number.isInteger(value as number), `field ${field.name} is integer`).toBe(true);
    }
  }
}

describe('metrics stream schema contracts', () => {
  it('registers each deployed stream name with its canonical descriptor', () => {
    expect(STREAM_SCHEMAS).toEqual({
      o11y_api_metrics_stream: API_METRICS_STREAM_SCHEMA,
      o11y_session_metrics_stream: SESSION_METRICS_STREAM_SCHEMA,
    });
  });

  it('emitted API metrics record conforms to the canonical descriptor', async () => {
    const params = ApiMetricsParamsSchema.parse({
      kiloUserId: 'user-1',
      isAnonymous: false,
      isStreaming: true,
      userByok: true,
      provider: 'anthropic',
      requestedModel: 'claude',
      resolvedModel: 'claude-sonnet',
      toolsAvailable: [],
      toolsUsed: [],
      ttfbMs: 120,
      completeRequestMs: 450,
      statusCode: 200,
    });
    const { records, waitUntilPromises } = captureStreamRecord((env, waitUntil) =>
      writeApiMetricsDataPoint(params, 'kilo-gateway', env, waitUntil)
    );
    await Promise.all(waitUntilPromises);

    expect(records).toHaveLength(1);
    const [record] = records[0] as [Record<string, unknown>];
    assertConformsToSchema(record, API_METRICS_STREAM_SCHEMA);
    expect(record).not.toHaveProperty('streamOutcome');
    expect(record.ttfb_ms).toBe(120);
    expect(record.is_error).toBe(false);
    expect(record.organization_id).toBeUndefined();
    expect(record.requested_model).toBe('claude');
    expect(record.mode).toBeUndefined();
    expect(record.is_streaming).toBe(true);
    expect(record.is_anonymous).toBe(false);
    expect(record.stream_outcome).toBeUndefined();
    expect(record.tools_available).toBe('[]');
    expect(record.tools_used).toBe('[]');
    expect(record.tools_available_count).toBe(0);
    expect(record.tools_used_count).toBe(0);
    expect(record.input_tokens).toBeUndefined();
    expect(record.output_tokens).toBeUndefined();
    expect(record.cache_write_tokens).toBeUndefined();
    expect(record.cache_hit_tokens).toBeUndefined();
    expect(record.total_tokens).toBeUndefined();
  });

  it('emitted API metrics record preserves populated optional attributes', async () => {
    const params = ApiMetricsParamsSchema.parse({
      kiloUserId: 'user-1',
      organizationId: 'org-1',
      isAnonymous: false,
      isStreaming: false,
      userByok: false,
      mode: 'build',
      provider: 'anthropic',
      inferenceProvider: 'anthropic',
      requestedModel: 'claude',
      resolvedModel: 'claude-sonnet',
      toolsAvailable: ['function:get_weather', 'function:searchDocs'],
      toolsUsed: ['function:searchDocs'],
      ttfbMs: 50,
      completeRequestMs: 200,
      statusCode: 502,
      streamOutcome: 'upstream_error',
      tokens: {
        inputTokens: 10,
        outputTokens: 20,
        cacheWriteTokens: 0,
        cacheHitTokens: 3,
        totalTokens: 30,
      },
    });
    const { records, waitUntilPromises } = captureStreamRecord((env, waitUntil) =>
      writeApiMetricsDataPoint(params, 'kilo-gateway', env, waitUntil)
    );
    await Promise.all(waitUntilPromises);

    expect(records).toHaveLength(1);
    const [record] = records[0] as [Record<string, unknown>];
    assertConformsToSchema(record, API_METRICS_STREAM_SCHEMA);
    expect(record).toMatchObject({
      requested_model: 'claude',
      mode: 'build',
      is_streaming: false,
      is_anonymous: false,
      stream_outcome: 'upstream_error',
      tools_available: '["function:get_weather","function:searchDocs"]',
      tools_used: '["function:searchDocs"]',
      tools_available_count: 2,
      tools_used_count: 1,
      input_tokens: 10,
      output_tokens: 20,
      cache_write_tokens: 0,
      cache_hit_tokens: 3,
      total_tokens: 30,
    });
    expect(record.organization_id).toBeUndefined();
    expect(record.kilo_user_id).toBe('');
    const serialized = JSON.stringify(record);
    expect(serialized).not.toContain('org-1');
    expect(serialized).not.toContain('user-1');
  });

  it('hashes the API metrics user ID in AE blob7 while redacting it from the stream', async () => {
    const makeParams = (kiloUserId: string) => ({
      ...ApiMetricsParamsSchema.parse({
        kiloUserId: 'user-1',
        isAnonymous: false,
        isStreaming: false,
        userByok: false,
        provider: 'anthropic',
        requestedModel: 'claude',
        resolvedModel: 'claude-sonnet',
        toolsAvailable: [],
        toolsUsed: [],
        ttfbMs: 10,
        completeRequestMs: 20,
        statusCode: 200,
      }),
      kiloUserId,
    });
    const write = async (kiloUserId: string) => {
      const { records, waitUntilPromises, aeDataPoints } = captureStreamRecord((env, waitUntil) =>
        writeApiMetricsDataPoint(makeParams(kiloUserId), 'kilo-gateway', env, waitUntil)
      );
      await Promise.all(waitUntilPromises);
      expect(aeDataPoints).toHaveLength(1);
      expect(records).toHaveLength(1);
      return {
        blob7: aeDataPoints[0].blobs?.[6],
        aeDataPoint: aeDataPoints[0],
        record: records[0][0] as Record<string, unknown>,
      };
    };

    const first = await write('user-1');
    expect(first.blob7).toBe('c6c289e49e9c05b2145860387b73bcb18df43fb09a1e4a4a9713c76c88bb541b');
    expect(first.blob7).toMatch(/^[0-9a-f]{64}$/);
    expect(first.record.kilo_user_id).toBe('');
    expect(JSON.stringify(first.record)).not.toContain('user-1');
    expect(JSON.stringify(first.aeDataPoint)).not.toContain('user-1');

    const second = await write('user-2');
    expect(second.blob7).toBe('d92b69cfb82cecab45c753f56002b2c0e6d01f132fe39f2c878858dc9528e10b');
    expect(second.blob7).not.toBe(first.blob7);

    const repeated = await write('user-1');
    expect(repeated.blob7).toBe(first.blob7);

    const empty = await write('');
    expect(empty.blob7).toBe('');
    expect(empty.record.kilo_user_id).toBe('');
  });

  it('bounds the API metrics organization label in AE blob9 and redacts it from the stream', async () => {
    const baseParams = ApiMetricsParamsSchema.parse({
      kiloUserId: 'user-1',
      isAnonymous: false,
      isStreaming: false,
      userByok: false,
      provider: 'anthropic',
      requestedModel: 'claude',
      resolvedModel: 'claude-sonnet',
      toolsAvailable: [],
      toolsUsed: [],
      ttfbMs: 10,
      completeRequestMs: 20,
      statusCode: 200,
    });
    const write = async (organizationId: string | undefined) => {
      const params = { ...baseParams, organizationId };
      const { records, waitUntilPromises, aeDataPoints } = captureStreamRecord((env, waitUntil) =>
        writeApiMetricsDataPoint(params, 'kilo-gateway', env, waitUntil)
      );
      await Promise.all(waitUntilPromises);
      expect(aeDataPoints).toHaveLength(1);
      expect(records).toHaveLength(1);
      return {
        blob9: aeDataPoints[0].blobs?.[8],
        aeDataPoint: aeDataPoints[0],
        record: records[0][0] as Record<string, unknown>,
      };
    };

    const distinctIds = ['org-1', 'org-2', 'org-3'];
    const outcomes = await Promise.all(distinctIds.map(write));
    for (const outcome of outcomes) {
      expect(outcome.blob9).toBe('organization');
    }
    for (const [index, organizationId] of distinctIds.entries()) {
      expect(JSON.stringify(outcomes[index].aeDataPoint)).not.toContain(organizationId);
      expect(outcomes[index].record.organization_id).toBeUndefined();
      expect(JSON.stringify(outcomes[index].record)).not.toContain(organizationId);
    }

    const padded = await write('  org-4  ');
    expect(padded.blob9).toBe('organization');
    expect(JSON.stringify(padded.aeDataPoint)).not.toContain('org-4');
    expect(padded.record.organization_id).toBeUndefined();
    expect(JSON.stringify(padded.record)).not.toContain('org-4');

    for (const empty of ['', '   ', undefined]) {
      const outcome = await write(empty);
      expect(outcome.blob9).toBe('');
      expect(outcome.record.organization_id).toBeUndefined();
    }

    const observedLabels = new Set(
      [...outcomes, padded, await write(''), await write('   '), await write(undefined)].map(
        outcome => outcome.blob9
      )
    );
    expect([...observedLabels].sort()).toEqual(['', 'organization']);
  });

  it('redacts synthetic canary user and organization markers from the API metrics stream', async () => {
    const params = ApiMetricsParamsSchema.parse({
      kiloUserId: 'canary-user-marker',
      organizationId: 'canary-org-marker',
      isAnonymous: false,
      isStreaming: false,
      userByok: false,
      provider: 'anthropic',
      requestedModel: 'claude',
      resolvedModel: 'claude-sonnet',
      toolsAvailable: [],
      toolsUsed: [],
      ttfbMs: 10,
      completeRequestMs: 20,
      statusCode: 200,
    });
    const { records, waitUntilPromises, aeDataPoints } = captureStreamRecord((env, waitUntil) =>
      writeApiMetricsDataPoint(params, 'kilo-gateway', env, waitUntil)
    );
    await Promise.all(waitUntilPromises);

    expect(records).toHaveLength(1);
    const [record] = records[0] as [Record<string, unknown>];
    expect(record.kilo_user_id).toBe('');
    expect(record.organization_id).toBeUndefined();
    const serializedRecord = JSON.stringify(record);
    expect(serializedRecord).not.toContain('canary-user-marker');
    expect(serializedRecord).not.toContain('canary-org-marker');
    const serializedAe = JSON.stringify(aeDataPoints);
    expect(serializedAe).not.toContain('canary-user-marker');
    expect(serializedAe).not.toContain('canary-org-marker');
  });

  it('bounds oversized tool lists while preserving full counts in both outputs', async () => {
    const oversizedTool = `function:${'y'.repeat(10_000)}`;
    const toolsAvailable = Array.from(
      { length: 200 },
      (_, index) => `function:${'x'.repeat(40)}_${index}`
    );
    const toolsUsed = [
      oversizedTool,
      ...Array.from({ length: 300 }, (_, index) => `function:${'u'.repeat(40)}_${index}`),
    ];
    const params = ApiMetricsParamsSchema.parse({
      kiloUserId: 'user-1',
      isAnonymous: false,
      isStreaming: true,
      userByok: false,
      provider: 'anthropic',
      requestedModel: 'claude',
      resolvedModel: 'claude-sonnet',
      toolsAvailable,
      toolsUsed,
      ttfbMs: 10,
      completeRequestMs: 20,
      statusCode: 200,
    });
    const { records, waitUntilPromises, aeDataPoints } = captureStreamRecord((env, waitUntil) =>
      writeApiMetricsDataPoint(params, 'kilo-gateway', env, waitUntil)
    );
    await Promise.all(waitUntilPromises);

    expect(records).toHaveLength(1);
    const [record] = records[0] as [Record<string, unknown>];
    assertConformsToSchema(record, API_METRICS_STREAM_SCHEMA);
    expect(aeDataPoints).toHaveLength(1);
    const [aeDataPoint] = aeDataPoints;
    expect(aeDataPoint.blobs?.[13]).toBe(record.tools_available);
    expect(aeDataPoint.blobs?.[14]).toBe(record.tools_used);
    expect(aeDataPoint.doubles?.[3]).toBe(toolsAvailable.length);
    expect(aeDataPoint.doubles?.[4]).toBe(toolsUsed.length);
    expect(record.tools_available_count).toBe(toolsAvailable.length);
    expect(record.tools_used_count).toBe(toolsUsed.length);

    for (const serialized of [record.tools_available, record.tools_used]) {
      expect(typeof serialized).toBe('string');
      expect(new TextEncoder().encode(serialized as string).byteLength).toBeLessThanOrEqual(5_120);
    }
    const parsedAvailable = JSON.parse(record.tools_available as string) as string[];
    expect(parsedAvailable.length).toBeGreaterThan(0);
    expect(parsedAvailable.length).toBeLessThan(toolsAvailable.length);
    expect(parsedAvailable[0]).toBe(toolsAvailable[0]);
    const parsedUsed = JSON.parse(record.tools_used as string) as string[];
    expect(parsedUsed.length).toBeGreaterThan(0);
    expect(parsedUsed.length).toBeLessThan(toolsUsed.length);
    expect(parsedUsed[0]).toBe(oversizedTool.slice(0, 256));
  });

  it('bounds the API metrics model sampling index while preserving the raw stream model', async () => {
    const write = async (resolvedModel: string) => {
      const baseParams = ApiMetricsParamsSchema.parse({
        kiloUserId: 'player-1',
        isAnonymous: false,
        isStreaming: true,
        userByok: false,
        provider: 'anthropic',
        requestedModel: 'claude',
        resolvedModel: 'placeholder-model',
        toolsAvailable: [],
        toolsUsed: [],
        ttfbMs: 10,
        completeRequestMs: 20,
        statusCode: 200,
      });
      const params = { ...baseParams, resolvedModel };
      const { records, waitUntilPromises, aeDataPoints } = captureStreamRecord((env, waitUntil) =>
        writeApiMetricsDataPoint(params, 'kilo-gateway', env, waitUntil)
      );
      await Promise.all(waitUntilPromises);
      expect(records).toHaveLength(1);
      const [record] = records[0] as [Record<string, unknown>];
      expect(aeDataPoints).toHaveLength(1);
      return { index: aeDataPoints[0].indexes?.[0], blob: aeDataPoints[0].blobs?.[1], record };
    };

    for (const valid of ['anthropic/claude-sonnet-4.5', '~vendor/family-latest', 'a'.repeat(96)]) {
      const { index, blob, record } = await write(valid);
      expect(index).toBe(valid);
      expect(blob).toBe(valid);
      expect(record.resolved_model).toBe(valid);
    }

    const trimmed = await write('  anthropic/claude-sonnet-4.5  ');
    expect(trimmed.index).toBe('anthropic/claude-sonnet-4.5');
    expect(trimmed.record.resolved_model).toBe('  anthropic/claude-sonnet-4.5  ');

    for (const invalid of [
      '',
      '   ',
      'has space',
      'quote"and\\slash',
      'non-ascii-é',
      'a'.repeat(97),
      'a'.repeat(500),
    ]) {
      const { index, blob, record } = await write(invalid);
      expect(index).toBe('unknown');
      expect(blob).toBe(invalid);
      expect(record.resolved_model).toBe(invalid);
      expect(new TextEncoder().encode(index as string).byteLength).toBeLessThanOrEqual(96);
    }
  });

  it('emitted session metrics record conforms to the canonical descriptor', async () => {
    const params = SessionMetricsParamsSchema.parse({
      kiloUserId: 'user-1',
      sessionId: 'session-1',
      platform: 'cli',
      sessionDurationMs: 1000,
      totalTurns: 2,
      totalSteps: 5,
      toolCallsByType: {},
      toolErrorsByType: {},
      totalErrors: 1,
      errorsByType: {},
      stuckToolCallCount: 0,
      totalTokens: { input: 10, output: 20, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
      totalCost: 0.5,
      compactionCount: 0,
      autoCompactionCount: 0,
      terminationReason: 'completed',
    });
    const { records, waitUntilPromises, aeDataPoints } = captureStreamRecord((env, waitUntil) =>
      writeSessionMetricsDataPoint(params, env, waitUntil)
    );
    await Promise.all(waitUntilPromises);

    expect(records).toHaveLength(1);
    const [record] = records[0] as [Record<string, unknown>];
    assertConformsToSchema(record, SESSION_METRICS_STREAM_SCHEMA);
    expect(record.total_tokens).toBe(30);
    expect(record.time_to_first_response_ms).toBe(-1);
    expect(record.kilo_user_id).toBe('');
    expect(record.metrics_bounded).toBe(false);
    expect(aeDataPoints).toHaveLength(1);
    expect(aeDataPoints[0].doubles?.[11]).toBe(0);
    const serialized = JSON.stringify(record);
    expect(serialized).not.toContain('user-1');
    expect(serialized).not.toContain('session-1');
  });

  it('emits metrics_bounded on the session metrics stream and AE double', async () => {
    const params = SessionMetricsParamsSchema.parse({
      kiloUserId: 'user-1',
      sessionId: 'session-1',
      platform: 'cli',
      sessionDurationMs: 1000,
      totalTurns: 2,
      totalSteps: 5,
      toolCallsByType: {},
      toolErrorsByType: {},
      totalErrors: 1,
      errorsByType: {},
      stuckToolCallCount: 0,
      totalTokens: { input: 10, output: 20, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
      totalCost: 0.5,
      compactionCount: 0,
      autoCompactionCount: 0,
      terminationReason: 'completed',
      metricsBounded: true,
    });
    const { records, waitUntilPromises, aeDataPoints } = captureStreamRecord((env, waitUntil) =>
      writeSessionMetricsDataPoint(params, env, waitUntil)
    );
    await Promise.all(waitUntilPromises);

    expect(records).toHaveLength(1);
    const [record] = records[0] as [Record<string, unknown>];
    assertConformsToSchema(record, SESSION_METRICS_STREAM_SCHEMA);
    expect(record.metrics_bounded).toBe(true);
    expect(aeDataPoints).toHaveLength(1);
    expect(aeDataPoints[0].doubles?.[11]).toBe(1);
  });
});
