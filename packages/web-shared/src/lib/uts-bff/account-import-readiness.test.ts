import { createUtsAuthorityHeartbeat, createUtsImportReadiness } from './account-import-readiness';

const issuer = 'http://127.0.0.1:7700/';

it.each([
  [404, { error: 'not_found' }],
  [503, { error: 'bulk_import_not_ready' }],
  [200, { outcome: 'off' }],
  [200, { outcome: 'ready', incompatible: true }],
] as const)('does not treat readiness response %i %j as authority', async (status, body) => {
  const check = createUtsImportReadiness(
    issuer,
    async () => 'synthetic',
    async () => Response.json(body, { status })
  );
  expect(await check(AbortSignal.timeout(1000))).toBe(false);
});

it('requires the exact UTS readiness contract under the authority scope', async () => {
  const mint = jest.fn(async () => 'synthetic');
  const fetcher = jest.fn(async () => Response.json({ outcome: 'ready' }));
  const check = createUtsImportReadiness(issuer, mint, fetcher);
  expect(await check(AbortSignal.timeout(1000))).toBe(true);
  expect(mint).toHaveBeenCalledWith({ audience: 'uts', scope: 'uts:authority.sync' });
  expect(fetcher).toHaveBeenCalledWith(
    new URL('/internal/authority/readiness/check', issuer),
    expect.objectContaining({ method: 'POST', body: '{}', redirect: 'error' })
  );
});

it('accepts only a heartbeat echo for the exact generation and cutoff', async () => {
  const request = { accept_by: 12345, generation: 72 };
  const fetcher = jest.fn(async () => Response.json({ ready: true, ...request }));
  const pulse = createUtsAuthorityHeartbeat(issuer, async () => 'synthetic', fetcher);
  expect(await pulse(AbortSignal.timeout(1000), request)).toBe('accepted');
  fetcher.mockResolvedValueOnce(Response.json({ ready: true, ...request, generation: 71 }));
  expect(await pulse(AbortSignal.timeout(1000), request)).toBeUndefined();
  expect(fetcher).toHaveBeenCalledWith(
    new URL('/internal/authority/readiness/heartbeat', issuer),
    expect.objectContaining({
      method: 'POST',
      body: JSON.stringify(request),
      headers: { Authorization: 'Bearer synthetic', 'Content-Type': 'application/json' },
      redirect: 'error',
    })
  );
});

it('does not dispatch readiness HTTP after mint outlives the caller', async () => {
  const controller = new AbortController();
  const pendingToken = Promise.withResolvers<string>();
  const fetcher = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>();
  const check = createUtsImportReadiness(issuer, () => pendingToken.promise, fetcher);
  const result = check(controller.signal);
  controller.abort();
  expect(await result).toBe(false);
  pendingToken.resolve('synthetic');
  await pendingToken.promise;
  expect(fetcher).not.toHaveBeenCalled();
});
