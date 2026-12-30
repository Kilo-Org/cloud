export {};

const mockLoadEnv = jest.fn();
const mockClose = jest.fn(async (..._args: unknown[]) => {});
const mockFindFirst = jest.fn(async (..._args: unknown[]) => undefined);
const mockForceExpiration = jest.fn(async (..._args: unknown[]) => {});
const mockTransaction = jest.fn(async (..._args: unknown[]) => undefined);

jest.mock('@/lib/load-env', () => {
  mockLoadEnv();
  return {};
});
jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {
    query: { kilocode_users: { findFirst: (...args: unknown[]) => mockFindFirst(...args) } },
    transaction: (...args: unknown[]) => mockTransaction(...args),
  },
  closeAllDrizzleConnections: (...args: unknown[]) => mockClose(...args),
}));
jest.mock('@kilocode/web-shared/lib/balanceCache', () => ({
  forceImmediateExpirationRecomputation: (...args: unknown[]) => mockForceExpiration(...args),
}));
jest.mock('drizzle-orm', () => ({ desc: jest.fn(), eq: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/kilo-pass/constants', () => ({ KILO_PASS_TIER_CONFIG: {} }));
jest.mock('@kilocode/web-shared/lib/kilo-pass/dayjs', () => ({ dayjs: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/kilo-pass/enums', () => ({
  KiloPassCadence: { Monthly: 'monthly' },
  KiloPassIssuanceSource: { StripeInvoice: 'stripe_invoice' },
}));
jest.mock('@kilocode/web-shared/lib/kilo-pass/issuance', () => ({
  applyPendingKiloPassReferralBonusForIssuance: jest.fn(),
  createOrGetIssuanceHeader: jest.fn(),
  issueBaseCreditsForIssuance: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/kilo-pass/issue-month', () => ({
  computeIssueMonth: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/kilo-pass/state', () => ({
  getKiloPassStateForUser: jest.fn(),
}));
jest.mock('@kilocode/db/schema', () => ({
  kilo_pass_issuances: {},
  kilocode_users: { google_user_email: 'email' },
}));

const originalArgv = process.argv;
const originalExitCode = process.exitCode;
const envKeys = [
  'NODE_ENV',
  'POSTGRES_URL',
  'POSTGRES_SCRIPT_URL',
  'POSTGRES_CONNECT_TIMEOUT',
  'IS_IN_AUTOMATED_TEST',
  'NEXT_PUBLIC_KILO_CHAT_URL',
  'NEXT_PUBLIC_EVENT_SERVICE_URL',
] as const;
const savedEnv = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
const setEnv = (key: string, value: string | undefined): void => {
  if (value === undefined) {
    Reflect.deleteProperty(process.env, key);
  } else {
    Reflect.set(process.env, key, value);
  }
};

afterEach(() => {
  process.argv = originalArgv;
  process.exitCode = originalExitCode;
  for (const key of envKeys) {
    setEnv(key, savedEnv[key]);
  }
  jest.restoreAllMocks();
  jest.clearAllMocks();
});

it('uses the shared env loader without synthesizing environment defaults', async () => {
  setEnv('NODE_ENV', 'test');
  setEnv('POSTGRES_URL', 'postgres://example.test/app');
  setEnv('POSTGRES_SCRIPT_URL', undefined);
  setEnv('POSTGRES_CONNECT_TIMEOUT', undefined);
  setEnv('IS_IN_AUTOMATED_TEST', undefined);
  setEnv('NEXT_PUBLIC_KILO_CHAT_URL', undefined);
  setEnv('NEXT_PUBLIC_EVENT_SERVICE_URL', undefined);
  process.argv = ['node', 'dev-apply-kilo-pass-referral', 'user@example.com'];
  jest.spyOn(console, 'error').mockImplementation(() => {});

  const closed = new Promise<void>(resolve => {
    mockClose.mockImplementation(async () => resolve());
  });

  await jest.isolateModulesAsync(async () => {
    await import('@/scripts/dev-apply-kilo-pass-referral');
    await closed;
  });

  expect(mockLoadEnv).toHaveBeenCalled();
  expect(process.env.NODE_ENV).toBe('test');
  expect(process.env.POSTGRES_SCRIPT_URL).toBeUndefined();
  expect(process.env.POSTGRES_CONNECT_TIMEOUT).toBeUndefined();
  expect(process.env.IS_IN_AUTOMATED_TEST).toBeUndefined();
  expect(process.env.NEXT_PUBLIC_KILO_CHAT_URL).toBeUndefined();
  expect(process.env.NEXT_PUBLIC_EVENT_SERVICE_URL).toBeUndefined();
});
