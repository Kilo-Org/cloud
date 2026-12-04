import type { MintRequest, MintResult } from '@kilocode/sts-contracts';

/** The token this suite's local STS binding issues; never a real credential. */
export const WRITER_TEST_TOKEN = 'synthetic.record.token';

/**
 * A local `STS` binding for tests that call the Worker directly instead of starting the stand-in
 * Worker. It issues the same `STS_USAGE_RECORD` token the queue writer asks for.
 */
export function writerTokenBinding(): {
  mintTokens(request: MintRequest): Promise<MintResult>;
} {
  return {
    mintTokens: async (request: MintRequest) => ({
      status: 'ok',
      tokens: request.tokens.map(({ audience, scope }) => ({
        status: 'issued',
        audience,
        scope,
        token: WRITER_TEST_TOKEN,
        jti: 'synthetic-test-token',
        expiresAt: Math.floor(Date.now() / 1000) + 300,
      })),
    }),
  };
}
