// The worker's automatic Cloudflare tracing is disabled, so the app must attach validated
// inbound W3C trace context to its own structured logs. These cases drive the real Hono app and
// capture the real WorkersLogger console output without replacing ./util/logger.
jest.mock('cloudflare:workers', () => ({ DurableObject: class {} }), { virtual: true });

const mockGetAttributionTrackerDO = jest.fn();
jest.mock('./dos/AttributionTracker.do', () => ({
  AttributionTrackerDO: class {},
  attributionTrackerKey: () => 'tracker-key',
  getAttributionTrackerDO: (...args: unknown[]) => mockGetAttributionTrackerDO(...args),
}));

jest.mock('./util/auth', () => ({
  attributionProtectedResourceMetadata: async () => null,
  authMiddleware: async (_c: unknown, next: () => Promise<void>) => next(),
  identityMiddleware: async (_c: unknown, next: () => Promise<void>) => next(),
  selectUtsUserRoute: () => async (_c: unknown, next: () => Promise<void>) => next(),
}));

jest.mock('./util/admin-auth', () => ({
  adminAuthMiddleware: async (_c: unknown, next: () => Promise<void>) => next(),
}));

import type { HonoContext } from './ai-attribution.worker';

const TRACE_ID_A = '4bf92f3577b34da6a3ce929d0e0e4736';
const TRACE_ID_B = '5cf93a4688c45eb7b7dfa3e0f1f5f847';
const TRACEPARENT_A = `00-${TRACE_ID_A}-00f067aa0ba902b7-01`;
const TRACEPARENT_B = `00-${TRACE_ID_B}-00f067aa0ba902b8-01`;
const TRACESTATE = 'vendor=value';
const ADMIN_FAILURE = 'Failed to get attributions';

type ConsoleMethod = 'log' | 'info' | 'warn' | 'error' | 'debug';
type CapturedLog = { method: ConsoleMethod; args: unknown[] };
type ParsedLog = CapturedLog & { text: string; value: unknown };

function describeArg(arg: unknown): string {
  if (typeof arg === 'string') return arg;
  if (arg instanceof Error) return `${arg.name}: ${arg.message}`;
  try {
    return JSON.stringify(arg) ?? String(arg);
  } catch {
    return String(arg);
  }
}

function parseLog(raw: CapturedLog): ParsedLog {
  const text = raw.args.map(describeArg).join(' ');
  let value: unknown = text;
  for (const arg of raw.args) {
    if (typeof arg === 'string') {
      try {
        value = JSON.parse(arg);
        break;
      } catch {
        // Not a standalone JSON payload; try the remaining arguments.
      }
    } else if (arg !== null && typeof arg === 'object' && !(arg instanceof Error)) {
      value = arg;
      break;
    }
  }
  if (typeof value === 'string') {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start !== -1 && end > start) {
      try {
        value = JSON.parse(text.slice(start, end + 1));
      } catch {
        // Keep the raw text below.
      }
    }
  }
  return { ...raw, text, value };
}

function findStringField(value: unknown, key: string): string | undefined {
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findStringField(item, key);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (value === null || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record[key] === 'string') return record[key] as string;
  for (const item of Object.values(record)) {
    const found = findStringField(item, key);
    if (found !== undefined) return found;
  }
  return undefined;
}

function traceIdOf(log: ParsedLog): string | undefined {
  const fromValue = findStringField(log.value, 'traceId');
  if (fromValue !== undefined) return fromValue;
  return /"traceId"\s*:\s*"([0-9a-f]{32})"/.exec(log.text)?.[1];
}

function captureLogs() {
  const entries: CapturedLog[] = [];
  const methods: ConsoleMethod[] = ['log', 'info', 'warn', 'error', 'debug'];
  const spies = methods.map(method =>
    jest.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      entries.push({ method, args });
    })
  );
  return {
    entries: () => entries.map(parseLog),
    restore: () => {
      for (const spy of spies) spy.mockRestore();
    },
  };
}

async function withCapturedLogs<T>(
  fn: () => T | Promise<T>
): Promise<{ result: T; logs: ParsedLog[] }> {
  const capture = captureLogs();
  try {
    const result = await fn();
    return { result, logs: capture.entries() };
  } finally {
    capture.restore();
  }
}

function adminPath(organizationId = 'org-1'): string {
  const params = new URLSearchParams({
    organization_id: organizationId,
    project_id: 'project-1',
    file_path: 'src/index.ts',
  });
  return `/admin/attributions?${params.toString()}`;
}

function env(): HonoContext['Bindings'] {
  return {
    ENVIRONMENT: 'development',
    STS_ENVIRONMENT: 'development',
  } as unknown as HonoContext['Bindings'];
}

type App = {
  request(
    input: string,
    init?: RequestInit,
    env?: HonoContext['Bindings']
  ): Response | Promise<Response>;
};

let app: App;

beforeAll(async () => {
  app = (await import('./ai-attribution.worker')).default;
});

beforeEach(() => {
  mockGetAttributionTrackerDO.mockReset();
});

function failingTracker() {
  mockGetAttributionTrackerDO.mockReturnValue({
    getLinesAddedByHash: jest.fn().mockRejectedValue(new Error('tracker unavailable')),
  });
}

function failureLogs(logs: ParsedLog[]): ParsedLog[] {
  return logs.filter(log => log.text.includes(ADMIN_FAILURE));
}

