import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';

const mockLoadEnv = jest.fn();
const mockCloseAllDrizzleConnections = jest.fn<() => Promise<void>>();
let closedPromise: Promise<void>;
let resolveClosed: () => void;

jest.mock('@/lib/load-env', () => {
  mockLoadEnv();
  return {};
});

jest.mock('drizzle-orm', () => ({
  eq: jest.fn(),
  desc: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/balanceCache', () => ({
  forceImmediateExpirationRecomputation: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {},
  closeAllDrizzleConnections: () => mockCloseAllDrizzleConnections(),
}));

jest.mock('@kilocode/web-shared/lib/kilo-pass/constants', () => ({
  KILO_PASS_TIER_CONFIG: {},
}));

jest.mock('@kilocode/web-shared/lib/kilo-pass/dayjs', () => ({
  dayjs: jest.fn(),
}));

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
  kilocode_users: {},
}));

async function loadScript() {
  await import('@/scripts/dev-apply-kilo-pass-referral');
}

describe('dev-apply-kilo-pass-referral script environment', () => {
  const originalArgv = process.argv;
  const originalEnv = {
    IS_IN_AUTOMATED_TEST: process.env.IS_IN_AUTOMATED_TEST,
    NEXT_PUBLIC_EVENT_SERVICE_URL: process.env.NEXT_PUBLIC_EVENT_SERVICE_URL,
    NEXT_PUBLIC_KILO_CHAT_URL: process.env.NEXT_PUBLIC_KILO_CHAT_URL,
    NODE_ENV: process.env.NODE_ENV,
    POSTGRES_CONNECT_TIMEOUT: process.env.POSTGRES_CONNECT_TIMEOUT,
    POSTGRES_SCRIPT_URL: process.env.POSTGRES_SCRIPT_URL,
    POSTGRES_URL: process.env.POSTGRES_URL,
  };

  afterEach(() => {
    process.argv = originalArgv;
    process.exitCode = undefined;
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    jest.restoreAllMocks();
  });

  beforeEach(() => {
    jest.resetModules();
    jest.clearAllMocks();
    closedPromise = new Promise(resolve => {
      resolveClosed = resolve;
    });
    mockCloseAllDrizzleConnections.mockReset().mockImplementation(async () => {
      resolveClosed();
    });

    Reflect.set(process.env, 'NODE_ENV', 'test');
    process.env.POSTGRES_URL = 'postgres://db.example.test:5432/app';
    delete process.env.POSTGRES_SCRIPT_URL;
    process.env.POSTGRES_CONNECT_TIMEOUT = '1234';
    delete process.env.IS_IN_AUTOMATED_TEST;
    delete process.env.NEXT_PUBLIC_KILO_CHAT_URL;
    delete process.env.NEXT_PUBLIC_EVENT_SERVICE_URL;
    process.argv = ['node', 'script'];
    process.exitCode = undefined;

    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  test('delegates environment loading to the shared loader without mutating env defaults', async () => {
    await loadScript();
    await closedPromise;
    await new Promise(resolve => setImmediate(resolve));

    expect(mockLoadEnv).toHaveBeenCalledTimes(1);
    expect(process.env.NODE_ENV).toBe('test');
    expect(process.env.POSTGRES_SCRIPT_URL).toBeUndefined();
    expect(process.env.POSTGRES_URL).toBe('postgres://db.example.test:5432/app');
    expect(process.env.POSTGRES_CONNECT_TIMEOUT).toBe('1234');
    expect(process.env.IS_IN_AUTOMATED_TEST).toBeUndefined();
    expect(process.env.NEXT_PUBLIC_KILO_CHAT_URL).toBeUndefined();
    expect(process.env.NEXT_PUBLIC_EVENT_SERVICE_URL).toBeUndefined();
    expect(process.exitCode).toBe(1);
    expect(console.error).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Missing email argument' })
    );
  });
});
