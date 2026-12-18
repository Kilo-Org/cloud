import 'cloudflare:test';
import { expect, inject, it } from 'vitest';
import type { ResolvedScmCapability } from '../../src/scm-broker/authorization.js';
import { forwardResolvedScmCapability } from '../../src/scm-broker/managed-forwarding.js';

const CAPABILITY: ResolvedScmCapability = {
  provider: 'github',
  capability: 'kgh2.synthetic-push',
};
const BODY = 'synthetic-receive-pack-body';

type ReceivedRequest = {
  transferEncoding: string | null;
  contentLength: string | null;
  body: string;
};

/**
 * Goes to a real Node server from the Workers runtime, so the test observes the request as the
 * receiving server does. A `fetch` mock only sees the Request object, not its wire framing:
 * Workers derives that from the body source and ignores a user-set Content-Length.
 */
async function forwardPush(url: string, request: Request): Promise<ReceivedRequest> {
  const response = await forwardResolvedScmCapability(
    request,
    {
      redeemGitHubSessionCapability: async () => ({
        success: true,
        authorization: 'Bearer synthetic-upstream-token',
      }),
    },
    CAPABILITY,
    'synthetic-container',
    { containerOutboundRequestBodyLimitBytes: 104_857_600 }
  );
  expect(response.status).toBe(200);
  return (await response.json()) as ReceivedRequest;
}

it('forwards a fixed-length push body with its Content-Length', async () => {
  const upstream = inject('scmUpstreamEchoUrl') as string;
  const received = await forwardPush(
    upstream,
    new Request(`${upstream}/acme/repo.git/git-receive-pack`, {
      method: 'POST',
      headers: { 'Content-Length': String(BODY.length) },
      body: BODY,
    })
  );

  expect(received).toEqual({
    transferEncoding: null,
    contentLength: String(BODY.length),
    body: BODY,
  });
});

it('streams an unknown-length push body as chunked', async () => {
  const upstream = inject('scmUpstreamEchoUrl') as string;
  const bytes = new TextEncoder().encode(BODY);
  const received = await forwardPush(
    upstream,
    new Request(`${upstream}/acme/repo.git/git-receive-pack`, {
      method: 'POST',
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      }),
      duplex: 'half',
    } as RequestInit)
  );

  expect(received).toEqual({ transferEncoding: 'chunked', contentLength: null, body: BODY });
});
