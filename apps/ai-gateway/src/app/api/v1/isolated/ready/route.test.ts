import { afterEach, expect, it, jest } from '@jest/globals';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import { GET } from './route';

const originalSecretReader = globalThis.__kilocodeServerSecretRead;

afterEach(() => {
  globalThis.__kilocodeServerSecretRead = originalSecretReader;
});

it('attests the isolated inference policy when the fixed route credential is available', async () => {
  const reader = jest.fn(async (_name: string, _envValue: string) => 'fixture-provider-key');
  installServerSecretRead(reader);
  const response = await GET();
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  await expect(response.json()).resolves.toEqual({ isolatedRepositoryInferenceVersion: 1 });
  expect(reader).toHaveBeenCalledWith('OPENROUTER_API_KEY', expect.any(String));
});

it('does not attest readiness or expose credential details when the route key is unreadable', async () => {
  installServerSecretRead(async () => {
    throw new Error('private credential store details');
  });
  const response = await GET();
  expect(response.status).toBe(503);
  expect(response.headers.get('cache-control')).toBe('no-store');
  await expect(response.json()).resolves.toEqual({ error: 'Isolated inference unavailable' });
});

it('refuses an empty route key', async () => {
  installServerSecretRead(async () => '');
  expect((await GET()).status).toBe(503);
});
