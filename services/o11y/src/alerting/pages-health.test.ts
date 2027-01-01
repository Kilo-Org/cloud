import { describe, expect, it, vi } from 'vitest';
import {
  evaluatePagesHealth,
  PAGES_HEALTH_ALERT_COOLDOWN_MS,
  PAGES_HEALTH_TARGETS,
  pagesHealthStateKey,
  probePagesHealthTarget,
  sanitizeHealthCode,
  type PagesHealthEnv,
} from './pages-health';
import { buildSlackMessage, type PagesHealthAlertPayload } from './notify';

function makeKv() {
  const store = new Map<string, string>();
  const kv = {
    get: vi.fn(async (key: string) => store.get(key) ?? null),
    put: vi.fn(async (key: string, value: string) => {
      store.set(key, value);
    }),
    delete: vi.fn(async (key: string) => {
      store.delete(key);
    }),
    store,
  };
  return kv as unknown as KVNamespace & {
    store: Map<string, string>;
    get: ReturnType<typeof vi.fn>;
    put: ReturnType<typeof vi.fn>;
    delete: ReturnType<typeof vi.fn>;
  };
}

function makeEnv(kv: KVNamespace = makeKv()): PagesHealthEnv {
  return {
    O11Y_ALERT_STATE: kv,
    STS: {} as PagesHealthEnv['STS'],
  };
}

function captureJsonLogs() {
  const lines: Array<Record<string, unknown>> = [];
  const record = (...args: unknown[]) => {
    const first = args[0];
    if (typeof first === 'string') {
      lines.push(JSON.parse(first) as Record<string, unknown>);
    }
  };
  const logSpy = vi.spyOn(console, 'log').mockImplementation(record);
  const errorSpy = vi.spyOn(console, 'error').mockImplementation(record);
  return {
    lines,
    restore: () => {
      logSpy.mockRestore();
      errorSpy.mockRestore();
    },
  };
}

const TARGET = PAGES_HEALTH_TARGETS[1];

describe('PAGES_HEALTH_TARGETS', () => {
  it('monitors prod pages at page severity and pages-dev at ticket severity', () => {
    expect(PAGES_HEALTH_TARGETS).toEqual([
      { name: 'pages', url: 'https://pages.kiloapps.io/health', severity: 'page' },
      { name: 'pages-dev', url: 'https://pages-dev.kiloapps.io/health', severity: 'ticket' },
    ]);
  });
});

describe('sanitizeHealthCode', () => {
  it('accepts safe lowercase token codes up to 64 chars', () => {
    expect(sanitizeHealthCode('server_misconfigured')).toBe('server_misconfigured');
    expect(sanitizeHealthCode('secrets_unavailable')).toBe('secrets_unavailable');
    expect(sanitizeHealthCode('err-503.v1')).toBe('err-503.v1');
    expect(sanitizeHealthCode('a'.repeat(64))).toBe('a'.repeat(64));
  });

  it('drops untrusted, oversized, or non-string values', () => {
    expect(sanitizeHealthCode('')).toBeUndefined();
    expect(sanitizeHealthCode('a'.repeat(65))).toBeUndefined();
    expect(sanitizeHealthCode('SERVER_ERROR')).toBeUndefined();
    expect(sanitizeHealthCode('<!channel> down')).toBeUndefined();
    expect(sanitizeHealthCode('line1\nline2')).toBeUndefined();
    expect(sanitizeHealthCode('bad code')).toBeUndefined();
    expect(sanitizeHealthCode(500)).toBeUndefined();
    expect(sanitizeHealthCode(null)).toBeUndefined();
    expect(sanitizeHealthCode({ code: 'ok' })).toBeUndefined();
  });
});

