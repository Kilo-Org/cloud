import { PROVIDER_DESCRIPTORS, type RetiredSandboxProvider } from '../shared/sandbox-provider.js';
import type {
  ProviderAdapter,
  ProviderCreateIntent,
  ProviderObservation,
  ProviderStartupCommand,
  ProviderLaunchOptions,
  ProviderLaunchResult,
  StopResult,
} from './provider.js';

type RetiredOperation = 'create' | 'launch' | 'admission';

export class RetiredSandboxProviderError extends Error {
  constructor(provider: RetiredSandboxProvider, operation: RetiredOperation) {
    super(
      `The ${PROVIDER_DESCRIPTORS[provider].label} sandbox runtime has been retired and cannot start compute (${operation})`
    );
    this.name = 'RetiredSandboxProviderError';
  }
}

/**
 * Read-only adapter for a persisted pin on a retired runtime. Status, release
 * and deletion still see a terminal runtime, but no operation can create,
 * launch or admit compute on it. The Session DO fails stored work with the
 * user-facing reason (`retiredRuntimeMessage`) before it reaches this adapter.
 */
export function createRetiredProviderAdapter(provider: RetiredSandboxProvider): ProviderAdapter {
  return {
    async ensureBillingAdmission() {
      throw new RetiredSandboxProviderError(provider, 'admission');
    },
    async create(_intent: ProviderCreateIntent) {
      throw new RetiredSandboxProviderError(provider, 'create');
    },
    async launch(
      _ref: string,
      _startup: { command: ProviderStartupCommand; env: Record<string, string> },
      _options?: ProviderLaunchOptions
    ): Promise<ProviderLaunchResult> {
      throw new RetiredSandboxProviderError(provider, 'launch');
    },
    async observe(ref): Promise<ProviderObservation> {
      return { status: 'terminal', ...(ref === null ? {} : { providerRef: ref }) };
    },
    async stop(): Promise<StopResult> {
      return 'terminal';
    },
    async ensureLeaseAtLeast() {},
    async logs(ref): Promise<string> {
      return `${provider} ${ref} (retired)`;
    },
  };
}
