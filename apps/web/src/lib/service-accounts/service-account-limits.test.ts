import {
  SERVICE_ACCOUNT_DAILY_LIMIT_MAX_USD,
  SERVICE_ACCOUNT_DESCRIPTION_MAX_LENGTH,
  SERVICE_ACCOUNT_MONTHLY_LIMIT_MAX_USD,
  SERVICE_ACCOUNT_NAME_MAX_LENGTH,
} from './service-account-limits';

describe('service account limits', () => {
  it('uses the canonical validation bounds', () => {
    expect(SERVICE_ACCOUNT_NAME_MAX_LENGTH).toBe(100);
    expect(SERVICE_ACCOUNT_DESCRIPTION_MAX_LENGTH).toBe(500);
    expect(SERVICE_ACCOUNT_DAILY_LIMIT_MAX_USD).toBe(2000);
    expect(SERVICE_ACCOUNT_MONTHLY_LIMIT_MAX_USD).toBe(100_000);
  });
});
