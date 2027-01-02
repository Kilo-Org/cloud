import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildDefaultedLlmUsageRecord } from './llm-usage-record';
import { recordLlmUsage } from './usage-writer-client';

const usageId = '00000000-0000-4000-8000-000000000001';
const usage = buildDefaultedLlmUsageRecord({
  id: usageId,
  createdAt: '2026-08-05T10:11:12.945Z',
  costUsd: 0,
  kiloUserId: 'synthetic-user',
  organizationId: null,
  model: 'test-model',
  requestedModel: 'test-model',
});
const config = {
  url: 'https://writer.example.test/api/internal/usage/record',
  secret: 'synthetic-writer-secret',
};
const TRACEPARENT = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
const TRACESTATE = 'kilo=test';

const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'info').mockImplementation(() => {});
  fetchMock.mockResolvedValue(
    Response.json({
      status: 'recorded',
      result: { usageId, createdAt: '2026-08-05T10:11:12.945Z', newMicrodollarsUsed: 1234 },
    })
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  fetchMock.mockReset();
});

describe('usage writer trace headers', () => {
  it('forwards traceparent and tracestate when provided', async () => {
    await recordLlmUsage(usage, {
      ...config,
      traceparent: TRACEPARENT,
      tracestate: TRACESTATE,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[1]?.headers).toMatchObject({
      traceparent: TRACEPARENT,
      tracestate: TRACESTATE,
      'content-type': 'application/json',
      'x-internal-api-key': config.secret,
    });
  });

  it('forwards traceparent without tracestate when only traceparent is provided', async () => {
    await recordLlmUsage(usage, { ...config, traceparent: TRACEPARENT });

    const headers = fetchMock.mock.calls[0]?.[1]?.headers;
    expect(headers).toMatchObject({ traceparent: TRACEPARENT });
    expect(headers).not.toHaveProperty('tracestate');
  });

  it('omits trace headers when untraced', async () => {
    await recordLlmUsage(usage, config);

    const headers = fetchMock.mock.calls[0]?.[1]?.headers;
    expect(headers).not.toHaveProperty('traceparent');
    expect(headers).not.toHaveProperty('tracestate');
  });
});