describe('probePagesHealthTarget', () => {
  it('returns healthy on HTTP 200 with { ok: true } and sends expected fetch options', async () => {
    const fetchFn = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      Response.json({ ok: true, prototype: 'pages-celld-native' }, { status: 200 })
    );

    const result = await probePagesHealthTarget(TARGET, fetchFn as unknown as typeof fetch);

    expect(result.ok).toBe(true);
    expect(result.status).toBe(200);
    expect(result.code).toBeUndefined();
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = fetchFn.mock.calls[0];
    expect(url).toBe(TARGET.url);
    expect(init?.method).toBe('GET');
    expect(init?.redirect).toBe('manual');
    expect(new Headers(init?.headers).get('Accept')).toBe('application/json');
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  it('treats HTTP 200 without { ok: true } as unhealthy', async () => {
    const fetchFn = vi.fn(async () => Response.json({ ok: false }, { status: 200 }));
    const result = await probePagesHealthTarget(TARGET, fetchFn as unknown as typeof fetch);
    expect(result).toMatchObject({ ok: false, status: 200, code: 'invalid_health_body' });
  });

  it('captures status and sanitized code on non-200 JSON responses', async () => {
    const fetchFn = vi.fn(async () =>
      Response.json({ ok: false, code: 'secrets_unavailable' }, { status: 503 })
    );
    const result = await probePagesHealthTarget(TARGET, fetchFn as unknown as typeof fetch);
    expect(result).toMatchObject({ ok: false, status: 503, code: 'secrets_unavailable' });
  });

  it('drops unsafe code values from non-200 responses', async () => {
    const fetchFn = vi.fn(async () =>
      Response.json({ ok: false, code: '<!here> injected text' }, { status: 500 })
    );
    const result = await probePagesHealthTarget(TARGET, fetchFn as unknown as typeof fetch);
    expect(result).toMatchObject({ ok: false, status: 500, code: undefined });
  });

  it('maps TimeoutError and AbortError to timeout', async () => {
    for (const name of ['TimeoutError', 'AbortError']) {
      const fetchFn = vi.fn(async () => {
        throw new DOMException('timed out', name);
      });
      const result = await probePagesHealthTarget(TARGET, fetchFn as unknown as typeof fetch);
      expect(result).toMatchObject({ ok: false, code: 'timeout' });
      expect(result.status).toBeUndefined();
    }
  });

  it('rejects oversized 200 health bodies without buffering unbounded text', async () => {
    const huge = JSON.stringify({ ok: true, pad: 'x'.repeat(32 * 1024) });
    const fetchFn = vi.fn(async () => new Response(huge, { status: 200 }));
    const result = await probePagesHealthTarget(TARGET, fetchFn as unknown as typeof fetch);
    expect(result).toMatchObject({ ok: false, status: 200, code: 'invalid_health_body' });
  });

  it('maps generic network errors to fetch_error', async () => {
    const fetchFn = vi.fn(async () => {
      throw new TypeError('connection refused');
    });
    const result = await probePagesHealthTarget(TARGET, fetchFn as unknown as typeof fetch);
    expect(result).toMatchObject({ ok: false, code: 'fetch_error' });
    expect(result.status).toBeUndefined();
  });
});

describe('evaluatePagesHealth', () => {
  it('does not write KV or alert on steady-state healthy ticks and logs structured event', async () => {
    const kv = makeKv();
    const notifyFn = vi.fn(async () => {});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const fetchFn = vi.fn(async () => Response.json({ ok: true }, { status: 200 }));
      await evaluatePagesHealth(makeEnv(kv), {
        targets: [TARGET],
        fetchFn: fetchFn as unknown as typeof fetch,
        notifyFn,
        nowMs: () => 1_700_000_000_000,
      });

      expect(notifyFn).not.toHaveBeenCalled();
      expect(kv.put).not.toHaveBeenCalled();
      expect(kv.delete).not.toHaveBeenCalled();
      expect(logSpy).toHaveBeenCalledTimes(1);
      const logged = JSON.parse(logSpy.mock.calls[0][0] as string);
      expect(logged).toMatchObject({
        event: 'pages_health_probe',
        target: 'pages-dev',
        url: TARGET.url,
        ok: true,
        status: 200,
        code: null,
        consecutiveFailures: 0,
        alertAction: 'none',
      });
    } finally {
      logSpy.mockRestore();
    }
  });

  it('suppresses a single transient failure and clears state without a recovery alert', async () => {
    const kv = makeKv();
    const notifyFn = vi.fn(async () => {});
    let now = 1_700_000_000_000;

    // Tick 1: single 500 failure
    await evaluatePagesHealth(makeEnv(kv), {
      fetchFn: (async () =>
        Response.json(
          { code: 'server_misconfigured' },
          { status: 500 }
        )) as unknown as typeof fetch,
      notifyFn,
      nowMs: () => now,
    });
    expect(notifyFn).not.toHaveBeenCalled();
    expect(JSON.parse(kv.store.get(pagesHealthStateKey('pages-dev'))!)).toMatchObject({
      consecutiveFailures: 1,
      alertOpen: false,
    });

    // Tick 2: healthy again -> clears state, no recovery alert
    now += 60_000;
    await evaluatePagesHealth(makeEnv(kv), {
      fetchFn: (async () =>
        Response.json({ ok: true }, { status: 200 })) as unknown as typeof fetch,
      notifyFn,
      nowMs: () => now,
    });
    expect(notifyFn).not.toHaveBeenCalled();
    expect(kv.store.has(pagesHealthStateKey('pages-dev'))).toBe(false);
  });

  it('fires on 2 consecutive failures, suppresses during cooldown, re-alerts after cooldown, and sends recovery', async () => {
    const kv = makeKv();
    const notifications: PagesHealthAlertPayload[] = [];
    const notifyFn = vi.fn(async (alert: PagesHealthAlertPayload) => {
      notifications.push(alert);
    });
    let now = 1_700_000_000_000;
    const failFetch = (async () =>
      Response.json({ code: 'secrets_unavailable' }, { status: 503 })) as unknown as typeof fetch;
    const okFetch = (async () =>
      Response.json({ ok: true }, { status: 200 })) as unknown as typeof fetch;

    // Tick 1: 1st failure (debounced)
    await evaluatePagesHealth(makeEnv(kv), {
      targets: [TARGET],
      fetchFn: failFetch,
      notifyFn,
      nowMs: () => now,
    });
    expect(notifications).toHaveLength(0);

    // Tick 2 (+1m): 2nd consecutive failure -> down alert
    now += 60_000;
    await evaluatePagesHealth(makeEnv(kv), {
      targets: [TARGET],
      fetchFn: failFetch,
      notifyFn,
      nowMs: () => now,
    });
    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toMatchObject({
      alertType: 'pages_health',
      state: 'down',
      severity: 'ticket',
      name: 'pages-dev',
      url: TARGET.url,
      status: 503,
      code: 'secrets_unavailable',
      consecutiveFailures: 2,
    });

    // Tick 3 (+10m): inside 30m cooldown -> suppressed
    now += 10 * 60_000;
    await evaluatePagesHealth(makeEnv(kv), {
      targets: [TARGET],
      fetchFn: failFetch,
      notifyFn,
      nowMs: () => now,
    });
    expect(notifications).toHaveLength(1);

    // Tick 4 (+20m, total 30m since first alert): cooldown elapsed -> repeat down alert
    now += PAGES_HEALTH_ALERT_COOLDOWN_MS - 10 * 60_000;
    await evaluatePagesHealth(makeEnv(kv), {
      targets: [TARGET],
      fetchFn: failFetch,
      notifyFn,
      nowMs: () => now,
    });
    expect(notifications).toHaveLength(2);
    expect(notifications[1]).toMatchObject({
      state: 'down',
      status: 503,
      code: 'secrets_unavailable',
      consecutiveFailures: 4,
    });

    // Tick 5 (+2m): healthy -> recovery alert and state cleared
    now += 2 * 60_000;
    await evaluatePagesHealth(makeEnv(kv), {
      targets: [TARGET],
      fetchFn: okFetch,
      notifyFn,
      nowMs: () => now,
    });
    expect(notifications).toHaveLength(3);
    expect(notifications[2]).toMatchObject({
      alertType: 'pages_health',
      state: 'recovered',
      severity: 'ticket',
      name: 'pages-dev',
      url: TARGET.url,
      status: 200,
      durationSeconds: 33 * 60,
    });
    const recoveredState = JSON.parse(kv.store.get(pagesHealthStateKey('pages-dev')) ?? '{}');
    expect(recoveredState).toMatchObject({
      consecutiveFailures: 0,
      alertOpen: false,
      firstFailedAtMs: null,
    });
    expect(recoveredState.lastAlertedAtMs).toBeTypeOf('number');

    // Tick 6 (+1m): still healthy -> no duplicate recovery alert
    now += 60_000;
    await evaluatePagesHealth(makeEnv(kv), {
      targets: [TARGET],
      fetchFn: okFetch,
      notifyFn,
      nowMs: () => now,
    });
    expect(notifications).toHaveLength(3);

    // Flapping right after recovery respects the 30m cooldown
    now += 60_000;
    await evaluatePagesHealth(makeEnv(kv), {
      targets: [TARGET],
      fetchFn: failFetch,
      notifyFn,
      nowMs: () => now,
    });
    now += 60_000;
    await evaluatePagesHealth(makeEnv(kv), {
      targets: [TARGET],
      fetchFn: failFetch,
      notifyFn,
      nowMs: () => now,
    });
    expect(notifications).toHaveLength(3);
  });

  it('retries Slack alert on the next tick when notifyFn fails', async () => {
    const kv = makeKv();
    const notifications: PagesHealthAlertPayload[] = [];
    let shouldReject = true;
    const notifyFn = vi.fn(async (alert: PagesHealthAlertPayload) => {
      if (shouldReject) {
        shouldReject = false;
        throw new Error('slack 500');
      }
      notifications.push(alert);
    });
    const failFetch = (async () =>
      new Response('down', { status: 503 })) as unknown as typeof fetch;

    await evaluatePagesHealth(makeEnv(kv), {
      targets: [TARGET],
      fetchFn: failFetch,
      notifyFn,
      nowMs: () => 1_700_000_000_000,
    });
    await evaluatePagesHealth(makeEnv(kv), {
      targets: [TARGET],
      fetchFn: failFetch,
      notifyFn,
      nowMs: () => 1_700_000_060_000,
    });
    expect(notifications).toHaveLength(0);

    await evaluatePagesHealth(makeEnv(kv), {
      targets: [TARGET],
      fetchFn: failFetch,
      notifyFn,
      nowMs: () => 1_700_000_120_000,
    });
    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toMatchObject({ state: 'down', status: 503, consecutiveFailures: 3 });
  });

  it('alerts after 2 consecutive network timeouts with code timeout', async () => {
    const kv = makeKv();
    const notifications: PagesHealthAlertPayload[] = [];
    const notifyFn = vi.fn(async (alert: PagesHealthAlertPayload) => {
      notifications.push(alert);
    });
    const timeoutFetch = (async () => {
      throw new DOMException('request timed out', 'TimeoutError');
    }) as unknown as typeof fetch;

    await evaluatePagesHealth(makeEnv(kv), {
      targets: [TARGET],
      fetchFn: timeoutFetch,
      notifyFn,
      nowMs: () => 1_700_000_000_000,
    });
    await evaluatePagesHealth(makeEnv(kv), {
      targets: [TARGET],
      fetchFn: timeoutFetch,
      notifyFn,
      nowMs: () => 1_700_000_060_000,
    });

    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toMatchObject({
      state: 'down',
      status: undefined,
      code: 'timeout',
      consecutiveFailures: 2,
    });
  });

  it('evaluates prod pages at page severity independently of healthy pages-dev', async () => {
    const kv = makeKv();
    const notifications: PagesHealthAlertPayload[] = [];
    const notifyFn = vi.fn(async (alert: PagesHealthAlertPayload) => {
      notifications.push(alert);
    });
    const fetchFn = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('pages.kiloapps.io')) {
        return Response.json({ code: 'server_misconfigured' }, { status: 500 });
      }
      return Response.json({ ok: true }, { status: 200 });
    }) as unknown as typeof fetch;

    await evaluatePagesHealth(makeEnv(kv), {
      fetchFn,
      notifyFn,
      nowMs: () => 1_700_000_000_000,
    });
    await evaluatePagesHealth(makeEnv(kv), {
      fetchFn,
      notifyFn,
      nowMs: () => 1_700_000_060_000,
    });

    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toMatchObject({
      alertType: 'pages_health',
      state: 'down',
      severity: 'page',
      name: 'pages',
      url: 'https://pages.kiloapps.io/health',
      status: 500,
      code: 'server_misconfigured',
      consecutiveFailures: 2,
    });
    expect(kv.store.has(pagesHealthStateKey('pages-dev'))).toBe(false);
  });
});

