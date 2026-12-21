import { SignJWT } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CLOUD_AGENT_UPLOAD_AUTHORIZATION_TIMEOUT_MS,
  authorizeCloudAgentPresenceRunner,
  authorizeCloudAgentUpload,
  resetPresenceDenialLogThrottle,
} from './cloud-agent-upload';

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  resetPresenceDenialLogThrottle();
});

/** A compact JWT-shaped handle: session-sync classifies only its payload audience. */
function unsignedHandle(): string {
  const payload = btoa(JSON.stringify({ aud: 'cloud-agent-next:runtime-credential-proxy' }))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');
  return `eyJhbGciOiJIUzI1NiJ9.${payload}.synthetic-signature`;
}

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

  it('refuses repeated proof-missing requests but logs one per network per window', async () => {
    vi.useFakeTimers({ now: Date.parse('2026-12-17T00:00:00Z') });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const request = new Request('https://session-sync.test/v1/live/presence/ticket', {
      method: 'POST',
      headers: { 'cf-connecting-ip': '203.0.113.77' },
    });
    Object.defineProperty(request, 'cf', { value: { asn: 14618, country: 'US' } });
    const env = { CLIENT_GEO_HASH_KEY: 'geo-test-key' };
    const waitUntil = vi.fn();
    const deny = async () => {
      const pending: Promise<unknown>[] = [];
      const response = await authorizeCloudAgentPresenceRunner(request, env, 'handle', 'runner', {
        waitUntil: (work: Promise<unknown>) => {
          waitUntil(work);
          pending.push(work);
        },
      });
      await Promise.allSettled(pending);
      if (!(response instanceof Response)) throw new Error('expected denial Response');
      return response;
    };
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const response = await deny();
      expect(response.status).toBe(401);
      expect(await response.json()).toMatchObject({ error: { code: 'invalid_credential' } });
    }
    // A second host in the same /24 shares the network throttle bucket.
    const sameNetwork = new Request('https://session-sync.test/v1/live/presence/ticket', {
      method: 'POST',
      headers: { 'cf-connecting-ip': '203.0.113.88' },
    });
    Object.defineProperty(sameNetwork, 'cf', { value: { asn: 14618, country: 'US' } });
    await authorizeCloudAgentPresenceRunner(sameNetwork, env, 'handle', 'runner', {
      waitUntil: (work: Promise<unknown>) => {
        waitUntil(work);
      },
    });
    expect(warn.mock.calls).toHaveLength(1);
    expect(waitUntil).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(60_000);
    expect((await deny()).status).toBe(401);
    expect(warn.mock.calls).toHaveLength(2);

    const other = new Request('https://session-sync.test/v1/live/presence/ticket', {
      method: 'POST',
      headers: { 'cf-connecting-ip': '198.51.100.44' },
    });
    Object.defineProperty(other, 'cf', { value: { asn: 14618, country: 'US' } });
    const pending: Promise<unknown>[] = [];
    await authorizeCloudAgentPresenceRunner(other, env, 'handle', 'runner', {
      waitUntil: (work: Promise<unknown>) => void pending.push(work),
    });
    await Promise.allSettled(pending);
    expect(warn.mock.calls).toHaveLength(3);
    expect(JSON.stringify(warn.mock.calls)).toMatch(/"reason":"proof_missing"/);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('203.0.113.77');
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
      durationMs: expect.any(Number),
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
      reason: 'binding_error',
      durationMs: expect.any(Number),
    });
    expect(warn).not.toHaveBeenCalled();
  });

  it('logs a dependency TimeoutError as dependency_timeout with its duration', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const result = await setup(async () => {
      throw new DOMException('Durable Object call deadline exceeded', 'TimeoutError');
    });
    expect(result).toBeInstanceOf(Response);
    if (!(result instanceof Response)) throw new Error('expected a response');
    expect(result.status).toBe(503);
    expect(error).toHaveBeenCalledWith('Session sync auth dependency failure', {
      operation: 'cloud-agent-upload',
      errorClass: 'TimeoutError',
      reason: 'dependency_timeout',
      durationMs: expect.any(Number),
    });
  });

  it('classifies plain binding timeout Errors and cross-realm TimeoutErrors as dependency_timeout', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const plainTimeout = await setup(async () => {
      throw new Error('Cloud Agent upload authorization timed out');
    });
    expect(plainTimeout).toBeInstanceOf(Response);
    expect(error).toHaveBeenLastCalledWith('Session sync auth dependency failure', {
      operation: 'cloud-agent-upload',
      errorClass: 'Error',
      reason: 'dependency_timeout',
      durationMs: expect.any(Number),
    });

    const crossRealmTimeout = await setup(async () => {
      throw { name: 'TimeoutError', message: 'aborted' };
    });
    expect(crossRealmTimeout).toBeInstanceOf(Response);
    expect(error).toHaveBeenLastCalledWith('Session sync auth dependency failure', {
      operation: 'cloud-agent-upload',
      errorClass: 'TimeoutError',
      reason: 'dependency_timeout',
      durationMs: expect.any(Number),
    });
  });

  it('waits past five seconds for a slow binding and times out at its own deadline', async () => {
    vi.useFakeTimers({ now: Date.parse('2026-12-17T00:00:00Z') });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const handle = unsignedHandle();
    const request = new Request('https://session-sync.test/v1/sessions/ses_synthetic', {
      method: 'PUT',
      headers: { authorization: `Bearer ${handle}` },
    });
    const pending = authorizeCloudAgentUpload(request, {
      CLOUD_AGENT_SYNC_AUTH: {
        authorizeUpload: vi.fn(() => new Promise<never>(() => undefined)) as never,
      },
    });
    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(CLOUD_AGENT_UPLOAD_AUTHORIZATION_TIMEOUT_MS - 5_000);
    const result = await pending;
    expect(result).toBeInstanceOf(Response);
    if (!(result instanceof Response)) throw new Error('expected a response');
    expect(result.status).toBe(503);
    expect(result.headers.get('Retry-After')).toBe('3');
    expect(error).toHaveBeenCalledWith('Session sync auth dependency failure', {
      operation: 'cloud-agent-upload',
      errorClass: 'Error',
      reason: 'deadline',
      durationMs: CLOUD_AGENT_UPLOAD_AUTHORIZATION_TIMEOUT_MS,
    });
    expect(JSON.stringify(error.mock.calls)).not.toContain(handle);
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
