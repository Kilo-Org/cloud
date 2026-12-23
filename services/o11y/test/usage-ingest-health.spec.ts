import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { USAGE_INGEST_HEALTH_PATH } from '@kilocode/app-shared/observability';
import { registerAlertingConfigRoutes } from '../src/alerting/config-routes';
import { readUsageWriterCounts } from '../src/alerting/usage-ingest-observation';
import { createAxiomClient } from '../src/signals/axiom';
import { getSignalStateDOStub } from '../src/signals/SignalStateDO';
import { observeUsageHealth, type UsageObservation } from '../src/signals/usage-ingest-health';
import { STS_ENV, o11yBearer, stsOnlyFetch } from './sts-request-auth';

const start = Date.UTC(2026, 1, 1);
const writer = { rejected: 0, failed: 0, recentSuccesses: 1 };
const minute = 60_000;
type State = ReturnType<typeof observeUsageHealth>;
function tick(
  state: State,
  minutes: number,
  backlog: number | null = 0,
  counts: UsageObservation['writer'] = writer
) {
  const observedAtMs = start + minutes * minute;
  return observeUsageHealth(state, { observedAtMs, backlog, writer: counts }, observedAtMs);
}

const warm = tick(tick(tick(null, 0), 1), 2);

describe('usage ingestion hold', () => {
  it('stops on the first 25k observation, even on retry, and never clears it on a same-minute retry', () => {
    expect(warm?.latest.hold).toBeNull();
    const warning = tick(warm, 3, 24_999);
    expect(warning?.latest.hold).toBeNull();
    const critical = tick(warning, 3.5, 25_000, null);
    expect(critical?.latest.hold).toBe('queue_backlog_critical');
    expect(tick(critical, 3.75)?.latest).toEqual(critical?.latest);
  });

  it('counts adjacent UTC minutes once and includes the 10k threshold', () => {
    const warning = tick(warm, 3, 10_000);
    expect(tick(warning, 3.5, 10_000)?.latest.hold).toBeNull();
    expect(tick(warning, 4, 9_999)?.latest.hold).toBeNull();
    expect(tick(warning, 4, 10_000)?.latest.hold).toBe('queue_backlog_sustained');
    expect(tick(warning, 5, 10_000)?.latest.hold).toBe('ingest_recovering');
    expect(tick(tick(warning, 4), 4.1, 10_000)?.latest.hold).toBe('queue_backlog_sustained');
  });

  it.each([
    [{ ...writer, rejected: 10 }, 'writer_overloaded'],
    [{ ...writer, failed: 1 }, 'writer_persistence_errors'],
  ] as const)('requires sustained writer pressure: %o', (bad, reason) => {
    const first = tick(warm, 3, 0, bad);
    expect(first?.latest.hold).toBeNull();
    expect(tick(first, 3.8, 0, bad)?.latest.hold).toBeNull();
    expect(tick(first, 4, 0, { ...writer, rejected: 9 })?.latest.hold).toBeNull();
    expect(tick(first, 4, 0, bad)?.latest.hold).toBe(reason);
    expect(tick(first, 4, 0, { ...writer, failed: 1 })?.latest.hold).toBe(
      'writer_persistence_errors'
    );
  });

  it('requires two elapsed minutes below 5k with healthy writes, including after a gap or jitter', () => {
    const held = tick(warm, 3, 25_000);
    const first = tick(held, 4.1, 4_999);
    const second = tick(first, 5, 4_999);
    expect(tick(second, 6)?.latest.hold).toBe('ingest_recovering');
    expect(tick(second, 6.1, 4_999)?.latest).toMatchObject({ hold: null, recovered: true });
    for (const interrupted of [
      tick(second, 6.1, 5_000),
      tick(second, 6.1, 0, { ...writer, failed: 1 }),
      tick(second, 7),
    ]) {
      expect(interrupted?.latest.hold).toBe('ingest_recovering');
      expect(tick(interrupted, 8)?.latest.hold).toBe('ingest_recovering');
    }
  });

  it('fails closed on missing telemetry and discards stale, out-of-order and future recovery', () => {
    const missing = tick(warm, 3, null);
    expect(missing?.latest.hold).toBe('queue_unavailable');
    expect(tick(warm, 3, 0, null)?.latest.hold).toBe('writer_unavailable');
    expect(tick(warm, 3, 0, { ...writer, recentSuccesses: 0 })?.latest.hold).toBe(
      'writer_unavailable'
    );
    expect(tick(missing, 2)).toEqual(missing);
    const sample = { observedAtMs: start + 4 * minute, backlog: 0, writer };
    expect(observeUsageHealth(missing, sample, sample.observedAtMs + 90_000)).toEqual(missing);
    expect(observeUsageHealth(missing, sample, sample.observedAtMs - 1)?.latest.hold).toBe(
      'queue_unavailable'
    );
    expect(observeUsageHealth(warm, sample, sample.observedAtMs - 1)?.latest).toMatchObject({
      hold: 'writer_unavailable',
      healthySinceMs: null,
    });
    expect(tick(warm, 3.5)?.latest.hold).toBe('ingest_recovering');
  });

  it('never leaves an old pass live if the critical sample clock is ahead of the DO', () => {
    const now = start + 3 * minute;
    const sample = { observedAtMs: now + 1, backlog: 25_000, writer: null };
    expect(observeUsageHealth(warm, sample, now)?.latest).toMatchObject({
      observedAtMs: now,
      hold: 'queue_backlog_critical',
    });
  });
});

