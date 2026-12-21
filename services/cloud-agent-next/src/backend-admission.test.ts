import { afterEach, describe, expect, it, vi } from 'vitest';
import { BACKEND_ADMISSION_FAILED_LOG_TAG, postBackendAdmission } from './backend-admission.js';

const BEARER = 'grant-secret-token';
const UNAVAILABLE = 'Cloud Agent write admission is unavailable';

function admissionParams(overrides: { path?: string; bearer?: string } = {}) {
  return {
    backendBaseUrl: 'https://backend.test',
    path: overrides.path ?? '/api/cloud-agent-next/write-admission',
    bearer: overrides.bearer ?? BEARER,
    body: { cloudAgentSessionId: 'workspace_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
    unavailableMessage: UNAVAILABLE,
    denied: { status: 403 as const, message: 'Cloud Agent write access denied' },
  };
}

function captureLogs() {
  const records: Record<string, unknown>[] = [];
  const spy = vi.spyOn(console, 'log').mockImplementation((...args) => {
    const line = args[0];
    if (line && typeof line === 'object') {
      records.push(line as Record<string, unknown>);
      return;
    }
    if (typeof line !== 'string') return;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object') records.push(parsed);
    } catch {
      // Ignore non-JSON console output from unrelated code.
    }
  });
  return {
    records,
    errors: () => records.filter(record => record.level === 'error'),
    spy,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('postBackendAdmission observability', () => {
  it('logs fetch transport rejections with attributed fields and returns 503', async () => {
    const logs = captureLogs();
    const http = vi.fn(async () => {
      throw new Error(`connect ECONNREFUSED while sending ${BEARER}`);
    });
    vi.stubGlobal('fetch', http);

    await expect(postBackendAdmission(admissionParams())).resolves.toEqual({
      success: false,
      status: 503,
      message: UNAVAILABLE,
    });

    expect(http).toHaveBeenCalledWith(
      new URL('https://backend.test/api/cloud-agent-next/write-admission'),
      expect.objectContaining({
        method: 'POST',
        redirect: 'manual',
        headers: expect.objectContaining({ Authorization: `Bearer ${BEARER}` }),
      })
    );
    const errors = logs.errors();
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({
      logTag: BACKEND_ADMISSION_FAILED_LOG_TAG,
      path: '/api/cloud-agent-next/write-admission',
      error: 'connect ECONNREFUSED while sending [redacted]',
    });
    expect(JSON.stringify(errors[0])).not.toContain(BEARER);
  });

  it('logs redirect responses with their bounded HTTP status and fails closed on 503', async () => {
    const logs = captureLogs();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(null, { status: 302, headers: { Location: 'https://elsewhere.test/' } })
      )
    );

    await expect(
      postBackendAdmission(admissionParams({ path: '/api/cloud-agent-next/balance' }))
    ).resolves.toEqual({ success: false, status: 503, message: UNAVAILABLE });

    const errors = logs.errors();
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({
      logTag: BACKEND_ADMISSION_FAILED_LOG_TAG,
      path: '/api/cloud-agent-next/balance',
      httpStatus: 302,
    });
  });

  it('logs unexpected backend statuses with their bounded HTTP status and returns 503', async () => {
    const logs = captureLogs();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('upstream failure detail', { status: 500 }))
    );

    await expect(postBackendAdmission(admissionParams())).resolves.toEqual({
      success: false,
      status: 503,
      message: UNAVAILABLE,
    });

    const errors = logs.errors();
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({
      logTag: BACKEND_ADMISSION_FAILED_LOG_TAG,
      path: '/api/cloud-agent-next/write-admission',
      httpStatus: 500,
    });
    expect(JSON.stringify(errors[0])).not.toContain('upstream failure detail');
  });

  it('does not emit an error log for admitted or contractually handled responses', async () => {
    const logs = captureLogs();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 403 }))
    );

    await expect(postBackendAdmission(admissionParams())).resolves.toEqual({
      success: false,
      status: 403,
      message: 'Cloud Agent write access denied',
    });
    expect(logs.errors()).toHaveLength(0);
  });
});
