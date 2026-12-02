import { runStripeRenewalBatches } from '@/lib/kiloclaw/admin-stripe-renewal-batch';
import { GET } from './route';

jest.mock('@kilocode/web-shared/lib/server-secret', () => ({
  readServerSecret: jest.fn().mockResolvedValue('native-cron-fixture'),
}));

jest.mock('@/lib/kiloclaw/admin-stripe-renewal-batch', () => ({
  runStripeRenewalBatches: jest.fn().mockResolvedValue({}),
}));

beforeEach(() => {
  jest.clearAllMocks();
  jest.replaceProperty(process, 'env', { ...process.env, WEB_CRON_RECEIVER_AUTH: 'sts' });
});

afterEach(() => jest.restoreAllMocks());

it('runs the authorized native renewal when the migrated cron receivers are STS-only', async () => {
  const response = await GET(
    new Request('http://localhost/api/cron/process-kiloclaw-stripe-renewals', {
      headers: { authorization: 'Bearer native-cron-fixture' },
    })
  );
  expect(response.status).toBe(200);
  expect(runStripeRenewalBatches).toHaveBeenCalledTimes(1);
});

it('rejects a non-native credential without executing renewal', async () => {
  const response = await GET(
    new Request('http://localhost/api/cron/process-kiloclaw-stripe-renewals', {
      headers: { authorization: 'Bearer worker-fixture', 'x-kilo-scheduled-at': '0' },
    })
  );
  expect(response.status).toBe(401);
  expect(runStripeRenewalBatches).not.toHaveBeenCalled();
});
