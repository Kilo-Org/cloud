import type { AccountImportContinuityRead } from '@kilocode/uts-contracts';
import {
  continuityContextFromEnv,
  createUtsImportContinuityReader,
  invalidateUtsImportContinuityCache,
  peekUtsImportContinuityRegistrations,
} from './account-import-provider-registration';

beforeEach(() => invalidateUtsImportContinuityCache());
afterEach(() => invalidateUtsImportContinuityCache());

const issuers = {
  openai: 'https://auth.openai.com',
  claude: 'https://identity.anthropic.com/users',
};
const production = {
  NODE_ENV: 'production',
  VERCEL: '1',
  VERCEL_ENV: 'production',
  VERCEL_TARGET_ENV: 'production',
};

it('does not approve a provider outside production or without approval', () => {
  for (const env of [
    production,
    { ...production, VERCEL_ENV: 'preview', UTS_ACCOUNT_IMPORT_PROVIDERS: 'openai' },
    { ...production, VERCEL: undefined, UTS_ACCOUNT_IMPORT_PROVIDERS: 'openai' },
  ]) {
    const context = continuityContextFromEnv({ ...env, OPENAI_CLIENT_ID: 'legacy' }, issuers);
    expect(context.approvedProviders.size).toBe(0);
  }
});

it('reads the legacy registration but ignores all old Web copies of UTS registration settings', () => {
  const context = continuityContextFromEnv(
    {
      ...production,
      UTS_ACCOUNT_IMPORT_PROVIDERS: 'openai,apple,claude,anaconda,gitlab,linkedin',
      OPENAI_CLIENT_ID: 'openai-web',
      UTS_ACCOUNT_IMPORT_OPENAI_CLIENT_ID: 'ignored-copy',
      APPLE_CLIENT_ID: 'apple-web',
      APPLE_TEAM_ID: 'legacy-team',
      UTS_ACCOUNT_IMPORT_APPLE_TEAM_ID: 'ignored-team',
      CLAUDE_SIGN_IN_CLIENT_ID: 'claude-web',
      ANACONDA_CLIENT_ID: 'anaconda-web',
      GITLAB_CLIENT_ID: 'gitlab-web',
      LINKEDIN_CLIENT_ID: 'linkedin-web',
    },
    issuers
  );
  expect(context.registrations).toEqual({
    openai: { issuer: issuers.openai, clientId: 'openai-web', teamId: null },
    apple: { issuer: 'https://appleid.apple.com', clientId: 'apple-web', teamId: 'legacy-team' },
    claude: { issuer: issuers.claude, clientId: 'claude-web', teamId: null },
    anaconda: {
      issuer: 'https://auth.anaconda.com/api/auth',
      clientId: 'anaconda-web',
      teamId: null,
    },
    gitlab: { issuer: 'https://gitlab.com', clientId: 'gitlab-web', teamId: null },
    linkedin: { issuer: 'https://www.linkedin.com/oauth', clientId: 'linkedin-web', teamId: null },
  });
});

it('lazily shares exactly one readback per invocation and forwards its deadline', async () => {
  const temporary = { status: 'unavailable', retryAfterMs: 2000 } as const;
  const healthy = { status: 'read', registrations: {} } as const;
  const read = jest.fn().mockResolvedValueOnce(temporary).mockResolvedValueOnce(healthy);
  const deadline = new AbortController().signal;
  const once = createUtsImportContinuityReader(deadline, read);
  expect(read).not.toHaveBeenCalled();
  expect(await Promise.all([once(), once()])).toEqual([temporary, temporary]);
  expect(read).toHaveBeenCalledTimes(1);
  expect(read).toHaveBeenCalledWith(deadline);
  expect(await createUtsImportContinuityReader(undefined, read)()).toEqual(healthy);
});

it('reuses a successful readback across reader instances within the TTL window', async () => {
  const healthy = { status: 'read', registrations: {} } as const;
  const read = jest.fn<Promise<AccountImportContinuityRead>, [AbortSignal?]>(async () => healthy);
  expect(await createUtsImportContinuityReader(undefined, read)()).toEqual(healthy);
  expect(await createUtsImportContinuityReader(undefined, read)()).toEqual(healthy);
  expect(read).toHaveBeenCalledTimes(1);
});

