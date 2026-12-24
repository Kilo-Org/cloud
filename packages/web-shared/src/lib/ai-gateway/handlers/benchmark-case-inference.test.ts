import { describe, it, expect } from '@jest/globals';

// First, so the server config module sees its placeholders before it loads.
import './benchmark-case-inference-test-env';

import { rawClientIp } from '@kilocode/web-shared/lib/bouncer/inference';
import { rebuildBenchmarkProxyRequest } from './benchmark-case-inference';
import { LLM_PROXY_API_PATHS, parseLlmProxyPath } from './llm-proxy-request';

/**
 * The rebuilt-request boundary of the benchmark gateway handler.
 *
 * `handleBenchmarkCaseInference` authenticates a signed assignment, then hands the normal LLM
 * proxy a rebuilt `/api/v1/<api>` request. The proxy derives the client IP from the forwarding
 * headers and refuses before any admission work when it is absent, so these cases pin exactly
 * what the rebuild carries: the hop's own transport address and `host`, and nothing invented.
 */
const CASE_BODY = {
  model: 'openai/gpt-4o',
  messages: [{ role: 'user', content: 'hi' }],
};

describe('benchmark gateway rebuilt proxy request', () => {
  it('carries the hop x-forwarded-for so the proxy can pass its client-IP check', () => {
    const rebuilt = rebuildBenchmarkProxyRequest('chat/completions', CASE_BODY, '203.0.113.7');

    // Without an address the call never reaches admission, on the platform as well as locally.
    expect(rawClientIp(rebuilt, {})).toBe('203.0.113.7');
    expect(rawClientIp(rebuilt, { VERCEL: '1' })).toBe('203.0.113.7');
    expect(rebuilt.url).toBe('https://ai-gateway.internal/api/v1/chat/completions');
    expect(rebuilt.method).toBe('POST');
  });

  it('does not invent an IP when the hop sent none', () => {
    const rebuilt = rebuildBenchmarkProxyRequest('chat/completions', CASE_BODY, null);

    // Nothing synthesized: the proxy's own missing-IP refusal still applies.
    expect(rebuilt.headers.get('x-forwarded-for')).toBeNull();
    expect(rebuilt.headers.get('x-vercel-forwarded-for')).toBeNull();
  });

  it('sends only the transport IP and the JSON content type as headers', () => {
    const rebuilt = rebuildBenchmarkProxyRequest('responses', CASE_BODY, '203.0.113.7');

    const names = [...rebuilt.headers.keys()].filter(
      name => !name.startsWith('sec-') && name !== 'accept'
    );
    expect(names.sort()).toEqual(['content-type', 'x-forwarded-for', 'x-vercel-forwarded-for']);
    expect(rebuilt.headers.get('content-type')).toBe('application/json');
  });

  it('keeps the same x-forwarded-for value verbatim, including a proxy chain', () => {
    // `rawClientIp` reads the first entry, so a chain must survive the rebuild unchanged
    // rather than being rewritten to a single address.
    const rebuilt = rebuildBenchmarkProxyRequest(
      'chat/completions',
      CASE_BODY,
      '203.0.113.7, 70.41.3.18'
    );
    expect(rebuilt.headers.get('x-forwarded-for')).toBe('203.0.113.7, 70.41.3.18');
  });

  it('carries the hop host so the firewall rate limit resolves the real host', () => {
    const rebuilt = rebuildBenchmarkProxyRequest(
      'chat/completions',
      CASE_BODY,
      '203.0.113.7',
      'ai-gateway.example.com'
    );

    // Without it, the firewall client falls back to the synthetic internal host and resolves
    // a name that does not exist in DNS.
    expect(rebuilt.headers.get('host')).toBe('ai-gateway.example.com');
  });

  it('omits the host when the hop sent none', () => {
    const rebuilt = rebuildBenchmarkProxyRequest('chat/completions', CASE_BODY, null, null);

    // Nothing synthesized: the rebuilt request carries no host header.
    expect(rebuilt.headers.get('host')).toBeNull();
  });

  it('rebuilds the canonical proxy path for every inference API', () => {
    expect(rebuildBenchmarkProxyRequest('chat/completions', CASE_BODY, null).url).toBe(
      'https://ai-gateway.internal/api/v1/chat/completions'
    );
    expect(rebuildBenchmarkProxyRequest('responses', CASE_BODY, null).url).toBe(
      'https://ai-gateway.internal/api/v1/responses'
    );
    expect(rebuildBenchmarkProxyRequest('messages', CASE_BODY, null).url).toBe(
      'https://ai-gateway.internal/api/v1/messages'
    );
  });

  it('parses each rebuilt proxy path back to its matching inference API', () => {
    const cases = [
      ['chat/completions', 'chat_completions'],
      ['responses', 'responses'],
      ['messages', 'messages'],
    ] as const;

    for (const [api, kind] of cases) {
      const rebuilt = rebuildBenchmarkProxyRequest(api, CASE_BODY, null);
      expect(new URL(rebuilt.url).pathname).toBe(LLM_PROXY_API_PATHS[kind]);
      expect(parseLlmProxyPath(new URL(rebuilt.url))).toEqual({ kind });
    }
  });

  it('carries the caller body through unchanged', async () => {
    const rebuilt = rebuildBenchmarkProxyRequest('chat/completions', CASE_BODY, '203.0.113.7');
    // The signed request is what the proxy bills: the rebuild must not reshape it.
    expect(await rebuilt.text()).toBe(JSON.stringify(CASE_BODY));
  });

  it('omits the body when the caller supplies none', async () => {
    const rebuilt = rebuildBenchmarkProxyRequest('chat/completions', undefined, '203.0.113.7');

    expect(rebuilt.body).toBeNull();
    await expect(rebuilt.text()).resolves.toBe('');
  });
});
