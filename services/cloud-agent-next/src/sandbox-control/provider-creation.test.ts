import { supervisorStartup } from '../../test/fixtures/supervisor-startup.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ContainerCapacityUnavailableError,
  getContainerCapacityFailureReason,
} from '../container-concurrency.js';
import { containerLimitError } from '../container-limit-test-helpers.js';
import { messageFailureText } from '../control-plane/session/failure-messages.js';
import { logger } from '../logger.js';
import {
  parseSandboxBillingInput,
  type SandboxBillingAdmissionResult,
} from '../container-usage-context.js';
import type { SandboxContainers } from '../sandbox-containers/SandboxContainers.js';
import { createCloudflareContainersProviderAdapter } from './cloudflare-containers-provider.js';
import {
  ProviderCreationError,
  type ProviderAdapter,
  type ProviderCreateIntent,
} from './provider.js';

const SANDBOX_ID = 'ses-abcdef';
const billing = parseSandboxBillingInput({
  sandboxId: SANDBOX_ID,
  subject: { type: 'user', id: 'user-1' },
  actor: { type: 'user', id: 'user-1' },
  sessionId: 'workspace_test',
  metadata: { origin: 'cloud-agent' },
});
const intent: ProviderCreateIntent = { intentId: 'attempt', createdAt: 0, billing };
function cloudflareProvider(admit: () => Promise<SandboxBillingAdmissionResult>): ProviderAdapter {
  const container: object = {
    isBillingBlocked: async () => false,
    ensureBillingAdmission: admit,
  } satisfies Pick<SandboxContainers, 'isBillingBlocked' | 'ensureBillingAdmission'>;
  return createCloudflareContainersProviderAdapter({
    logicalSandboxId: SANDBOX_ID,
    allocationName: SANDBOX_ID,
    getContainer: () => container as DurableObjectStub<SandboxContainers>,
  });
}

afterEach(() => vi.unstubAllGlobals());

describe('native egress policy forwarding', () => {
  it('preserves the payer and exact balance details from a native admission denial', async () => {
    const provider = cloudflareProvider(async () => ({
      success: false,
      code: 'insufficient_credits',
      message: 'raw-private-detail',
      remainingMicrodollars: 4_000_000,
      minimumRequiredMicrodollars: 5_000_000,
    }));
    await expect(provider.create(intent)).rejects.toMatchObject({
      permanentReason: 'billing_blocked',
      billingFailure: {
        code: 'INSUFFICIENT_CREDITS',
        payer: billing.subject,
        retryable: true,
        remainingMicrodollars: 4_000_000,
        minimumRequiredMicrodollars: 5_000_000,
      },
    });
  });

  it.each([
    { egressAllowlist: undefined },
    { egressAllowlist: undefined, egressAudit: true },
    { egressAllowlist: [] },
    { egressAllowlist: ['agent.example.com', 'github.com'] },
    { egressAllowlist: ['agent.example.com'], egressAudit: true },
  ])(
    'preserves policy across initial and fallback launch: $egressAllowlist',
    async ({ egressAllowlist, egressAudit }) => {
      const launchWrapper = vi.fn().mockResolvedValue({ started: true, startSource: 'image' });
      const container = {
        ensureBillingAdmission: vi.fn().mockResolvedValue({ success: true }),
        launchWrapper,
        ensureLeaseAtLeast: vi.fn().mockResolvedValue(undefined),
      };
      const provider = createCloudflareContainersProviderAdapter({
        logicalSandboxId: SANDBOX_ID,
        allocationName: SANDBOX_ID,
        egressAllowlist,
        egressAudit,
        getContainer: () => container as unknown as DurableObjectStub<SandboxContainers>,
      });
      const created = await provider.create({ ...intent, intentId: 'egress-attempt' });
      if ('unresolved' in created) throw new Error('Expected provider reference');
      await provider.launch(created.providerRef, {
        command: supervisorStartup(),
        env: {
          SANDBOX_CONTROL_URL: 'wss://agent.example.com',
        },
      });
      await provider.launch(created.providerRef, { command: supervisorStartup(), env: {} });
      for (const [input] of launchWrapper.mock.calls) {
        if (egressAllowlist === undefined) expect(input).not.toHaveProperty('egressAllowlist');
        else expect(input.egressAllowlist).toEqual(egressAllowlist);
        expect(input.egressAudit).toBe(egressAudit);
      }
    }
  );
});

