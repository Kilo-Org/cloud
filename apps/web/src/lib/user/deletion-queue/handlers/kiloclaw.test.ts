jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  KILOCLAW_API_URL: 'http://localhost:8795',
}));
jest.mock('@kilocode/web-shared/lib/sts-service-tokens', () => ({
  ...jest.requireActual<object>('@kilocode/web-shared/lib/sts-service-tokens'),
  stsCallerToken: jest.fn().mockResolvedValue('test-platform-token'),
}));

import { KiloClawInternalClient } from '@/lib/kiloclaw/kiloclaw-internal-client';
import { classifyKiloclawMarkError } from '@/lib/user/deletion-queue/handlers/kiloclaw';

const HMAC = 'resource-hmac';

const originalEnv = process.env;

beforeEach(() => {
  process.env = { ...originalEnv };
  delete process.env.VERCEL;
  delete process.env.VERCEL_ENV;
  delete process.env.VERCEL_TARGET_ENV;
  delete process.env.KILO_STS_WORKLOAD;
});

afterEach(() => {
  process.env = originalEnv;
});

describe('classifyKiloclawMarkError', () => {
  it('treats an ownership/active-set mismatch as needs_attention', () => {
    expect(
      classifyKiloclawMarkError(
        new Error('GDPR instance batch did not match the exact active user-owned ID set'),
        HMAC
      )
    ).toEqual({
      kind: 'needs_attention',
      errorCode: 'ownership_mismatch',
      resourceHmac: HMAC,
    });
  });

  it('retries generic mark-destroyed failures', () => {
    expect(classifyKiloclawMarkError(new Error('Connection reset'), HMAC)).toEqual({
      kind: 'retry',
      errorCode: 'kiloclaw_mark_failed',
      httpStatusClass: 'error',
    });
  });
});

describe('KiloClawInternalClient.destroy', () => {
  it('passes the supplied signal to Fetch', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    );
    const signal = new AbortController().signal;
    const client = new KiloClawInternalClient();

    await client.destroy('user-1', 'instance-1', { reason: 'admin_request', signal });

    expect(fetchSpy).toHaveBeenCalledWith(
      'http://localhost:8795/api/platform/destroy?instanceId=instance-1',
      expect.objectContaining({ method: 'POST', signal })
    );
    fetchSpy.mockRestore();
  });
});
