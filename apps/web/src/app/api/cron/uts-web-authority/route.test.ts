import { drainWebAuthority } from '@kilocode/web-shared/lib/uts-bff/web-authority-drain';
import { drainWebAuthorityHold } from '@kilocode/web-shared/lib/uts-bff/web-authority-hold';
import { GET } from './route';

jest.mock('@kilocode/web-shared/lib/uts-bff/web-authority-drain', () => ({
  drainWebAuthority: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/web-authority-hold', () => ({
  drainWebAuthorityHold: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/web-authority-readiness', () => ({
  renewWebAuthorityReadiness: jest.fn(),
}));
jest.mock('@/lib/user', () => ({ softDeleteUser: jest.fn() }));

const counts = { enabled: true, claimed: 1, done: 1, dead: 0, retry: 0, expired: 0 } as const;

beforeEach(() => {
  jest.clearAllMocks();
  jest.replaceProperty(process, 'env', {
    ...process.env,
    CRON_SECRET: 'fixture-cron-secret',
    VERCEL_ENV: 'production',
    VERCEL_TARGET_ENV: 'production',
    UTS_WEB_ACCOUNT_COPY: 'on',
    UTS_WEB_AUTHORITY_OUTBOX: undefined,
    UTS_WEB_AUTHORITY_HEARTBEAT: undefined,
    UTS_BROWSER_SESSIONS: 'off',
  });
  jest.mocked(drainWebAuthority).mockResolvedValue(counts);
  jest.mocked(drainWebAuthorityHold).mockResolvedValue('idle');
});

afterEach(() => jest.restoreAllMocks());

function request(authorization = 'Bearer fixture-cron-secret') {
  return new Request('http://localhost/api/cron/uts-web-authority', {
    headers: { authorization },
  });
}

it.each([['production', 'production']])(
  'drains Web authority in %s/%s without browser sessions',
  async (environment, target) => {
    process.env.VERCEL_ENV = environment;
    process.env.VERCEL_TARGET_ENV = target;
    const response = await GET(request());
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      ...counts,
      holds: 'idle',
      ready: false,
    });
  }
);

it.each([
  ['preview', 'preview', 'on'],
  ['preview', 'staging', 'on'],
  ['development', 'development', 'on'],
  ['production', 'production', 'off'],
])('does not drain in %s/%s with copy %s', async (environment, target, copy) => {
  process.env.VERCEL_ENV = environment;
  process.env.VERCEL_TARGET_ENV = target;
  process.env.UTS_WEB_ACCOUNT_COPY = copy;
  const response = await GET(request());
  await expect(response.json()).resolves.toEqual({ enabled: false });
  expect(drainWebAuthority).not.toHaveBeenCalled();
});

it('rejects unauthorized production requests without draining', async () => {
  expect((await GET(request('Bearer wrong'))).status).toBe(401);
  expect(drainWebAuthority).not.toHaveBeenCalled();
});