describe('native image forwarding', () => {
  it.each(['all-in-one', 'runtime-free'] as const)(
    'forwards the %s image selection to the container start',
    async nativeImage => {
      const launchWrapper = vi.fn().mockResolvedValue({ started: true, startSource: 'image' });
      const container = {
        ensureBillingAdmission: vi.fn().mockResolvedValue({ success: true }),
        launchWrapper,
        ensureLeaseAtLeast: vi.fn().mockResolvedValue(undefined),
      };
      const provider = createCloudflareContainersProviderAdapter({
        logicalSandboxId: SANDBOX_ID,
        allocationName: SANDBOX_ID,
        getContainer: () => container as unknown as DurableObjectStub<SandboxContainers>,
      });
      const created = await provider.create({ ...intent, intentId: 'image-attempt' });
      if ('unresolved' in created) throw new Error('Expected provider reference');

      await provider.launch(
        created.providerRef,
        { command: supervisorStartup(), env: {} },
        { nativeImage }
      );

      expect(launchWrapper).toHaveBeenCalledWith(expect.objectContaining({ nativeImage }));
    }
  );

  it('omits the image selection when none is supplied', async () => {
    const launchWrapper = vi.fn().mockResolvedValue({ started: true, startSource: 'image' });
    const container = {
      ensureBillingAdmission: vi.fn().mockResolvedValue({ success: true }),
      launchWrapper,
      ensureLeaseAtLeast: vi.fn().mockResolvedValue(undefined),
    };
    const provider = createCloudflareContainersProviderAdapter({
      logicalSandboxId: SANDBOX_ID,
      allocationName: SANDBOX_ID,
      getContainer: () => container as unknown as DurableObjectStub<SandboxContainers>,
    });
    const created = await provider.create({ ...intent, intentId: 'image-attempt' });
    if ('unresolved' in created) throw new Error('Expected provider reference');

    await provider.launch(created.providerRef, { command: supervisorStartup(), env: {} });

    expect(launchWrapper.mock.calls[0]?.[0]).not.toHaveProperty('nativeImage');
  });
});

