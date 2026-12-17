import { SignJWT } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { authorizeCloudAgentPresenceRunner, authorizeCloudAgentUpload } from './cloud-agent-upload';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('authorizeCloudAgentPresenceRunner client context', () => {
  it('logs a refused role with the privacy-safe client context and never the address', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const request = new Request('https://session-sync.test/v1/live/presence/ticket', {
      headers: { 'cf-connecting-ip': '203.0.113.77' },
    });
    Object.defineProperty(request, 'cf', { value: { asn: 64512, country: 'US' } });

    const pending: Promise<unknown>[] = [];
    const response = await authorizeCloudAgentPresenceRunner(
      request,
      { CLIENT_GEO_HASH_KEY: 'geo-test-key' },
      'handle',
      'viewer',
      { waitUntil: (work: Promise<unknown>) => void pending.push(work) }
    );
    await Promise.allSettled(pending);

    expect(response).toBeInstanceOf(Response);
    if (!(response instanceof Response)) throw new Error('expected a refusal');
    expect(response.status).toBe(403);
    const record = warn.mock.calls
      .map(([value]) => value)
      .find(
        (value): value is Record<string, unknown> =>
          typeof value === 'object' &&
          value !== null &&
          'event' in value &&
          value.event === 'cloud_agent_presence_runner_denied'
      );
    expect(record).toMatchObject({
      reason: 'role',
      code: 'runner_only',
      cfAsn: 64512,
      cfCountry: 'US',
    });
    expect(record?.clientIpHash).toMatch(/^[0-9a-f]{16}$/);
    expect(JSON.stringify(record)).not.toContain('203.0.113.77');
  });
});

describe('authorizeCloudAgentUpload retry handling', () => {
  async function setup(authorizeUpload: () => Promise<unknown>) {
    const handle = await new SignJWT({})
      .setProtectedHeader({ alg: 'HS256' })
      .setAudience('cloud-agent-next:runtime-credential-proxy')
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(new TextEncoder().encode('synthetic-handle-secret'));
    const request = new Request('https://session-sync.test/v1/sessions/ses_synthetic', {
      method: 'PUT',
      headers: { authorization: `Bearer ${handle}` },
    });
    return authorizeCloudAgentUpload(request, {
      CLOUD_AGENT_SYNC_AUTH: {
        authorizeUpload: vi.fn(authorizeUpload) as never,
      },
    });
  }

  it('logs ownership_unproven at warn level and returns a retryable 503', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const result = await setup(async () => ({ retryable: 'ownership_unproven' }));
    expect(result).toBeInstanceOf(Response);
    if (!(result instanceof Response)) throw new Error('expected a response');
    expect(result.status).toBe(503);
    expect(result.headers.get('Retry-After')).toBe('3');
    expect(result.headers.get('Cache-Control')).toBe('no-store');
    expect(await result.json()).toMatchObject({
      error: { code: 'auth_unavailable', retryable: true },
    });
    expect(warn).toHaveBeenCalledWith({
      event: 'session_sync_cloud_agent_upload_authorization_retry',
      operation: 'cloud-agent-upload',
      retryable: 'ownership_unproven',
    });
    expect(error).not.toHaveBeenCalled();
  });

  it('still logs genuine binding faults at error level and returns retryable 503', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const result = await setup(async () => {
      throw new Error('synthetic binding fault');
    });
    expect(result).toBeInstanceOf(Response);
    if (!(result instanceof Response)) throw new Error('expected a response');
    expect(result.status).toBe(503);
    expect(result.headers.get('Retry-After')).toBe('3');
    expect(error).toHaveBeenCalledWith('Session sync auth dependency failure', {
      operation: 'cloud-agent-upload',
      errorClass: 'Error',
    });
    expect(warn).not.toHaveBeenCalled();
  });

  it('returns 401 invalid_credential for a null authorization result', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const result = await setup(async () => null);
    expect(result).toBeInstanceOf(Response);
    if (!(result instanceof Response)) throw new Error('expected a response');
    expect(result.status).toBe(401);
    expect(await result.json()).toMatchObject({ error: { code: 'invalid_credential' } });
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });
});
