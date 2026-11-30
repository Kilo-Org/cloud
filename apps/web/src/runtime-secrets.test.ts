import { readServerSecret, serverSecretFromSts } from '@kilocode/web-shared/lib/server-secret';
import { installWebRuntimeSecrets } from './runtime-secrets';

const originalRead = globalThis.__kilocodeServerSecretRead;

afterEach(() => {
  globalThis.__kilocodeServerSecretRead = originalRead;
  jest.restoreAllMocks();
});

it.each([undefined, 'env'])('keeps environment credential bytes with selector %s', async source => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    SECRETS_SOURCE: source,
    VERCEL_ENV: 'production',
    VERCEL_TARGET_ENV: 'production',
  });
  const bytes = '  fixture\r\nvalue  ';
  installWebRuntimeSecrets();

  await expect(readServerSecret('MODELS_HEALTH_SECRET', bytes)).resolves.toBe(bytes);
  await expect(readServerSecret('DATA_EXPORT_POSTGRES_URL', bytes)).resolves.toBe(bytes);
});

it('installs once per isolate and keeps the existing production enrollment', () => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    SECRETS_SOURCE: 'sts',
    VERCEL_ENV: 'production',
    VERCEL_TARGET_ENV: 'production',
  });
  installWebRuntimeSecrets();
  const installed = globalThis.__kilocodeServerSecretRead;
  installWebRuntimeSecrets();

  expect(globalThis.__kilocodeServerSecretRead).toBe(installed);
  expect(serverSecretFromSts('MODELS_HEALTH_SECRET')).toBe(true);
  expect(serverSecretFromSts('DATA_EXPORT_POSTGRES_URL')).toBe(false);
  expect(serverSecretFromSts('REDIS_URL')).toBe(false);
});