describe('pages health telemetry bounds', () => {
  it('logs only allowlisted health codes and maps arbitrary upstream codes to other', async () => {
    const cases = [
      { upstream: 'secrets_unavailable', logged: 'secrets_unavailable' },
      { upstream: 'unique_probe_token_98765', logged: 'other' },
      { upstream: undefined, logged: null },
    ];

    for (const testCase of cases) {
      const kv = makeKv();
      const capture = captureJsonLogs();
      try {
        const fetchFn = vi.fn(async () =>
          testCase.upstream === undefined
            ? Response.json({ message: 'down' }, { status: 503 })
            : Response.json({ ok: false, code: testCase.upstream }, { status: 503 })
        );
        await evaluatePagesHealth(makeEnv(kv), {
          targets: [TARGET],
          fetchFn: fetchFn as unknown as typeof fetch,
          notifyFn: vi.fn(async () => {}),
          nowMs: () => 1_700_000_000_000,
        });

        expect(capture.lines).toHaveLength(1);
        expect(capture.lines[0]).toMatchObject({
          event: 'pages_health_probe',
          code: testCase.logged,
        });
        if (testCase.upstream === 'unique_probe_token_98765') {
          expect(JSON.stringify(capture.lines)).not.toContain(testCase.upstream);
        }
      } finally {
        capture.restore();
      }
    }
  });

  it('keeps sanitized upstream codes in alerts while logging the bounded category', async () => {
    const kv = makeKv();
    const notifications: PagesHealthAlertPayload[] = [];
    const notifyFn = vi.fn(async (alert: PagesHealthAlertPayload) => {
      notifications.push(alert);
    });
    const capture = captureJsonLogs();
    try {
      const fetchFn = vi.fn(async () =>
        Response.json({ code: 'custom_upstream_code' }, { status: 503 })
      );
      let now = 1_700_000_000_000;
      await evaluatePagesHealth(makeEnv(kv), {
        targets: [TARGET],
        fetchFn: fetchFn as unknown as typeof fetch,
        notifyFn,
        nowMs: () => now,
      });
      now += 60_000;
      await evaluatePagesHealth(makeEnv(kv), {
        targets: [TARGET],
        fetchFn: fetchFn as unknown as typeof fetch,
        notifyFn,
        nowMs: () => now,
      });

      expect(notifications).toHaveLength(1);
      expect(notifications[0].code).toBe('custom_upstream_code');
      const downLog = capture.lines.find(line => line.alertAction === 'down');
      expect(downLog).toMatchObject({ code: 'other' });
      expect(JSON.stringify(capture.lines)).not.toContain('custom_upstream_code');
    } finally {
      capture.restore();
    }
  });

  it('classifies KV read failures without logging raw exception text', async () => {
    const kv = makeKv();
    kv.get.mockRejectedValue(new Error('kv-read-secret-body'));
    const capture = captureJsonLogs();
    try {
      const fetchFn = vi.fn(async () => Response.json({ ok: true }, { status: 200 }));
      await evaluatePagesHealth(makeEnv(kv), {
        targets: [TARGET],
        fetchFn: fetchFn as unknown as typeof fetch,
        notifyFn: vi.fn(async () => {}),
        nowMs: () => 1_700_000_000_000,
      });

      const errorLines = capture.lines.filter(line => line.alertAction === 'error');
      expect(errorLines).toHaveLength(1);
      expect(errorLines[0]).toMatchObject({
        event: 'pages_health_probe',
        error: 'kv_read_failed',
      });
      expect(JSON.stringify(capture.lines)).not.toContain('kv-read-secret-body');
    } finally {
      capture.restore();
    }
  });

  it('classifies KV write failures without logging raw exception text', async () => {
    const kv = makeKv();
    kv.put.mockRejectedValue(new Error('kv-write-secret-body'));
    const capture = captureJsonLogs();
    try {
      const fetchFn = vi.fn(async () =>
        Response.json({ code: 'secrets_unavailable' }, { status: 503 })
      );
      await evaluatePagesHealth(makeEnv(kv), {
        targets: [TARGET],
        fetchFn: fetchFn as unknown as typeof fetch,
        notifyFn: vi.fn(async () => {}),
        nowMs: () => 1_700_000_000_000,
      });

      const errorLines = capture.lines.filter(line => line.alertAction === 'error');
      expect(errorLines).toHaveLength(1);
      expect(errorLines[0]).toMatchObject({
        event: 'pages_health_probe',
        error: 'kv_write_failed',
      });
      expect(JSON.stringify(capture.lines)).not.toContain('kv-write-secret-body');
    } finally {
      capture.restore();
    }
  });

  it('classifies KV delete failures without logging raw exception text', async () => {
    const kv = makeKv();
    kv.store.set(
      pagesHealthStateKey('pages-dev'),
      JSON.stringify({
        consecutiveFailures: 1,
        alertOpen: false,
        lastAlertedAtMs: null,
        firstFailedAtMs: 1_699_999_000_000,
      })
    );
    kv.delete.mockRejectedValue(new Error('kv-delete-secret-body'));
    const capture = captureJsonLogs();
    try {
      const fetchFn = vi.fn(async () => Response.json({ ok: true }, { status: 200 }));
      await evaluatePagesHealth(makeEnv(kv), {
        targets: [TARGET],
        fetchFn: fetchFn as unknown as typeof fetch,
        notifyFn: vi.fn(async () => {}),
        nowMs: () => 1_700_000_000_000,
      });

      const errorLines = capture.lines.filter(line => line.alertAction === 'error');
      expect(errorLines).toHaveLength(1);
      expect(errorLines[0]).toMatchObject({
        event: 'pages_health_probe',
        error: 'kv_delete_failed',
      });
      expect(JSON.stringify(capture.lines)).not.toContain('kv-delete-secret-body');
    } finally {
      capture.restore();
    }
  });

  it('classifies down notification failures and preserves retry behavior without raw response text', async () => {
    const kv = makeKv();
    let shouldFail = true;
    const notifications: PagesHealthAlertPayload[] = [];
    const notifyFn = vi.fn(async (alert: PagesHealthAlertPayload) => {
      if (shouldFail) {
        shouldFail = false;
        throw new Error('Slack webhook failed (500): unique-slack-response-body');
      }
      notifications.push(alert);
    });
    const fetchFn = vi.fn(async () =>
      Response.json({ code: 'secrets_unavailable' }, { status: 503 })
    );
    const capture = captureJsonLogs();
    try {
      let now = 1_700_000_000_000;
      await evaluatePagesHealth(makeEnv(kv), {
        targets: [TARGET],
        fetchFn: fetchFn as unknown as typeof fetch,
        notifyFn,
        nowMs: () => now,
      });
      now += 60_000;
      await evaluatePagesHealth(makeEnv(kv), {
        targets: [TARGET],
        fetchFn: fetchFn as unknown as typeof fetch,
        notifyFn,
        nowMs: () => now,
      });

      const errorLines = capture.lines.filter(line => line.alertAction === 'error');
      expect(errorLines).toHaveLength(1);
      expect(errorLines[0]).toMatchObject({
        event: 'pages_health_probe',
        error: 'notify_down_failed',
      });
      expect(errorLines[0].secondaryError).toBeUndefined();
      expect(JSON.stringify(capture.lines)).not.toContain('unique-slack-response-body');
      expect(JSON.parse(kv.store.get(pagesHealthStateKey('pages-dev'))!)).toMatchObject({
        consecutiveFailures: 2,
        alertOpen: false,
      });

      now += 60_000;
      await evaluatePagesHealth(makeEnv(kv), {
        targets: [TARGET],
        fetchFn: fetchFn as unknown as typeof fetch,
        notifyFn,
        nowMs: () => now,
      });
      expect(notifications).toHaveLength(1);
      expect(notifications[0]).toMatchObject({ state: 'down', consecutiveFailures: 3 });
    } finally {
      capture.restore();
    }
  });

  it('reports a failed best-effort counter write separately from the notification failure', async () => {
    const kv = makeKv();
    const notifyFn = vi.fn(async () => {
      throw new Error('Slack webhook failed (503): unique-best-effort-body');
    });
    const fetchFn = vi.fn(async () =>
      Response.json({ code: 'secrets_unavailable' }, { status: 503 })
    );
    const capture = captureJsonLogs();
    try {
      await evaluatePagesHealth(makeEnv(kv), {
        targets: [TARGET],
        fetchFn: fetchFn as unknown as typeof fetch,
        notifyFn,
        nowMs: () => 1_700_000_000_000,
      });
      kv.put.mockRejectedValue(new Error('kv-persist-secret-body'));
      await evaluatePagesHealth(makeEnv(kv), {
        targets: [TARGET],
        fetchFn: fetchFn as unknown as typeof fetch,
        notifyFn,
        nowMs: () => 1_700_000_060_000,
      });

      const errorLines = capture.lines.filter(line => line.alertAction === 'error');
      expect(errorLines).toHaveLength(1);
      expect(errorLines[0]).toMatchObject({
        event: 'pages_health_probe',
        error: 'notify_down_failed',
        secondaryError: 'kv_write_failed',
      });
      expect(JSON.stringify(capture.lines)).not.toContain('unique-best-effort-body');
      expect(JSON.stringify(capture.lines)).not.toContain('kv-persist-secret-body');
    } finally {
      capture.restore();
    }
  });

  it('classifies recovery notification failures without raw response text and retries recovery', async () => {
    const kv = makeKv();
    kv.store.set(
      pagesHealthStateKey('pages-dev'),
      JSON.stringify({
        consecutiveFailures: 2,
        alertOpen: true,
        lastAlertedAtMs: 1_699_999_900_000,
        firstFailedAtMs: 1_699_999_800_000,
      })
    );
    let shouldFail = true;
    const notifications: PagesHealthAlertPayload[] = [];
    const notifyFn = vi.fn(async (alert: PagesHealthAlertPayload) => {
      if (shouldFail) {
        shouldFail = false;
        throw new Error('Slack recovery failed (500): unique-recovery-body');
      }
      notifications.push(alert);
    });
    const fetchFn = vi.fn(async () => Response.json({ ok: true }, { status: 200 }));
    const capture = captureJsonLogs();
    try {
      await evaluatePagesHealth(makeEnv(kv), {
        targets: [TARGET],
        fetchFn: fetchFn as unknown as typeof fetch,
        notifyFn,
        nowMs: () => 1_700_000_000_000,
      });

      const errorLines = capture.lines.filter(line => line.alertAction === 'error');
      expect(errorLines).toHaveLength(1);
      expect(errorLines[0]).toMatchObject({
        event: 'pages_health_probe',
        error: 'notify_recovered_failed',
      });
      expect(JSON.stringify(capture.lines)).not.toContain('unique-recovery-body');
      expect(kv.put).not.toHaveBeenCalled();
      expect(JSON.parse(kv.store.get(pagesHealthStateKey('pages-dev'))!)).toMatchObject({
        alertOpen: true,
      });

      await evaluatePagesHealth(makeEnv(kv), {
        targets: [TARGET],
        fetchFn: fetchFn as unknown as typeof fetch,
        notifyFn,
        nowMs: () => 1_700_000_060_000,
      });
      expect(notifications).toHaveLength(1);
      expect(notifications[0]).toMatchObject({ state: 'recovered' });
      expect(JSON.parse(kv.store.get(pagesHealthStateKey('pages-dev'))!)).toMatchObject({
        alertOpen: false,
      });
    } finally {
      capture.restore();
    }
  });
});

