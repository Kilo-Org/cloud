import { readInternalApiSecret } from '@kilocode/web-shared/lib/internal-api-secret';
import { stsCallerToken } from '@kilocode/web-shared/lib/sts-service-tokens';
import { KiloClawInternalClient } from './kiloclaw-internal-client';

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  get KILOCLAW_API_URL() {
    return process.env.KILOCLAW_API_URL;
  },
}));
jest.mock('@kilocode/web-shared/lib/internal-api-secret', () => ({
  readInternalApiSecret: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/sts-service-tokens', () => ({
  ...jest.requireActual<object>('@kilocode/web-shared/lib/sts-service-tokens'),
  stsCallerToken: jest.fn(),
}));

const productionOrigin = 'https://claw.kilosessions.ai';
const originalEnv = process.env;
const mint = jest.mocked(stsCallerToken);
const readLegacy = jest.mocked(readInternalApiSecret);

beforeEach(() => {
  process.env = {
    ...originalEnv,
    VERCEL_ENV: 'production',
    VERCEL_TARGET_ENV: 'production',
    KILO_STS_WORKLOAD: 'web',
    KILOCLAW_API_URL: `${productionOrigin}/`,
  };
  mint.mockReset().mockResolvedValue('test-platform-token');
  readLegacy.mockReset().mockResolvedValue('test-legacy-key');
});

afterEach(() => {
  process.env = originalEnv;
  jest.restoreAllMocks();
});

it('sends only the scoped bearer to the canonical production origin for JSON and archive requests', async () => {
  const archive = new Response(new Uint8Array([0x50, 0x4b]));
  const fetchSpy = jest
    .spyOn(global, 'fetch')
    .mockResolvedValueOnce(Response.json([]))
    .mockResolvedValueOnce(archive);
  const client = new KiloClawInternalClient();

  await expect(client.listVersions()).resolves.toEqual([]);
  await expect(client.exportOpenclawWorkspace('user-123', { format: 'zip' })).resolves.toBe(archive);

  expect(mint.mock.calls).toEqual([
    ['production', { audience: 'kiloclaw', scope: 'kiloclaw:platform.web.call' }],
    ['production', { audience: 'kiloclaw', scope: 'kiloclaw:platform.web.call' }],
  ]);
  expect(readLegacy).not.toHaveBeenCalled();
  const options = {
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-platform-token' },
    redirect: 'error',
  };
  expect(fetchSpy.mock.calls).toEqual([
    [`${productionOrigin}/api/platform/versions`, options],
    [
      `${productionOrigin}/api/platform/files/export-openclaw-workspace`,
      { ...options, method: 'POST', body: JSON.stringify({ userId: 'user-123', format: 'zip' }) },
    ],
  ]);
});

it('refuses to send in production when STS cannot supply a credential, even with a legacy key', async () => {
  mint.mockRejectedValue(new Error('missing STS credential'));
  jest.spyOn(console, 'error').mockImplementation(() => {});
  const fetchSpy = jest.spyOn(global, 'fetch').mockRejectedValue(new Error('unexpected fetch'));

  await expect(new KiloClawInternalClient().listVersions()).rejects.toMatchObject({
    name: 'ServiceSenderCredentialError',
  });
  expect(readLegacy).not.toHaveBeenCalled();
  expect(fetchSpy).not.toHaveBeenCalled();
});

it('rejects a noncanonical production destination before minting or sending', async () => {
  process.env.KILOCLAW_API_URL = `${productionOrigin}:8443`;
  jest.spyOn(console, 'error').mockImplementation(() => {});
  const fetchSpy = jest.spyOn(global, 'fetch').mockRejectedValue(new Error('unexpected fetch'));

  await expect(new KiloClawInternalClient().listVersions()).rejects.toMatchObject({
    failure: { kind: 'refused', reason: 'insecure_url' },
  });
  expect(mint).not.toHaveBeenCalled();
  expect(readLegacy).not.toHaveBeenCalled();
  expect(fetchSpy).not.toHaveBeenCalled();
});

it('uses only the legacy key in local development without STS', async () => {
  delete process.env.VERCEL;
  delete process.env.VERCEL_ENV;
  delete process.env.VERCEL_TARGET_ENV;
  delete process.env.STS_URL;
  process.env.KILOCLAW_API_URL = 'http://localhost:8795';
  const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(Response.json([]));

  await expect(new KiloClawInternalClient().listVersions()).resolves.toEqual([]);

  expect(mint).not.toHaveBeenCalled();
  expect(fetchSpy.mock.calls).toEqual([
    [
      'http://localhost:8795/api/platform/versions',
      {
        headers: { 'Content-Type': 'application/json', 'x-internal-api-key': 'test-legacy-key' },
        redirect: 'error',
      },
    ],
  ]);
});