describe('usage health sources', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('queries one fixed minute per observation bucket and rejects partial or missing aggregates', async () => {
    const fetcher = vi.fn<typeof fetch>();
    const client = createAxiomClient(fetcher, 'fixture');
    const table = { fields: Object.keys(writer).map(name => ({ name })), columns: [[0], [0], [1]] };
    fetcher
      .mockResolvedValueOnce(Response.json({ status: { isPartial: false }, tables: [table] }))
      .mockResolvedValueOnce(Response.json({ status: { isPartial: true }, tables: [table] }))
      .mockResolvedValueOnce(Response.json({ status: { isPartial: false }, tables: [] }));
    expect(await readUsageWriterCounts(client, start)).toEqual(writer);
    expect(await readUsageWriterCounts(client, start + 59_999)).toBeNull();
    expect(await readUsageWriterCounts(client, start + minute)).toBeNull();
    const queries = fetcher.mock.calls.map(([, init]) => {
      if (typeof init?.body !== 'string') throw new Error('Expected Axiom JSON');
      const query: unknown = JSON.parse(init.body);
      return query;
    });
    expect(queries[0]).toEqual(queries[1]);
    const endTime = new Date(start - 30_000).toISOString();
    expect(queries[0]).toMatchObject({
      startTime: new Date(start - 90_000).toISOString(),
      endTime,
    });
    expect(queries[2]).toMatchObject({ startTime: endTime });
  });

  it('serves the durable decision only with alerting read scope, without querying logs', async () => {
    vi.stubGlobal('fetch', stsOnlyFetch);
    const app = new Hono<{ Bindings: Env }>();
    registerAlertingConfigRoutes(app);
    const ctx = createExecutionContext();
    const bindings = { ...env, ...STS_ENV };
    const stub = getSignalStateDOStub(bindings);
    const sample = { observedAtMs: Date.now(), backlog: 25_000, writer: null };
    await stub.recordUsageHealth(sample);
    await stub.recordUsageHealth({ ...sample, backlog: 0, writer });
    expect((await app.request(USAGE_INGEST_HEALTH_PATH, {}, bindings, ctx)).status).toBe(401);
    const response = await app.request(
      USAGE_INGEST_HEALTH_PATH,
      {
        headers: { authorization: `Bearer ${await o11yBearer('alertingRead')}` },
      },
      bindings,
      ctx
    );
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toMatchObject({ ...sample, hold: 'queue_backlog_critical' });
    await waitOnExecutionContext(ctx);
  });
});
