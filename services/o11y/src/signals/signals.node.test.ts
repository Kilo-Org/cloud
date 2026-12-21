import { readFileSync } from 'node:fs';
import { fileURLToPath, URL } from 'node:url';

import { describe, expect, it } from 'vitest';

import { MAX_MUTE_MS } from '@kilocode/app-shared/observability';

import { detectZeroSuccess } from './detectors';
import { createClosedEpisode, muteSignalEpisode, transitionSignalEpisode } from './episode-machine';
import { evaluateInvariant, INVARIANTS } from './invariants';
import { servedKey, type SignalEventRow } from './noise-filters';
import { parseSignalConfig, runShadowRunner } from './shadow-runner';

const T0 = 1_700_000_000_000;
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

describe('episode state machine', () => {
  function openCloseCycle(state: Parameters<typeof transitionSignalEpisode>[0], atMs: number) {
    let notifications = 0;
    let result = transitionSignalEpisode(state, { kind: 'above', atMs });
    if (result.notify) notifications += 1;
    let current = result.state;
    for (let i = 1; i <= 3; i++) {
      result = transitionSignalEpisode(current, { kind: 'below', atMs: atMs + i * MINUTE });
      if (result.notify) notifications += 1;
      current = result.state;
    }
    return { state: current, notifications };
  }

  it('promotes to chronic on the 3rd cycle in 24h with exactly 1 notification total', () => {
    let state = createClosedEpisode();
    let notifications = 0;
    for (let cycle = 0; cycle < 3; cycle++) {
      const atMs = T0 + cycle * HOUR;
      const opened = transitionSignalEpisode(state, { kind: 'above', atMs });
      if (opened.notify) notifications += 1;
      if (cycle === 2) {
        expect(opened.state.state).toBe('chronic');
        state = opened.state;
        break;
      }
      const closed = openCloseCycle(state, atMs);
      // openCloseCycle re-opens from `state`; count its notifications instead of `opened`.
      notifications += closed.notifications - (opened.notify ? 1 : 0);
      state = closed.state;
      expect(state.state).toBe('closed');
    }
    expect(notifications).toBe(1);
    // Chronic emits zero repeat notifications while it persists.
    const still = transitionSignalEpisode(state, { kind: 'above', atMs: T0 + 4 * HOUR });
    expect(still.notify).toBe(false);
    expect(still.state.state).toBe('chronic');
  });

  it('resolves after exactly 3 consecutive clean windows, not 2', () => {
    let state = transitionSignalEpisode(createClosedEpisode(), { kind: 'above', atMs: T0 }).state;
    state = transitionSignalEpisode(state, { kind: 'below', atMs: T0 + MINUTE }).state;
    expect(state.state).toBe('resolving');
    state = transitionSignalEpisode(state, { kind: 'below', atMs: T0 + 2 * MINUTE }).state;
    expect(state.state).toBe('resolving');
    // A relapse resets the clean count instead of closing.
    state = transitionSignalEpisode(state, { kind: 'above', atMs: T0 + 3 * MINUTE }).state;
    expect(state.state).toBe('open');
    state = transitionSignalEpisode(state, { kind: 'below', atMs: T0 + 4 * MINUTE }).state;
    state = transitionSignalEpisode(state, { kind: 'below', atMs: T0 + 5 * MINUTE }).state;
    const closed = transitionSignalEpisode(state, { kind: 'below', atMs: T0 + 6 * MINUTE });
    expect(closed.state.state).toBe('closed');
    expect(closed.notify).toBe(false);
  });

  it('no-data preserves state bit-for-bit in every branch', () => {
    const open = transitionSignalEpisode(createClosedEpisode(), { kind: 'above', atMs: T0 }).state;
    const resolving = transitionSignalEpisode(open, { kind: 'below', atMs: T0 + MINUTE }).state;
    for (const state of [createClosedEpisode(), open, resolving]) {
      const result = transitionSignalEpisode(state, { kind: 'no_data', atMs: T0 + 100 * HOUR });
      expect(result.state).toBe(state);
      expect(result.stateChanged).toBe(false);
      expect(result.notify).toBe(false);
    }
  });

  it('promotes an episode open > 24h to chronic without notifying', () => {
    const open = transitionSignalEpisode(createClosedEpisode(), { kind: 'above', atMs: T0 }).state;
    const chronic = transitionSignalEpisode(open, { kind: 'above', atMs: T0 + 25 * HOUR });
    expect(chronic.state.state).toBe('chronic');
    expect(chronic.notify).toBe(false);
  });

  it('rejects a mute over 30 days through the Zod schema', () => {
    expect(() =>
      muteSignalEpisode(createClosedEpisode(), {
        mutedAtMs: T0,
        untilMs: T0 + MAX_MUTE_MS + 1,
        reason: 'x',
      })
    ).toThrow();
    const muted = muteSignalEpisode(createClosedEpisode(), {
      mutedAtMs: T0,
      untilMs: T0 + HOUR,
      reason: 'known maintenance',
    });
    expect(muted.state).toBe('muted');
    // While muted, above-threshold evidence neither opens nor notifies.
    const during = transitionSignalEpisode(muted, { kind: 'above', atMs: T0 + 30 * MINUTE });
    expect(during.state.state).toBe('muted');
    expect(during.notify).toBe(false);
  });

  it('marks worsening only when the caller flags acceleration', () => {
    const open = transitionSignalEpisode(createClosedEpisode(), { kind: 'above', atMs: T0 }).state;
    expect(transitionSignalEpisode(open, { kind: 'above', atMs: T0 + MINUTE }).state.state).toBe(
      'open'
    );
    expect(
      transitionSignalEpisode(open, { kind: 'above', atMs: T0 + MINUTE, worsening: true }).state
        .state
    ).toBe('worsening');
  });
});

