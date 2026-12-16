import { describe, expect, it } from '@jest/globals';
import { createCallerFactory } from '@kilocode/web-shared/lib/trpc/init';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import type { SandboxSelectionCapabilities } from '@kilocode/worker-utils/sandbox-allocation';
import { readPersonalContainersBillingMode } from '@/lib/cloud-agent/compute-billing-mode';
import { computeBillingRouter } from './compute-billing-router';

let mockCapabilities: SandboxSelectionCapabilities;

jest.mock('@/lib/cloud-agent/compute-billing-mode', () => ({
  readPersonalContainersBillingMode: jest.fn(),
}));
jest.mock('@/lib/cloud-agent-next/request-control-token', () => ({
  createCloudAgentControlToken: jest.fn(async () => 'token'),
}));
jest.mock('@/lib/cloud-agent-next/cloud-agent-client', () => ({
  createCloudAgentNextClient: () => ({
    getSandboxSelectionOptions: async () => mockCapabilities,
  }),
}));

const createCaller = createCallerFactory(computeBillingRouter);
const repository = {
  repositoryType: 'github',
  repositoryFullName: 'acme/repo',
  environmentAllocation: null,
} as const;

async function caller() {
  const user = await insertTestUser();
  return { user, caller: createCaller({ user }) };
}

describe('personalLaunchBillingMode', () => {
  it.each(['shadow', 'paid'] as const)(
    'reports %s for the Kilo-metered sandbox the session would start in',
    async billingMode => {
      mockCapabilities = {
        enabled: false,
        defaultDestination: {
          provider: { id: 'cloudflare-containers', account: 'kilo' },
          instanceType: 'standard-3',
        },
        options: [],
      };
      jest.mocked(readPersonalContainersBillingMode).mockResolvedValueOnce(billingMode);
      const { user, caller: api } = await caller();
      await expect(api.personalLaunchBillingMode(repository)).resolves.toEqual({ billingMode });
      expect(readPersonalContainersBillingMode).toHaveBeenLastCalledWith(user.id, 'standard-3');
    }
  );

  it.each([
    { provider: { id: 'vercel', account: 'byoc' }, instanceType: 'small' },
    { provider: { id: 'cloudflare', account: 'kilo' }, instanceType: 'single' },
  ] as const)(
    'reports no billing mode for a sandbox Kilo does not meter: %j',
    async destination => {
      mockCapabilities = { enabled: false, defaultDestination: destination, options: [] };
      jest.mocked(readPersonalContainersBillingMode).mockClear();
      const { caller: api } = await caller();
      await expect(api.personalLaunchBillingMode(repository)).resolves.toEqual({
        billingMode: null,
      });
      expect(readPersonalContainersBillingMode).not.toHaveBeenCalled();
    }
  );
});
