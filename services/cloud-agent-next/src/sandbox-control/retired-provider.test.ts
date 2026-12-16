import { describe, expect, it } from 'vitest';
import { supervisorStartup } from '../../test/fixtures/supervisor-startup.js';
import { createRetiredProviderAdapter, RetiredSandboxProviderError } from './retired-provider.js';

const intent = { intentId: 'attempt-1', createdAt: 0, allocationName: 'ses-abcdef' };

type Adapter = ReturnType<typeof createRetiredProviderAdapter>;

describe.each(['cloudflare', 'vercel'] as const)('retired %s provider adapter', provider => {
  it.each([
    ['create', (adapter: Adapter) => adapter.create(intent)],
    [
      'launch',
      (adapter: Adapter) => adapter.launch('ses-abcdef', { command: supervisorStartup(), env: {} }),
    ],
    ['admission', (adapter: Adapter) => adapter.ensureBillingAdmission('ses-abcdef')],
  ] as const)('refuses %s compute with a specific retirement error', async (_name, run) => {
    await expect(run(createRetiredProviderAdapter(provider))).rejects.toBeInstanceOf(
      RetiredSandboxProviderError
    );
  });

  it('reports a persisted pin terminal for observe/stop and never leases compute', async () => {
    const adapter = createRetiredProviderAdapter(provider);

    await expect(adapter.observe('persisted-ref')).resolves.toEqual({
      status: 'terminal',
      providerRef: 'persisted-ref',
    });
    await expect(adapter.observe(null)).resolves.toEqual({ status: 'terminal' });
    await expect(adapter.stop('persisted-ref')).resolves.toBe('terminal');
    await expect(adapter.ensureLeaseAtLeast('persisted-ref', 60_000)).resolves.toBeUndefined();
    expect(adapter.describeRuntime).toBeUndefined();
    expect(adapter.environmentSnapshots).toBeUndefined();
  });
});
