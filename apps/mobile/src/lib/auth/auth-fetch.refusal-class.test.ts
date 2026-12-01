import { afterEach, describe, expect, it, vi } from 'vitest';

import { postAuth } from '@/lib/auth/auth-fetch';
import { resetAuthTerminalReports } from '@/lib/auth/auth-response-class';
import { setTelemetrySink, type TelemetryEvent } from '@/lib/telemetry/error-sink';

// Same module stubs as `auth-fetch.test.ts`: the route under test is loaded
// without the device runtime.
vi.mock('@/lib/config', () => ({
  API_BASE_URL: 'http://localhost:3000',
}));

vi.mock('@/lib/auth/admission', () => ({
  clearAttestKeyOnRefusal: vi.fn(),
  getAdmission: vi.fn(),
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

  it('keeps a bodyless 403 reported, never claimed against another refusal', async () => {
    const events: TelemetryEvent[] = [];
    setTelemetrySink(event => {
      events.push(event);
    });
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(new Response(null, { status: 403 }));

    await postAuth('/api/auth/native/token', { provider: 'email' });
    await postAuth('/api/auth/native/token', { provider: 'email' });

    expect(events).toHaveLength(2);
    expect(events.map(event => event.tags?.['auth.refusal'])).toEqual([undefined, undefined]);
    setTelemetrySink(null);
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
});
