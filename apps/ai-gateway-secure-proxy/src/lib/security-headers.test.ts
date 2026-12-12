import { describe, expect, it } from 'vitest';
import nextConfig from '../../next.config.mjs';

describe('secure proxy security headers', () => {
  it('hardens every route', async () => {
    const buildHeaders = nextConfig.headers;
    if (!buildHeaders) throw new Error('next.config.mjs must define headers()');
    const rules = await buildHeaders();
    const globalRule = rules.find(rule => rule.source === '/(.*)');
    expect(globalRule).toBeDefined();
    const headers = Object.fromEntries(
      (globalRule?.headers ?? []).map(header => [header.key.toLowerCase(), header.value])
    );
    expect(headers).toMatchObject({
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'x-frame-options': 'DENY',
      'content-security-policy': "default-src 'none'; base-uri 'none'; frame-ancestors 'none'",
    });
  });
});
