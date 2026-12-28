import type { MintRequest, MintResult } from '@kilocode/sts-contracts';

export function mintFixtureServiceTokens(request: MintRequest): Promise<MintResult> {
  return Promise.resolve({
    status: 'ok',
    tokens: request.tokens.map(({ audience, scope }) => ({
      status: 'issued',
      audience,
      scope,
      token: `fixture-${scope}`,
      jti: `fixture-${scope}`,
      expiresAt: Math.floor(Date.now() / 1000) + 300,
    })),
  });
}