describe('invariants', () => {
  const nowMs = T0;

  it('byok_errored_billed_managed fires only on errored BYOK billed as managed', () => {
    const violating = evaluateInvariant(
      'byok_errored_billed_managed',
      [
        {
          requestId: 'r1',
          credentialSource: 'byok',
          outcome: 'errored',
          billedSource: 'managed',
          billedAmountMicrousd: 10,
        },
      ],
      { nowMs }
    );
    expect(violating.kind).toBe('violation');
    if (violating.kind === 'violation') expect(violating.finding.signalClass).toBe('E');
    const compliant = evaluateInvariant(
      'byok_errored_billed_managed',
      [
        {
          requestId: 'r2',
          credentialSource: 'byok',
          outcome: 'errored',
          billedSource: 'none',
          billedAmountMicrousd: 0,
        },
        {
          requestId: 'r3',
          credentialSource: 'byok',
          outcome: 'completed',
          billedSource: 'byok',
          billedAmountMicrousd: 0,
        },
        {
          requestId: 'r4',
          credentialSource: 'managed',
          outcome: 'errored',
          billedSource: 'managed',
          billedAmountMicrousd: 5,
        },
      ],
      { nowMs }
    );
    expect(compliant.kind).toBe('compliant');
  });

  it('midstream_disconnect_cancelled_null fires only when cancellation is unrecorded', () => {
    expect(
      evaluateInvariant(
        'midstream_disconnect_cancelled_null',
        [{ requestId: 'r1', streamed: true, cancelled: null, finishReason: null }],
        { nowMs }
      ).kind
    ).toBe('violation');
    expect(
      evaluateInvariant(
        'midstream_disconnect_cancelled_null',
        [
          { requestId: 'r1', streamed: true, cancelled: true, finishReason: 'client_abort' },
          { requestId: 'r2', streamed: true, cancelled: false, finishReason: 'stop' },
          { requestId: 'r3', streamed: false, cancelled: null, finishReason: null },
        ],
        { nowMs }
      ).kind
    ).toBe('compliant');
  });

  it('live_session_null_last_activity fires only for live sessions missing activity', () => {
    expect(
      evaluateInvariant(
        'live_session_null_last_activity',
        [{ sessionId: 's1', status: 'live', lastActivityAtMs: null }],
        { nowMs }
      ).kind
    ).toBe('violation');
    expect(
      evaluateInvariant(
        'live_session_null_last_activity',
        [
          { sessionId: 's1', status: 'live', lastActivityAtMs: T0 },
          { sessionId: 's2', status: 'ended', lastActivityAtMs: null },
        ],
        { nowMs }
      ).kind
    ).toBe('compliant');
  });

  it('uts_outbox_dead_rows fires only for rows marked dead with a reason', () => {
    expect(
      evaluateInvariant(
        'uts_outbox_dead_rows',
        [{ outboxId: 'o1', status: 'dead', attempts: 5, deadReason: 'delivery_exhausted' }],
        { nowMs }
      ).kind
    ).toBe('violation');
    expect(
      evaluateInvariant(
        'uts_outbox_dead_rows',
        [{ outboxId: 'o1', status: 'pending', attempts: 1, deadReason: null }],
        { nowMs }
      ).kind
    ).toBe('compliant');
  });

  it('stuck_job_zero_completions fires only past two intervals with zero completions', () => {
    expect(
      evaluateInvariant(
        'stuck_job_zero_completions',
        [
          {
            jobName: 'reconcile',
            runningSinceMs: T0 - 3 * HOUR,
            completionsInWindow: 0,
            expectedIntervalMinutes: 60,
          },
        ],
        { nowMs }
      ).kind
    ).toBe('violation');
    expect(
      evaluateInvariant(
        'stuck_job_zero_completions',
        [
          {
            jobName: 'reconcile',
            runningSinceMs: T0 - HOUR,
            completionsInWindow: 0,
            expectedIntervalMinutes: 60,
          },
          {
            jobName: 'sweep',
            runningSinceMs: T0 - 3 * HOUR,
            completionsInWindow: 2,
            expectedIntervalMinutes: 60,
          },
          {
            jobName: 'idle',
            runningSinceMs: null,
            completionsInWindow: 0,
            expectedIntervalMinutes: 60,
          },
        ],
        { nowMs }
      ).kind
    ).toBe('compliant');
  });

  it('fails closed as schema_error on malformed rows and keeps queries read-only', () => {
    const result = evaluateInvariant('live_session_null_last_activity', [{ bogus: true }], {
      nowMs,
    });
    expect(result.kind).toBe('schema_error');
    for (const definition of Object.values(INVARIANTS)) {
      if (definition.source === 'postgres') {
        expect(definition.query.trim().toUpperCase().startsWith('SELECT')).toBe(true);
      } else {
        expect(definition.query).toContain("['{dataset}']");
      }
      expect(/(INSERT|UPDATE|DELETE|DROP)\s/i.test(definition.query)).toBe(false);
    }
  });

  it('names only real packages/db tables and aliases every row field 1-for-1', () => {
    // services/o11y/src/signals -> repo root is four levels up.
    const schemaPath = fileURLToPath(
      new URL('../../../../packages/db/src/schema.ts', import.meta.url)
    );
    const schema = readFileSync(schemaPath, 'utf8');
    const expected: Record<string, { fields: string[]; tables: string[] }> = {
      byok_errored_billed_managed: {
        fields: [
          'requestId',
          'credentialSource',
          'outcome',
          'billedSource',
          'billedAmountMicrousd',
        ],
        tables: ['microdollar_usage', 'microdollar_usage_metadata'],
      },
      midstream_disconnect_cancelled_null: {
        fields: ['requestId', 'streamed', 'cancelled', 'finishReason'],
        tables: ['microdollar_usage_metadata', 'finish_reason'],
      },
      live_session_null_last_activity: {
        fields: ['sessionId', 'status', 'lastActivityAtMs'],
        tables: ['cli_sessions_v2'],
      },
      uts_outbox_dead_rows: {
        fields: ['outboxId', 'status', 'attempts', 'deadReason'],
        tables: ['web_uts_authority', 'uts_web_authority_outbox'],
      },
    };
    for (const definition of Object.values(INVARIANTS)) {
      const spec = expected[definition.id];
      if (definition.source === 'axiom') {
        expect(spec, definition.id).toBeUndefined();
        expect(definition.query).toContain("datetime_diff('millisecond'");
        // `minif(_time, ...)` returns a float (epoch ns) in Axiom, so it must
        // be re-wrapped in `todatetime(...)` before `datetime_diff` accepts it.
        expect(definition.query).toContain('todatetime(minif(_time');
        for (const field of [
          'jobName',
          'runningSinceMs',
          'completionsInWindow',
          'expectedIntervalMinutes',
        ]) {
          expect(definition.query, `${definition.id}:${field}`).toContain(field);
        }
        continue;
      }
      if (spec === undefined) throw new Error(`missing expected spec for ${definition.id}`);
      for (const field of spec.fields) {
        expect(definition.query, `${definition.id}:${field}`).toContain(`AS "${field}"`);
      }
      for (const table of spec.tables) {
        expect(definition.query, `${definition.id}:${table}`).toContain(`"${table}"`);
        // The table (or pgSchema) must be one Drizzle actually declares.
        expect(schema, table).toContain(`'${table}'`);
      }
    }
    // No fictional tables survive anywhere in the specs.
    const allQueries = Object.values(INVARIANTS)
      .map(definition => definition.query)
      .join('\n');
    for (const fictional of ['gateway_requests', 'FROM sessions', 'uts_outbox', 'job_health']) {
      expect(allQueries).not.toContain(fictional);
    }
    // Timestamp aliases use the epoch-millis extraction, not raw timestamps.
    expect(INVARIANTS.live_session_null_last_activity.query).toContain(
      'FLOOR(EXTRACT(EPOCH FROM s.last_activity_at) * 1000)::bigint AS "lastActivityAtMs"'
    );
  });
});

