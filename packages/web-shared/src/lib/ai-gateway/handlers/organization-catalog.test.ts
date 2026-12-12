import { beforeEach, describe, expect, test } from '@jest/globals';
import { listUsableCustomRouters } from '@kilocode/web-shared/lib/ai-gateway/custom-routers';
import { usableCustomRouters } from './organization-catalog';

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/ai-gateway/custom-routers', () => ({
  listUsableCustomRouters: jest.fn(),
}));

const lookup = { userId: 'user-1', organizationId: 'org-1', endpoint: 'test' };

describe('usableCustomRouters', () => {
  beforeEach(() => {
    jest.mocked(listUsableCustomRouters).mockReset();
  });

  test('answers no routers on lookup failure so catalog listing still serves', async () => {
    jest.mocked(listUsableCustomRouters).mockRejectedValue(new Error('lookup unavailable'));
    await expect(usableCustomRouters(lookup)).resolves.toEqual([]);
  });

  test('rethrows a lookup failure when the caller requires the lookup', async () => {
    jest.mocked(listUsableCustomRouters).mockRejectedValue(new Error('lookup unavailable'));
    await expect(usableCustomRouters({ ...lookup, requireLookup: true })).rejects.toThrow(
      'lookup unavailable'
    );
  });
});
