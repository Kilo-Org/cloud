import type * as UtsContracts from '@kilocode/uts-contracts';
import { describe, expect, it, vi } from 'vitest';

const contract = vi.hoisted(() => ({
  model: 'contract/model' as const,
  prefix: '/contract-repository-inference' as const,
  gatewayPrefix: '/api/v9/contract-isolated' as const,
  operation: vi.fn((path: string) =>
    path === '/api/v9/contract-isolated/messages' ? 'messages' : null
  ),
}));

vi.mock('@kilocode/uts-contracts', async importOriginal => {
  const actual = await importOriginal<typeof UtsContracts>();
  return {
    ...actual,
    ISOLATED_REPOSITORY_INFERENCE_MODEL: contract.model,
    ISOLATED_REPOSITORY_INFERENCE_PREFIX: contract.prefix,
    ISOLATED_REPOSITORY_GATEWAY_PREFIX: contract.gatewayPrefix,
    isolatedRepositoryInferenceOperation: contract.operation,
    UtsEnvironmentSchema: { safeParse: (value: unknown) => ({ success: true, data: value }) },
    resourceOriginOf: () => 'https://example.test',
  };
});

describe('isolated repository gateway contract consumption', () => {
  it('re-exports the canonical model and sandbox prefix', async () => {
    const gateway = await import('./isolated-repository-gateway');

    expect(gateway.ISOLATED_REPOSITORY_MODEL).toBe(contract.model);
    expect(gateway.ISOLATED_REPOSITORY_INFERENCE_PREFIX).toBe(contract.prefix);
  });

  it('parses agent-normalized operations through the canonical contract', async () => {
    const gateway = await import('./isolated-repository-gateway');

    expect(gateway.isolatedRepositoryInferenceOperation('/api/v1/messages')).toBe('messages');
    expect(contract.operation).toHaveBeenCalledWith('/api/v9/contract-isolated/messages');
    expect(gateway.isolatedRepositoryInferenceOperation('/api/v1/isolated/messages')).toBeNull();
    expect(gateway.isolatedRepositoryInferenceOperation('/api/v1/messages/extra')).toBeNull();
  });

  it('builds gateway URLs from the canonical gateway prefix', async () => {
    const gateway = await import('./isolated-repository-gateway');

    expect(gateway.isolatedRepositoryGatewayUrl('development', 'ready')?.href).toBe(
      'https://example.test/api/v9/contract-isolated/ready'
    );
  });
});