it('expires a cached readback after the TTL elapsed', async () => {
  const healthy = { status: 'read', registrations: {} } as const;
  const read = jest.fn<Promise<AccountImportContinuityRead>, [AbortSignal?]>(async () => healthy);
  const now = jest.spyOn(Date, 'now').mockReturnValue(1_000);
  try {
    await createUtsImportContinuityReader(undefined, read)();
    await createUtsImportContinuityReader(undefined, read)();
    expect(read).toHaveBeenCalledTimes(1);
    now.mockReturnValue(1_000 + 60_000);
    await createUtsImportContinuityReader(undefined, read)();
    expect(read).toHaveBeenCalledTimes(2);
  } finally {
    now.mockRestore();
  }
});

it('invalidates cached readbacks and keeps stale in-flight reads out of the cache', async () => {
  const warm = { status: 'read', registrations: { openai: { status: 'unattested' } } } as const;
  const stale = { status: 'read', registrations: { openai: { status: 'invalid' } } } as const;
  const fresh = { status: 'read', registrations: { anthropic: { status: 'mismatch' } } } as const;
  const deferred = Promise.withResolvers<AccountImportContinuityRead>();
  const read = jest
    .fn<Promise<AccountImportContinuityRead>, [AbortSignal?]>()
    .mockResolvedValueOnce(warm)
    .mockReturnValueOnce(deferred.promise)
    .mockResolvedValueOnce(fresh);
  expect(await createUtsImportContinuityReader(undefined, read)()).toEqual(warm);
  invalidateUtsImportContinuityCache();
  const pending = createUtsImportContinuityReader(undefined, read)();
  expect(read).toHaveBeenCalledTimes(2);
  invalidateUtsImportContinuityCache();
  deferred.resolve(stale);
  expect(await pending).toEqual(stale);
  expect(
    peekUtsImportContinuityRegistrations(createUtsImportContinuityReader(undefined, read))
  ).toBeUndefined();
  const next = createUtsImportContinuityReader(undefined, read);
  expect(await next()).toEqual(fresh);
  expect(read).toHaveBeenCalledTimes(3);
  expect(peekUtsImportContinuityRegistrations(next)).toEqual(fresh.registrations);
});

it('bounds cached readbacks to the newest entries', async () => {
  const healthy = { status: 'read', registrations: {} } as const;
  const reads = Array.from({ length: 17 }, () =>
    jest.fn<Promise<AccountImportContinuityRead>, [AbortSignal?]>(async () => healthy)
  );
  for (const read of reads) await createUtsImportContinuityReader(undefined, read)();
  await createUtsImportContinuityReader(undefined, reads[0]!)();
  expect(reads[0]).toHaveBeenCalledTimes(2);
  await createUtsImportContinuityReader(undefined, reads[16]!)();
  expect(reads[16]).toHaveBeenCalledTimes(1);
});

it.each([
  ['unavailable', { status: 'unavailable', retryAfterMs: 2_000 }],
  ['invalid', { status: 'invalid' }],
  ['budget_exhausted', { status: 'budget_exhausted' }],
] as const)('does not cache a %s read across reader instances', async (_label, answer) => {
  const read = jest.fn<Promise<AccountImportContinuityRead>, [AbortSignal?]>(async () => answer);
  await createUtsImportContinuityReader(undefined, read)();
  await createUtsImportContinuityReader(undefined, read)();
  expect(read).toHaveBeenCalledTimes(2);
});

it('does not cache a read containing a per-provider unavailable result', async () => {
  const degraded = {
    status: 'read',
    registrations: { openai: { status: 'unavailable' }, anthropic: { status: 'unattested' } },
  } as const;
  const healthy = {
    status: 'read',
    registrations: { anthropic: { status: 'unattested' } },
  } as const;
  const read = jest
    .fn<Promise<AccountImportContinuityRead>, [AbortSignal?]>()
    .mockResolvedValueOnce(degraded)
    .mockResolvedValueOnce(healthy);
  const first = createUtsImportContinuityReader(undefined, read);
  expect(await first()).toEqual(degraded);
  expect(peekUtsImportContinuityRegistrations(first)).toEqual(degraded.registrations);
  const next = createUtsImportContinuityReader(undefined, read);
  expect(peekUtsImportContinuityRegistrations(next)).toBeUndefined();
  expect(await next()).toEqual(healthy);
  expect(read).toHaveBeenCalledTimes(2);
});

