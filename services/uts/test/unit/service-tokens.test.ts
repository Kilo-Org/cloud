import { afterEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import {
  admitServiceCaller,
  callerFailure,
  type ServiceTokenCheck,
} from '../../src/subjects/service-tokens';

const TOKEN = 'eyJhbGciOiJFUzI1NiJ9.secret-service-token.signature';
const SCOPE = 'uts:subjects:end-browser-sessions';

function request(): Request {
  return new Request('https://uts.test/internal/subjects/end-browser-sessions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}` },
  });
}

function refusals(warn: MockInstance<typeof console.warn>): unknown[] {
  return warn.mock.calls
    .map(([line]) => JSON.parse(String(line)) as { event?: string })
    .filter(line => line.event === 'uts.service_token.refused');
}

describe('service-token refusal logging', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    [{ status: 'missing' }, 401, null],
    [{ status: 'invalid' }, 401, null],
    [{ status: 'insufficient_scope' }, 403, null],
    [{ status: 'unavailable', retryAfterSeconds: 30 }, 503, null],
  ] satisfies [ServiceTokenCheck, number, null][])(
    'logs a sanitized %o refusal on an internal route',
    async (check, status, workload) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const response = await admitServiceCaller(request(), async () => check, SCOPE);
      expect(response).toBeInstanceOf(Response);
      expect((response as Response).status).toBe(status);
      expect(refusals(warn)).toEqual([
        {
          event: 'uts.service_token.refused',
          reason: check.status,
          status,
          scope: SCOPE,
          workload,
        },
      ]);
      const logged = warn.mock.calls.flat().map(String).join('\n');
      expect(logged).not.toContain(TOKEN);
      expect(logged).not.toContain('Bearer');
    }
  );

  it('logs a refused workload from callerFailure without the credential', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const response = callerFailure({ status: 'workload_refused', workload: 'other-worker' });
    expect(response.status).toBe(403);
    expect(refusals(warn)).toEqual([
      {
        event: 'uts.service_token.refused',
        reason: 'workload_refused',
        status: 403,
        scope: null,
        workload: 'other-worker',
      },
    ]);
    expect(warn.mock.calls.flat().map(String).join('\n')).not.toContain(TOKEN);
  });

  it('logs nothing for an admitted caller', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const admitted = await admitServiceCaller(
      request(),
      async () => ({ status: 'verified', workload: 'web' }),
      SCOPE
    );
    expect(admitted).toEqual({ workload: 'web' });
    expect(warn).not.toHaveBeenCalled();
  });
});
