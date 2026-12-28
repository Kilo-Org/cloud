import type { ServiceTokens } from '@kilocode/service-token-client';
import { GITHUB_EGRESS_AUTHORIZATION_HEADER } from '../../src/contract';
import { createGitHubEgressFetch } from '../../src/index';

type ExecutionContextLike = { waitUntil(promise: Promise<unknown>): void };

/** One shared cold mint: the second request must join the read the first request started. */
let mint: Promise<string> | null = null;
let mintCount = 0;
let transportCalls = 0;
let waitUntilCalls = 0;

const serviceTokens: ServiceTokens = {
  get() {
    if (mint === null) {
      mintCount += 1;
      mint = new Promise(resolve => {
        setTimeout(() => resolve('token-1'), 50);
      });
    }
    return mint;
  },
};

function egressClient(ctx: ExecutionContextLike) {
  return createGitHubEgressFetch({
    egressOrigin: 'https://egress.example.com',
    caller: 'git-token-service',
    organizationId: '11111111-2222-3333-4444-555555555555',
    serviceTokens,
    log: () => undefined,
    fetch: async (input, init) => {
      transportCalls += 1;
      if (input.signal.aborted || init.signal?.aborted) {
        throw new Error('transport called with an aborted signal');
      }
      return new Response(input.headers.get(GITHUB_EGRESS_AUTHORIZATION_HEADER) ?? '', {
        status: 200,
      });
    },
    waitUntil: promise => {
      waitUntilCalls += 1;
      ctx.waitUntil(promise);
    },
  });
}

export default {
  async fetch(request: Request, _env: unknown, ctx: ExecutionContextLike): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === '/start') {
      mint = null;
      mintCount = 0;
      transportCalls = 0;
      waitUntilCalls = 0;
      const callerAbort = new Error('caller stopped');
      const controller = new AbortController();
      const pending = egressClient(ctx)('https://api.github.com/repos/o/r', {
        signal: controller.signal,
      });
      controller.abort(callerAbort);
      let rejected = false;
      let sameReason = false;
      try {
        await pending;
      } catch (error) {
        rejected = true;
        sameReason = error === callerAbort;
      }
      return Response.json({ rejected, sameReason, mintCount, transportCalls, waitUntilCalls });
    }
    if (pathname === '/next') {
      const response = await egressClient(ctx)('https://api.github.com/repos/o/r');
      const authHeader = await response.text();
      return Response.json({ status: response.status, mintCount, transportCalls, authHeader });
    }
    return new Response('not found', { status: 404 });
  },
};