it('does not let an older in-flight read overwrite a fresher cached entry', async () => {
  const older = { status: 'read', registrations: { openai: { status: 'invalid' } } } as const;
  const fresher = {
    status: 'read',
    registrations: { anthropic: { status: 'unattested' } },
  } as const;
  const deferred = Promise.withResolvers<AccountImportContinuityRead>();
  const read = jest
    .fn<Promise<AccountImportContinuityRead>, [AbortSignal?]>()
    .mockReturnValueOnce(deferred.promise)
    .mockResolvedValueOnce(fresher);
  const olderRead = createUtsImportContinuityReader(new AbortController().signal, read)();
  const freshRead = createUtsImportContinuityReader(undefined, read);
  expect(await freshRead()).toEqual(fresher);
  deferred.resolve(older);
  expect(await olderRead).toEqual(older);
  expect(
    peekUtsImportContinuityRegistrations(createUtsImportContinuityReader(undefined, read))
  ).toEqual(fresher.registrations);
  expect(await createUtsImportContinuityReader(undefined, read)()).toEqual(fresher);
  expect(read).toHaveBeenCalledTimes(2);
});

it('does not cache rejected readbacks across reader instances', async () => {
  const healthy = { status: 'read', registrations: {} } as const;
  const read = jest
    .fn<Promise<AccountImportContinuityRead>, [AbortSignal?]>()
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(healthy);
  await expect(createUtsImportContinuityReader(undefined, read)()).rejects.toThrow('offline');
  expect(await createUtsImportContinuityReader(undefined, read)()).toEqual(healthy);
  expect(read).toHaveBeenCalledTimes(2);
});

it('coalesces un-deadlined readers and races a joining deadline without aborting peers', async () => {
  const healthy = { status: 'read', registrations: {} } as const;
  const deferred = Promise.withResolvers<AccountImportContinuityRead>();
  const read = jest.fn<Promise<AccountImportContinuityRead>, [AbortSignal?]>(
    () => deferred.promise
  );
  const first = createUtsImportContinuityReader(undefined, read)();
  const second = createUtsImportContinuityReader(undefined, read)();
  const controller = new AbortController();
  const bounded = createUtsImportContinuityReader(controller.signal, read)();
  expect(read).toHaveBeenCalledTimes(1);
  controller.abort();
  expect(await bounded).toEqual({ status: 'budget_exhausted' });
  deferred.resolve(healthy);
  expect(await Promise.all([first, second])).toEqual([healthy, healthy]);
  expect(read).toHaveBeenCalledTimes(1);
});

it('does not coalesce an un-deadlined reader onto a deadlined in-flight read', async () => {
  const healthy = { status: 'read', registrations: {} } as const;
  const read = jest
    .fn<Promise<AccountImportContinuityRead>, [AbortSignal?]>()
    .mockImplementationOnce(deadline => {
      if (deadline === undefined) return Promise.resolve(healthy);
      return new Promise((_resolve, reject) => {
        deadline.addEventListener('abort', () => reject(new Error('deadline aborted')), {
          once: true,
        });
      });
    })
    .mockResolvedValueOnce(healthy);
  const controller = new AbortController();
  const bounded = createUtsImportContinuityReader(controller.signal, read)();
  const peer = createUtsImportContinuityReader(undefined, read)();
  expect(read).toHaveBeenCalledTimes(2);
  controller.abort();
  await expect(bounded).rejects.toThrow('deadline aborted');
  expect(await peer).toEqual(healthy);
});

it('peeks cached or reader-resolved registrations synchronously without reading', async () => {
  const healthy = { status: 'read', registrations: {} } as const;
  const read = jest.fn<Promise<AccountImportContinuityRead>, [AbortSignal?]>(async () => healthy);
  const cold = createUtsImportContinuityReader(undefined, read);
  expect(peekUtsImportContinuityRegistrations(cold)).toBeUndefined();
  expect(read).not.toHaveBeenCalled();
  await cold();
  expect(peekUtsImportContinuityRegistrations(cold)).toEqual(healthy.registrations);
  const warm = createUtsImportContinuityReader(undefined, read);
  expect(peekUtsImportContinuityRegistrations(warm)).toEqual(healthy.registrations);
  expect(read).toHaveBeenCalledTimes(1);
});