describe('buildSlackMessage — pages_health', () => {
  it('formats down alert with status, safe code, and target', () => {
    const msg = buildSlackMessage({
      alertType: 'pages_health',
      state: 'down',
      severity: 'ticket',
      name: 'pages-dev',
      url: 'https://pages-dev.kiloapps.io/health',
      status: 503,
      code: 'secrets_unavailable',
      consecutiveFailures: 2,
    });
    const json = JSON.stringify(msg);
    expect(json).toContain('TICKET');
    expect(json).toContain('Pages Health Probe Failed');
    expect(json).toContain('pages-dev');
    expect(json).toContain('HTTP 503');
    expect(json).toContain('secrets_unavailable');
    expect(json).toContain('https://pages-dev.kiloapps.io/health');
  });

  it('formats recovered alert and prefixes page severity with bot:', () => {
    const msg = buildSlackMessage({
      alertType: 'pages_health',
      state: 'recovered',
      severity: 'page',
      name: 'pages',
      url: 'https://pages.kiloapps.io/health',
      status: 200,
      durationSeconds: 180,
    }) as { text?: string; blocks: Array<{ text?: { text: string } }> };

    expect(msg.text).toMatch(/^bot: /);
    expect(msg.blocks[0].text?.text).toContain('bot: ');
    expect(msg.blocks[0].text?.text).toContain('RECOVERED');
    expect(JSON.stringify(msg)).toContain('3m');
  });
});
