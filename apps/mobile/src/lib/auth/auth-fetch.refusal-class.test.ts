import { afterEach, describe, expect, it, vi } from 'vitest';

import { postAuth } from '@/lib/auth/auth-fetch';
import { resetAuthTerminalReports } from '@/lib/auth/auth-response-class';
import {
  setBreadcrumbSink,
  setTelemetrySink,
  type TelemetryBreadcrumb,
  type TelemetryEvent,
} from '@/lib/telemetry/error-sink';

// Same module stubs as `auth-fetch.test.ts`: the route under test is loaded
// without the device runtime.
vi.mock('@/lib/config', () => ({
  API_BASE_URL: 'http://localhost:3000',
}));

vi.mock('@/lib/auth/admission', () => ({
  clearAttestKeyOnRefusal: vi.fn(),
  getAdmission: vi.fn(),
  persistAttestKey: vi.fn(),
}));

vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
}));

vi.mock('expo-application', () => ({
  nativeApplicationVersion: '1.0.4',
}));

describe('postAuth terminal refusal classes', () => {
  afterEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
    setTelemetrySink(null);
    setBreadcrumbSink(null);
    resetAuthTerminalReports();
  });

  it('files a blocked account and a refused admission as separate refusals', async () => {
    const events: TelemetryEvent[] = [];
    setTelemetrySink(event => {
      events.push(event);
    });
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ error: 'BLOCKED' }, { status: 403 }))
      .mockResolvedValueOnce(Response.json({ error: 'ADMISSION_REQUIRED' }, { status: 403 }))
      .mockResolvedValueOnce(Response.json({ error: 'ADMISSION_REQUIRED' }, { status: 403 }));

    await postAuth('/api/auth/native/token', { provider: 'email' });
    await postAuth('/api/auth/native/token', { provider: 'email' });
    await postAuth('/api/auth/native/token', { provider: 'email' });

    // The same status on the same route carries two different refusals: each
    // files its own event, and a repeat of one class collapses within it.
    expect(events.map(event => event.tags?.['auth.refusal'])).toEqual([
      'attempt_blocked',
      'admission_required',
    ]);
    setTelemetrySink(null);
  });

  it('leaves only a breadcrumb for a bodyless edge 403, never an event', async () => {
    const events: TelemetryEvent[] = [];
    const breadcrumbs: TelemetryBreadcrumb[] = [];
    setTelemetrySink(event => {
      events.push(event);
    });
    setBreadcrumbSink(breadcrumb => {
      breadcrumbs.push(breadcrumb);
    });
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(new Response(null, { status: 403 }));

    await postAuth('/api/auth/native/token', { provider: 'email' });
    await postAuth('/api/auth/native/token', { provider: 'email' });

    // `postAuth` inspected the body and found no Kilo error code, so the
    // refusal came from an intermediary in front of the route: no event, and
    // no claim spent against a later genuine refusal.
    expect(events).toEqual([]);
    expect(breadcrumbs).toEqual([
      {
        category: 'auth',
        message: 'auth edge refusal',
        level: 'warning',
        data: {
          'auth.route': '/api/auth/native/token',
          'http.status': 403,
          'auth.outcome': 'edge_refusal',
        },
      },
      {
        category: 'auth',
        message: 'auth edge refusal',
        level: 'warning',
        data: {
          'auth.route': '/api/auth/native/token',
          'http.status': 403,
          'auth.outcome': 'edge_refusal',
        },
      },
    ]);
    setTelemetrySink(null);
    setBreadcrumbSink(null);
  });

  it('keeps an unrecognized 403 code reported, never used as a class key', async () => {
    const events: TelemetryEvent[] = [];
    setTelemetrySink(event => {
      events.push(event);
    });
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ error: 'constructor' }, { status: 403 }))
      .mockResolvedValueOnce(Response.json({ error: 'constructor' }, { status: 403 }));

    await postAuth('/api/auth/native/token', { provider: 'email' });
    await postAuth('/api/auth/native/token', { provider: 'email' });

    // The code is arbitrary server text: it names no class, so both refusals
    // are reported and neither event claims one.
    expect(events).toHaveLength(2);
    expect(events.map(event => event.tags?.['auth.refusal'])).toEqual([undefined, undefined]);
    setTelemetrySink(null);
  });

  it('leaves only a breadcrumb for an edge-firewall 403 with no Kilo error code', async () => {
    const events: TelemetryEvent[] = [];
    const breadcrumbs: TelemetryBreadcrumb[] = [];
    setTelemetrySink(event => {
      events.push(event);
    });
    setBreadcrumbSink(breadcrumb => {
      breadcrumbs.push(breadcrumb);
    });
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const runEdge = (makeResponse: () => Response) => {
      fetchSpy.mockResolvedValueOnce(makeResponse());
      resetAuthTerminalReports();
      return postAuth('/api/auth/native/token', { provider: 'email' });
    };

    const htmlResult = await runEdge(
      () =>
        new Response('<html>blocked</html>', {
          status: 403,
          headers: { 'Content-Type': 'text/html' },
        })
    );
    const codeResult = await runEdge(() => Response.json({ code: '403' }, { status: 403 }));
    const emptyResult = await runEdge(() => new Response(null, { status: 403 }));

    expect(htmlResult).toMatchObject({ ok: false, errorCode: undefined, httpStatus: 403 });
    expect(codeResult).toMatchObject({ ok: false, errorCode: undefined, httpStatus: 403 });
    expect(emptyResult).toMatchObject({ ok: false, errorCode: undefined, httpStatus: 403 });
    expect(events).toEqual([]);
    expect(breadcrumbs).toHaveLength(3);
    for (const breadcrumb of breadcrumbs) {
      expect(breadcrumb).toEqual({
        category: 'auth',
        message: 'auth edge refusal',
        level: 'warning',
        data: {
          'auth.route': '/api/auth/native/token',
          'http.status': 403,
          'auth.outcome': 'edge_refusal',
        },
      });
    }
    setTelemetrySink(null);
    setBreadcrumbSink(null);
  });

  it('still files genuine Kilo 403 refusals at error level', async () => {
    const events: TelemetryEvent[] = [];
    setTelemetrySink(event => {
      events.push(event);
    });
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const runCode = (code: string) => {
      fetchSpy.mockResolvedValueOnce(Response.json({ error: code }, { status: 403 }));
      resetAuthTerminalReports();
      return postAuth('/api/auth/native/token', { provider: 'email' });
    };

    await runCode('BLOCKED');
    await runCode('ADMISSION_REQUIRED');
    await runCode('SOME_NEW_CODE');

    expect(events.map(event => event.level)).toEqual(['error', 'error', 'error']);
    expect(events.map(event => event.tags?.['auth.refusal'])).toEqual([
      'attempt_blocked',
      'admission_required',
      undefined,
    ]);
    expect(events.map(event => event.fingerprint)).toEqual([
      ['auth-terminal', '/api/auth/native/token', '403'],
      ['auth-terminal', '/api/auth/native/token', '403'],
      ['auth-terminal', '/api/auth/native/token', '403'],
    ]);
    setTelemetrySink(null);
  });
});
