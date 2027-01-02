import { vi } from 'vitest';

export function createMockStsBinding() {
  return {
    getBundle: vi.fn(async () => ({
      status: 'ok' as const,
      workload: 'cloudflare-gmail-push',
      environment: 'production' as const,
      etag: '"0123456789abcdef"',
      stale: false,
      fetchedAt: '2026-11-28T00:00:00.000Z',
      secrets: {},
      missing: ['INTERNAL_API_SECRET'],
    })),
    mintTokens: vi.fn(async (request: { tokens: Array<{ audience: string; scope: string }> }) => ({
      status: 'ok' as const,
      tokens: request.tokens.map(({ audience, scope }) => ({
        status: 'issued' as const,
        audience,
        scope,
        token: `minted-${scope}`,
        jti: 'jti-gmail-push',
        expiresAt: Math.floor(Date.now() / 1000) + 300,
      })),
    })),
  };
}
