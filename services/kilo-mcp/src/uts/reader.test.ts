import { describe, expect, it } from 'vitest';
import { createKiloMcpUts } from './reader';

const unavailable = async (): Promise<never> => {
  throw new Error('must not be called');
};

const reader = createKiloMcpUts(() => ({
  environment: 'development',
  issuer: 'http://localhost:8790',
  sources: {
    jwks: unavailable,
    revocation: { head: unavailable, list: unavailable, lists: unavailable },
  },
  scopeRegistry: () => null,
  delegation: unavailable,
}));

async function reasonFor(url: string) {
  const decision = await reader.read(
    'not-a-scoped-token',
    new Request(url, { method: 'POST' }),
    {},
    () => {}
  );
  return decision.kind === 'refused' ? decision.reason : decision.kind;
}

describe('UTS reader resource match', () => {
  it('accepts the resource with a query string and refuses other paths or origins', async () => {
    // Past the resource check the unscoped token is refused for its scope, not its resource.
    expect(await reasonFor('http://localhost:8815/mcp?codemode=false')).toBe('scope_unregistered');
    expect(await reasonFor('http://localhost:8815/mcp/extra?codemode=false')).toBe('resource');
    expect(await reasonFor('https://evil.example/mcp?codemode=false')).toBe('resource');
  });
});
