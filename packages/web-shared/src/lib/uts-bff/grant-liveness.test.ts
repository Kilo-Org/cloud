import {
  UTS_ENDPOINTS,
  UTS_GRANTS_LIVE_PATH,
  UTS_GRANTS_LIVE_SCOPE,
  UTS_INTERNAL_AUDIENCE,
} from '@kilocode/uts-contracts';
import { utsDeploymentEnvironment } from '@kilocode/web-shared/lib/user/uts-environment-transport';
import { createUtsGrantLiveness } from './grant-liveness';

const PAIR = { user_id: 'user-a', sid: '0b0e7c1e-4a5c-4f43-9a51-5b3c8f6f0a11' };

/** The exported reader's wiring, with this deployment's environment and stand-ins for STS and UTS. */
function livenessIn(deployment: Record<string, string>) {
  const mint = jest.fn(async () => 'minted.uts.token');
  const fetchImpl = jest.fn<Promise<Response>, Parameters<typeof fetch>>(async () =>
    Response.json({ live: [] })
  );
  const liveness = createUtsGrantLiveness({
    environment: () => utsDeploymentEnvironment(deployment),
    issuer: UTS_ENDPOINTS.production.issuer,
    mint,
    fetchImpl,
  });
  return { liveness, mint, fetchImpl };
}

describe('UTS grant liveness on the web app', () => {
  test.each([
    ['staging', { VERCEL: '1', VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'staging' }],
    ['development', { NODE_ENV: 'development' }],
    ['an unknown deployment', { VERCEL: '1', VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'preview' }],
  ])('gives no answer in %s, without minting or fetching', async (_label, deployment) => {
    const { liveness, mint, fetchImpl } = livenessIn(deployment);

    await expect(liveness([PAIR], new AbortController().signal)).resolves.toBeNull();

    expect(mint).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test('cancels an unread non-200 response body without changing the null answer', async () => {
    const { liveness, fetchImpl } = livenessIn({
      VERCEL: '1',
      VERCEL_ENV: 'production',
      VERCEL_TARGET_ENV: 'production',
    });
    const cancel = jest.fn();
    const body = new ReadableStream<Uint8Array>({ cancel });
    fetchImpl.mockResolvedValueOnce(new Response(body, { status: 503 }));

    await expect(liveness([PAIR], new AbortController().signal)).resolves.toBeNull();
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  test('asks the production UTS with a production token in production', async () => {
    const { liveness, mint, fetchImpl } = livenessIn({
      VERCEL: '1',
      VERCEL_ENV: 'production',
      VERCEL_TARGET_ENV: 'production',
    });

    // A complete answer naming nothing live: the takeover may proceed.
    await expect(liveness([PAIR], new AbortController().signal)).resolves.toEqual(new Set());

    expect(mint).toHaveBeenCalledWith({
      audience: UTS_INTERNAL_AUDIENCE,
      scope: UTS_GRANTS_LIVE_SCOPE,
    });
    expect(fetchImpl).toHaveBeenCalledWith(
      new URL(`${UTS_ENDPOINTS.production.issuer}${UTS_GRANTS_LIVE_PATH}`),
      expect.objectContaining({ method: 'POST' })
    );
  });
});
