import { afterEach, describe, expect, it, vi } from 'vitest';
import { validateUtsPrepareAdmission, validateUtsWriteAdmission } from './uts-write-admission.js';

const env = { KILOCODE_BACKEND_BASE_URL: 'https://backend.test' };

afterEach(() => vi.unstubAllGlobals());

describe('validateUtsWriteAdmission', () => {
  it('refuses a redirected admission instead of following it', async () => {
    const http = vi.fn(
      async () =>
        new Response(null, { status: 302, headers: { Location: 'https://elsewhere.test/' } })
    );
    vi.stubGlobal('fetch', http);

    await expect(
      validateUtsWriteAdmission({
        env,
        bearer: 'grant',
        cloudAgentSessionId: 'workspace_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        organizationId: null,
        requiresBalance: true,
      })
    ).resolves.toEqual({
      success: false,
      status: 503,
      message: 'Cloud Agent write admission is unavailable',
    });
    expect(http).toHaveBeenCalledWith(
      expect.any(URL),
      expect.objectContaining({ method: 'POST', redirect: 'manual' })
    );
  });

  it('admits the operation on a 204', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 204 }))
    );

    await expect(
      validateUtsWriteAdmission({
        env,
        bearer: 'grant',
        cloudAgentSessionId: 'workspace_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        organizationId: null,
        requiresBalance: false,
      })
    ).resolves.toEqual({ success: true });
  });

  it('asks the session-less prepare admission path with the organization and dispatched model', async () => {
    const http = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', http);

    await expect(
      validateUtsPrepareAdmission({
        env,
        bearer: 'prepare-grant',
        organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        requiresBalance: true,
        modelId: 'kilo/vendor/model',
      })
    ).resolves.toEqual({ success: true });
    expect(http).toHaveBeenCalledWith(
      new URL('https://backend.test/api/cloud-agent-next/write-admission'),
      expect.objectContaining({
        method: 'POST',
        redirect: 'manual',
        body: JSON.stringify({
          operation: 'prepare',
          organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          requiresBalance: true,
          modelId: 'vendor/model',
        }),
      })
    );
  });
});
