import type {
  ObserveResult,
  ProviderAdapter,
  ProviderCreateIntent,
  StopResult,
} from '../../../src/sandbox-control/provider.js';

export type FakeProvider = {
  adapter: ProviderAdapter;
  createCalls: number;
  launchEnvs: Record<string, string>[];
  stopCalls: (string | null)[];
  stopResult: StopResult;
  observeStatus: ObserveResult;
  failFirstCreate: boolean;
};

export function createFakeProvider(): FakeProvider {
  const provider: FakeProvider = {
    adapter: null as unknown as ProviderAdapter,
    createCalls: 0,
    launchEnvs: [],
    stopCalls: [],
    stopResult: 'terminal',
    observeStatus: 'active',
    failFirstCreate: false,
  };
  provider.adapter = {
    async ensureBillingAdmission() {},
    async create(intent: ProviderCreateIntent) {
      provider.createCalls += 1;
      if (provider.failFirstCreate && provider.createCalls === 1) {
        throw new Error('provider create failed');
      }
      return { providerRef: `mem_${intent.intentId}` };
    },
    async launch(_ref, { env: launchEnv }) {
      provider.launchEnvs.push({ ...launchEnv });
      return { startSource: 'image' as const };
    },
    async observe(ref) {
      return {
        status: provider.observeStatus,
        ...(ref === null ? {} : { providerRef: ref }),
      };
    },
    async stop(ref) {
      provider.stopCalls.push(ref);
      return provider.stopResult;
    },
    async ensureLeaseAtLeast() {},
    async logs() {
      return '';
    },
  };
  return provider;
}
