import { describe, expect, it } from 'vitest';
import { GithubAppTokens } from '../../src/github/app-tokens';

type Seen = { authorization: string | null; userAgent: string | null };

function client(status: number | 'throw'): { tokens: GithubAppTokens; seen: Seen[] } {
  const seen: Seen[] = [];
  const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    seen.push({
      authorization: headers.get('authorization'),
      userAgent: headers.get('user-agent'),
    });
    if (status === 'throw') throw new TypeError('network');
    return new Response(null, { status });
  }) as typeof fetch;
  return { tokens: new GithubAppTokens('https://api.github.com', fetchImpl), seen };
}

describe('installation token revocation', () => {
  it.each([
    [204, true],
    [404, false],
    [500, false],
  ] as const)('answers %s as %s', async (status, expected) => {
    const { tokens, seen } = client(status);
    expect(await tokens.revokeInstallationToken('ghs_synthetic')).toBe(expected);
    expect(seen).toEqual([{ authorization: 'token ghs_synthetic', userAgent: 'kilo-sts' }]);
  });

  it('answers false when GitHub cannot be reached', async () => {
    const { tokens } = client('throw');
    expect(await tokens.revokeInstallationToken('ghs_synthetic')).toBe(false);
  });
});
