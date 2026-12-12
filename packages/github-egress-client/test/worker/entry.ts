import type { ServiceTokens } from '@kilocode/service-token-client';
import { createGitHubEgressFetch } from '../../src/index';

type ExecutionContextLike = { waitUntil(promise: Promise<unknown>): void };

/** One shared cold mint: the second request must join the read the first request started. */
let mint: Promise<string> | null = null;
let mintCount = 0;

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
    fetch: () => Promise.resolve(new Response('{}', { status: 200 })),
    waitUntil: promise => ctx.waitUntil(promise),
  });
}

export default {
  async fetch(request: Request, _env: unknown, ctx: ExecutionContextLike): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === '/start') {
      const controller = new AbortController();
      const pending = egressClient(ctx)('https://api.github.com/repos/o/r', {
        signal: controller.signal,
      });
      controller.abort(new Error('caller stopped'));
      await pending.catch(() => undefined);
      return new Response('aborted');
    }
    if (pathname === '/next') {
      const response = await egressClient(ctx)('https://api.github.com/repos/o/r');
      return new Response(`${mintCount}:${await response.text()}`);
    }
    return new Response('not found', { status: 404 });
  },
};
