import { afterEach, describe, expect, it, vi } from 'vitest';
import { authorizeCloudAgentPresenceRunner } from './cloud-agent-upload';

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