describe('inbound W3C trace context on ai-attribution logs', () => {
  it('attaches the validated traceId without logging the tracestate value', async () => {
    failingTracker();

    const { result: response, logs } = await withCapturedLogs(() =>
      app.request(
        adminPath(),
        { headers: { traceparent: TRACEPARENT_A, tracestate: TRACESTATE } },
        env()
      )
    );

    expect(response.status).toBe(500);
    const entries = failureLogs(logs);
    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) {
      expect(traceIdOf(entry)).toBe(TRACE_ID_A);
      expect(entry.text).not.toContain(TRACESTATE);
    }
  });

  it.each([
    ['an empty tracestate', ''],
    ['an oversized tracestate', `vendor=${'a'.repeat(512)}`],
  ])('drops %s while keeping the valid traceparent traceId', async (_name, tracestate) => {
    failingTracker();

    const { result: response, logs } = await withCapturedLogs(() =>
      app.request(adminPath(), { headers: { traceparent: TRACEPARENT_A, tracestate } }, env())
    );

    expect(response.status).toBe(500);
    const entries = failureLogs(logs);
    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) {
      expect(traceIdOf(entry)).toBe(TRACE_ID_A);
      if (tracestate.length > 0) expect(entry.text).not.toContain(tracestate);
    }
  });

  it.each([
    ['untraced requests', {}],
    ['a missing traceparent', { tracestate: TRACESTATE }],
    [
      'a malformed traceparent',
      { traceparent: `ff-${TRACE_ID_A}-00f067aa0ba902b7-01`, tracestate: TRACESTATE },
    ],
    [
      'an all-zero trace id',
      { traceparent: `00-${'0'.repeat(32)}-00f067aa0ba902b7-01`, tracestate: TRACESTATE },
    ],
  ])('does not attach a traceId for %s', async (_name, headers) => {
    failingTracker();

    const { result: response, logs } = await withCapturedLogs(() =>
      app.request(adminPath(), { headers }, env())
    );

    expect(response.status).toBe(500);
    const entries = failureLogs(logs);
    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) {
      expect(traceIdOf(entry)).toBeUndefined();
      expect(entry.text).not.toContain(TRACESTATE);
      expect(entry.text).not.toContain(TRACE_ID_A);
    }
  });

  it('keeps the traceId on unhandled errors logged by app.onError', async () => {
    mockGetAttributionTrackerDO.mockImplementation(() => {
      throw new Error('tracker lookup failed');
    });

    const { result: response, logs } = await withCapturedLogs(() =>
      app.request(adminPath(), { headers: { traceparent: TRACEPARENT_A } }, env())
    );

    expect(response.status).toBe(500);
    const entries = logs.filter(log => log.text.includes('Unhandled error'));
    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) {
      expect(traceIdOf(entry)).toBe(TRACE_ID_A);
      expect(entry.text).toContain('tracker lookup failed');
    }
  });

  it('does not leak a traced request traceId into a subsequent untraced request', async () => {
    failingTracker();

    const traced = await withCapturedLogs(() =>
      app.request(adminPath(), { headers: { traceparent: TRACEPARENT_A } }, env())
    );
    const untraced = await withCapturedLogs(() => app.request(adminPath(), {}, env()));

    expect(traced.result.status).toBe(500);
    expect(untraced.result.status).toBe(500);
    const tracedFailures = failureLogs(traced.logs);
    const untracedFailures = failureLogs(untraced.logs);
    expect(tracedFailures.length).toBeGreaterThan(0);
    expect(untracedFailures.length).toBeGreaterThan(0);
    for (const entry of tracedFailures) {
      expect(traceIdOf(entry)).toBe(TRACE_ID_A);
    }
    for (const entry of untracedFailures) {
      expect(traceIdOf(entry)).toBeUndefined();
    }
  });

  it('isolates concurrent requests with different traceIds', async () => {
    let started = 0;
    let markBothStarted: () => void = () => {};
    const bothStarted = new Promise<void>(resolve => {
      markBothStarted = resolve;
    });
    const rejecters = new Map<string, (error: Error) => void>();

    mockGetAttributionTrackerDO.mockImplementation(
      (_env: unknown, target: { organization_id: string }) => ({
        getLinesAddedByHash: jest.fn(
          () =>
            new Promise<never>((_resolve, reject) => {
              rejecters.set(target.organization_id, reject);
              started += 1;
              if (started === 2) markBothStarted();
            })
        ),
      })
    );

    const capture = captureLogs();
    try {
      const first = app.request(
        adminPath('org-concurrent-1'),
        { headers: { traceparent: TRACEPARENT_A } },
        env()
      );
      const second = app.request(
        adminPath('org-concurrent-2'),
        { headers: { traceparent: TRACEPARENT_B } },
        env()
      );

      await bothStarted;
      rejecters.get('org-concurrent-1')?.(new Error('first tracker failure'));
      rejecters.get('org-concurrent-2')?.(new Error('second tracker failure'));
      const [firstResponse, secondResponse] = await Promise.all([first, second]);

      expect(firstResponse.status).toBe(500);
      expect(secondResponse.status).toBe(500);
      const entries = failureLogs(capture.entries());
      const firstEntries = entries.filter(entry => entry.text.includes('first tracker failure'));
      const secondEntries = entries.filter(entry => entry.text.includes('second tracker failure'));
      expect(firstEntries.length).toBeGreaterThan(0);
      expect(secondEntries.length).toBeGreaterThan(0);
      for (const entry of firstEntries) expect(traceIdOf(entry)).toBe(TRACE_ID_A);
      for (const entry of secondEntries) expect(traceIdOf(entry)).toBe(TRACE_ID_B);
    } finally {
      capture.restore();
    }
  });
});