describe('cloudflare-containers creation causes', () => {
  const providerWith = (resolveHandle: () => unknown): ProviderAdapter =>
    createCloudflareContainersProviderAdapter({
      logicalSandboxId: SANDBOX_ID,
      allocationName: SANDBOX_ID,
      getContainer: () => resolveHandle() as DurableObjectStub<SandboxContainers>,
    });

  it('fails a create without a billing identity before it reaches the container', async () => {
    const resolveHandle = vi.fn();

    await expect(
      providerWith(resolveHandle).create({ intentId: 'attempt', createdAt: 0 })
    ).rejects.toMatchObject({
      code: 'invalid_configuration',
      permanentReason: 'invalid_configuration',
    });

    expect(resolveHandle).not.toHaveBeenCalled();
  });

  it('fails closed after one retryable billing admission error', async () => {
    const error = Object.assign(new Error('Durable Object reset'), { retryable: true });
    const handle = { ensureBillingAdmission: vi.fn().mockRejectedValue(error) };
    const resolveHandle = vi.fn().mockReturnValue(handle);

    await expect(providerWith(resolveHandle).create(intent)).rejects.toMatchObject({
      code: 'meter_unavailable',
    });

    expect(resolveHandle).toHaveBeenCalledOnce();
    expect(handle.ensureBillingAdmission).toHaveBeenCalledOnce();
  });

  it.each([{ retryable: true }, { retryable: false }, { overloaded: true }])(
    'fails closed when billing admission fails: %j',
    async flags => {
      const error = Object.assign(new Error('Billing admission failed'), flags);
      const ensureBillingAdmission = vi.fn().mockRejectedValue(error);
      const resolveHandle = vi.fn(() => ({ ensureBillingAdmission }));

      await expect(providerWith(resolveHandle).create(intent)).rejects.toMatchObject({
        code: 'meter_unavailable',
      });

      expect(ensureBillingAdmission).toHaveBeenCalledOnce();
      expect(resolveHandle).toHaveBeenCalledOnce();
    }
  );

  it.each([containerLimitError(), new ContainerCapacityUnavailableError()])(
    'preserves RPC-wrapped capacity failure: %s',
    async failure => {
      const denial = new Error(`remote RPC: ${failure.message}`);
      const provider = cloudflareProvider(async () => {
        throw denial;
      });
      await expect(provider.create(intent)).rejects.toBe(denial);
    }
  );

  it('preserves the user-facing limit reason without an RPC failure or retry', async () => {
    const admit = vi.fn<() => Promise<SandboxBillingAdmissionResult>>().mockResolvedValue({
      success: false,
      code: 'container_limit_reached',
      message: 'Meter capacity rejection',
    });
    const withFields = vi.spyOn(logger, 'withFields');
    try {
      const error = await cloudflareProvider(admit)
        .create(intent)
        .catch((error: unknown) => error);
      expect(error).toMatchObject({
        name: 'ContainerUsageAdmissionError',
        code: 'container_limit_reached',
        message: 'Meter capacity rejection',
      });
      const reason = getContainerCapacityFailureReason(error);
      expect(reason).toBe('container_limit_reached');
      expect(messageFailureText(reason ?? '')).toBe(
        'Container limit reached. Stop an existing container before starting another.'
      );
      expect(admit).toHaveBeenCalledOnce();
      expect(withFields).not.toHaveBeenCalled();
    } finally {
      withFields.mockRestore();
    }
  });

  it.each([
    'insufficient_credits',
    'stopping',
    'meter_unavailable',
    'invalid_configuration',
  ] as const)('preserves %s independently of unsafe provider text', async code => {
    const provider = cloudflareProvider(async () => ({
      success: false,
      code,
      message: 'raw-sensitive-provider-detail',
    }));
    const error = await provider.create(intent).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(ProviderCreationError);
    expect(error).toMatchObject({
      code,
      permanentReason:
        code === 'insufficient_credits'
          ? 'billing_blocked'
          : code === 'invalid_configuration'
            ? 'invalid_configuration'
            : null,
    });
    expect(error).not.toMatchObject({ message: 'raw-sensitive-provider-detail' });
  });

  it('does not promote a transport exception containing billing text to insufficient credits', async () => {
    const provider = cloudflareProvider(async () => {
      throw new Error('insufficient credits 402');
    });
    await expect(provider.create(intent)).rejects.toMatchObject({
      code: 'meter_unavailable',
      permanentReason: null,
    });
  });

  it('permits a later create after stopping or the meter outage clears', async () => {
    let result: SandboxBillingAdmissionResult = {
      success: false,
      code: 'stopping',
      message: 'stopping',
    };
    const provider = cloudflareProvider(async () => result);
    await expect(provider.create(intent)).rejects.toMatchObject({ code: 'stopping' });
    result = { success: true };
    await expect(provider.create(intent)).resolves.toMatchObject({
      providerRef: expect.any(String),
    });
  });

  it('classifies a locally invalid billing configuration without admitting work', async () => {
    const admit = vi.fn<() => Promise<SandboxBillingAdmissionResult>>();
    const provider = cloudflareProvider(admit);
    await expect(
      provider.create({ ...intent, billing: { ...billing, subject: { type: 'user', id: '' } } })
    ).rejects.toMatchObject({
      code: 'invalid_configuration',
      permanentReason: 'invalid_configuration',
    });
    expect(admit).not.toHaveBeenCalled();
  });
});
