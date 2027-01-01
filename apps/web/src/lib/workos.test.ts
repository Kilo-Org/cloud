jest.mock('@workos-inc/node', () => {
  const mockWorkOSInstance = {
    organizations: {
      listOrganizations: jest.fn(),
    },
  };

  return {
    WorkOS: jest.fn(() => mockWorkOSInstance),
    mockWorkOSInstance,
  };
});

import { WorkOS } from '@workos-inc/node';
import { getWorkOsClient } from '@/lib/workos';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';

beforeEach(() => {
  jest.replaceProperty(process, 'env', { ...process.env, WORKOS_API_KEY: 'workos-test-key' });
});

afterEach(() => jest.restoreAllMocks());

test('uses the selected WorkOS key and rejects a missing selected key before calling the SDK', async () => {
  const previousRead = globalThis.__kilocodeServerSecretRead;
  const missing = new Error('Selected WorkOS key is missing');
  const constructor = jest.mocked(WorkOS);
  try {
    await getWorkOsClient();
    expect(constructor).toHaveBeenLastCalledWith('workos-test-key');

    installServerSecretRead(async name => {
      expect(name).toBe('WORKOS_API_KEY');
      return 'selected-workos-test-key';
    });
    await getWorkOsClient();
    expect(constructor).toHaveBeenLastCalledWith('selected-workos-test-key');
    // A caller that passes a budget forwards it; a caller without one keeps the one-argument form.
    await getWorkOsClient({ timeout: 5_000, maxRetries: 0 });
    expect(constructor).toHaveBeenLastCalledWith('selected-workos-test-key', {
      timeout: 5_000,
      maxRetries: 0,
    });
    const calls = constructor.mock.calls.length;

    installServerSecretRead(async () => {
      throw missing;
    });
    await expect(getWorkOsClient()).rejects.toBe(missing);
    expect(constructor).toHaveBeenCalledTimes(calls);
  } finally {
    globalThis.__kilocodeServerSecretRead = previousRead;
  }
});