describe('shadow runner', () => {
  function sampleFinding() {
    const rows: SignalEventRow[] = ['a', 'b', 'c'].map(actorId => ({
      route: '/github/link',
      method: 'POST',
      status: 500,
      actorId,
      timestampMs: T0,
    }));
    const findings = detectZeroSuccess(rows, {
      workedPrior7d: new Set([servedKey('POST', '/github/link')]),
      windowMinutes: 15,
      surface: 'web',
    });
    const finding = findings[0];
    if (finding === undefined) throw new Error('expected a finding');
    return finding;
  }

  it('parses config fail-closed: disabled and shadow by default', () => {
    expect(parseSignalConfig({})).toMatchObject({ enabled: false, dispatchMode: 'shadow' });
    expect(
      parseSignalConfig({ O11Y_SIGNALS_ENABLED: 'yes', SIGNALS_DISPATCH_MODE: 'loud' })
    ).toMatchObject({
      enabled: false,
      dispatchMode: 'shadow',
    });
    expect(
      parseSignalConfig({ O11Y_SIGNALS_ENABLED: 'true', SIGNALS_DISPATCH_MODE: 'webhook' })
    ).toMatchObject({
      enabled: true,
      dispatchMode: 'webhook',
    });
  });

  it('emits structured shadow logs and never calls fetch in shadow mode', async () => {
    const lines: string[] = [];
    let fetches = 0;
    const summary = await runShadowRunner(
      [sampleFinding()],
      parseSignalConfig({ O11Y_SIGNALS_ENABLED: 'true' }),
      {
        log: line => lines.push(line),
        fetchImpl: (async () => {
          fetches += 1;
          return new Response('ok');
        }) as typeof fetch,
        nowMs: T0,
      }
    );
    expect(summary).toMatchObject({ evaluated: 1, emitted: 1, dispatched: 0, schemaErrors: 0 });
    expect(fetches).toBe(0);
    const parsed = JSON.parse(lines[0] as string) as {
      event: string;
      payload: { dispatchMode: string };
    };
    expect(parsed.event).toBe('o11y.signal.shadow');
    expect(parsed.payload.dispatchMode).toBe('shadow');
  });

  it('dispatches to the webhook only in webhook mode with a URL', async () => {
    const bodies: string[] = [];
    const summary = await runShadowRunner(
      [sampleFinding()],
      parseSignalConfig({
        O11Y_SIGNALS_ENABLED: 'true',
        SIGNALS_DISPATCH_MODE: 'webhook',
        SIGNALS_WEBHOOK_URL: 'https://example.invalid/intake/o11y',
      }),
      {
        log: () => {},
        fetchImpl: (async (_url: unknown, init?: { body?: unknown }) => {
          bodies.push(String(init?.body));
          return new Response('ok');
        }) as typeof fetch,
        nowMs: T0,
      }
    );
    expect(summary.dispatched).toBe(1);
    expect(JSON.parse(bodies[0] as string)).toMatchObject({
      version: 'v1',
      kind: 'o11y.signal.episode',
    });
  });

  it('counts a schema mismatch and sends nothing (never fails open)', async () => {
    const broken = { ...sampleFinding(), mechanism: '' };
    let fetches = 0;
    const summary = await runShadowRunner(
      [broken],
      parseSignalConfig({
        O11Y_SIGNALS_ENABLED: 'true',
        SIGNALS_DISPATCH_MODE: 'webhook',
        SIGNALS_WEBHOOK_URL: 'https://example.invalid/intake/o11y',
      }),
      {
        log: () => {},
        fetchImpl: (async () => {
          fetches += 1;
          return new Response('ok');
        }) as typeof fetch,
        nowMs: T0,
      }
    );
    expect(summary.schemaErrors).toBe(1);
    expect(summary.dispatched).toBe(0);
    expect(fetches).toBe(0);
  });

  it('evaluates nothing while disabled', async () => {
    const summary = await runShadowRunner([sampleFinding()], parseSignalConfig({}), {
      log: () => {},
      nowMs: T0,
    });
    expect(summary.evaluated).toBe(0);
  });
});
