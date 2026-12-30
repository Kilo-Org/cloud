import { describe, expect, it } from 'vitest';

import {
  describeDefaultSandbox,
  formatSandboxCapacity,
  formatSandboxDestination,
  formatSandboxDestinationForAllocation,
  formatSandboxInstance,
  formatSandboxProvider,
  formatSandboxProviderName,
  getEligibleAllocationChoices,
  getSandboxAllocation,
  getSandboxAllocationRequest,
  getSandboxSelectionOptions,
  groupChoicesByProvider,
  isSandboxAllocationAvailable,
  isSelectableSandboxAllocation,
  sandboxAllocationBlocksSubmit,
  type SandboxAllocationChoice,
  type SandboxAllocationGroup,
  type SandboxAllocationState,
  SELECTABLE_SANDBOX_ALLOCATIONS,
  shouldShowSandboxField,
  showUnavailableSandbox,
  type TriggerSandboxDestination,
  type TriggerSandboxSelection,
} from './trigger-sandbox';

const destination = (
  id: 'aws-ec2' | 'cloudflare-containers' | 'cloudflare' | 'vercel',
  account: 'byoc' | 'kilo',
  instanceType: string
) =>
  ({
    provider: { id, account },
    instanceType,
  }) as unknown as TriggerSandboxSelection['options'][number]['allocation'];

function selection(
  options: TriggerSandboxSelection['options'] = [
    { allocation: destination('cloudflare-containers', 'kilo', 'standard-3') },
    { allocation: destination('aws-ec2', 'byoc', 'm7i.large') },
    { allocation: destination('cloudflare-containers', 'kilo', 'standard-4') },
  ]
): TriggerSandboxSelection {
  return {
    enabled: true,
    defaultDestination: destination('cloudflare-containers', 'kilo', 'standard-3'),
    effectiveDestination: destination('cloudflare-containers', 'kilo', 'standard-4'),
    options,
  };
}

function state(overrides: Partial<SandboxAllocationState> = {}): SandboxAllocationState {
  return {
    mode: 'create',
    sandboxAllocation: null,
    initialSandboxAllocation: null,
    canSetSandboxAllocation: true,
    sandboxSelection: selection(),
    isLoadingCapabilities: false,
    hasCapabilitiesError: false,
    ...overrides,
  };
}

describe('sandbox destination formatting', () => {
  it('reads an allocation key back from a destination request', () => {
    expect(getSandboxAllocation(destination('aws-ec2', 'byoc', 'm7i.large'))).toBe('aws-ec2-8g');
    expect(getSandboxAllocation('cloudflare-containers-standard-3')).toBe(
      'cloudflare-containers-standard-3'
    );
    expect(getSandboxAllocationRequest('aws-ec2-8g')).toEqual(
      destination('aws-ec2', 'byoc', 'm7i.large')
    );
    expect(SELECTABLE_SANDBOX_ALLOCATIONS).toContain('aws-ec2-8g');
    expect(isSelectableSandboxAllocation('aws-ec2-8g')).toBe(true);
    expect(isSelectableSandboxAllocation('isolated-standard')).toBe(false);
  });

  it('formats provider, capacity and instance alongside the full destination', () => {
    const destinationValue: TriggerSandboxDestination = destination(
      'cloudflare-containers',
      'kilo',
      'standard-4'
    );
    expect(formatSandboxProviderName(destinationValue.provider)).toBe('Cloudflare Containers');
    expect(formatSandboxProvider(destinationValue.provider)).toBe('Kilo · Cloudflare Containers');
    expect(formatSandboxCapacity(destinationValue)).toBe('4 vCPU / 12 GiB');
    expect(formatSandboxInstance(destinationValue)).toBe('4 vCPU / 12 GiB · Large');
    expect(formatSandboxDestination(destinationValue)).toBe(
      'Kilo · Cloudflare Containers · 4 vCPU / 12 GiB · Large'
    );
  });

  it('formats provider, capacity and legacy destinations like the web picker', () => {
    expect(formatSandboxDestinationForAllocation('aws-ec2-8g')).toBe(
      'BYOC · AWS EC2 · 2 vCPU · 8 GiB'
    );
    expect(formatSandboxDestinationForAllocation('cloudflare-containers-standard-3')).toBe(
      'Kilo · Cloudflare Containers · 2 vCPU / 8 GiB · Medium'
    );
    expect(formatSandboxDestinationForAllocation('isolated-standard')).toBe(
      'Kilo · Cloudflare · 4 vCPU / 12 GiB · Large'
    );
  });

  it('names the default sandbox from the effective destination first', () => {
    expect(describeDefaultSandbox(selection().effectiveDestination)).toEqual({
      summary: 'Cloudflare Containers · 4 vCPU / 12 GiB',
      full: 'Cloudflare Containers · 4 vCPU / 12 GiB · Large',
    });
    expect(describeDefaultSandbox(undefined)).toBeUndefined();
  });
});

describe('sandbox choices', () => {
  it('offers eligible allocations BYOC first, then provider id, grouped by provider', () => {
    const choices = getEligibleAllocationChoices(
      selection([
        { allocation: destination('cloudflare-containers', 'kilo', 'standard-3') },
        { allocation: destination('aws-ec2', 'byoc', 'm7i.large') },
        {
          allocation: destination('cloudflare-containers', 'kilo', 'standard-4'),
          unavailableReason: 'down',
        },
        {
          allocation: destination('aws-ec2', 'byoc', 'c7i.large'),
          repositoryUnavailableReason: 'no',
        },
      ])
    );
    const groups: SandboxAllocationGroup[] = groupChoicesByProvider(choices);
    const firstChoice: SandboxAllocationChoice | undefined = choices[0];
    expect(firstChoice?.allocation).toBe('aws-ec2-8g');
    expect(choices.map(choice => choice.allocation)).toEqual([
      'aws-ec2-8g',
      'cloudflare-containers-standard-3',
    ]);
    expect(groups.map(group => group.provider)).toEqual(['AWS EC2', 'Cloudflare Containers']);
    expect(
      getSandboxSelectionOptions(
        selection([{ allocation: destination('aws-ec2', 'byoc', 'm7i.large') }])
      )
    ).toHaveLength(1);
  });

  it('offers nothing while selection is disabled or capabilities are missing', () => {
    expect(getEligibleAllocationChoices(undefined)).toEqual([]);
    expect(getEligibleAllocationChoices({ enabled: false, options: [] })).toEqual([]);
  });
});

describe('sandbox form state', () => {
  it('shows the field only when selectable, saved/pending, or capabilities failed', () => {
    expect(shouldShowSandboxField(state({ canSetSandboxAllocation: true }))).toBe(true);
    expect(shouldShowSandboxField(state({ canSetSandboxAllocation: false }))).toBe(false);
    expect(
      shouldShowSandboxField(
        state({ canSetSandboxAllocation: false, initialSandboxAllocation: 'aws-ec2-8g' })
      )
    ).toBe(true);
    expect(
      shouldShowSandboxField(
        state({ canSetSandboxAllocation: false, sandboxAllocation: 'aws-ec2-8g' })
      )
    ).toBe(true);
    expect(
      shouldShowSandboxField(state({ canSetSandboxAllocation: false, hasCapabilitiesError: true }))
    ).toBe(true);
  });

  it('blocks a pending selection when ineligible, loading, failed or not offered', () => {
    const pending = 'cloudflare-containers-standard-4' as const;
    expect(sandboxAllocationBlocksSubmit(state({ sandboxAllocation: pending }))).toBe(false);
    expect(
      sandboxAllocationBlocksSubmit(
        state({ sandboxAllocation: pending, canSetSandboxAllocation: false })
      )
    ).toBe(true);
    expect(
      sandboxAllocationBlocksSubmit(
        state({ sandboxAllocation: pending, isLoadingCapabilities: true })
      )
    ).toBe(true);
    expect(
      sandboxAllocationBlocksSubmit(
        state({ sandboxAllocation: pending, hasCapabilitiesError: true })
      )
    ).toBe(true);
    expect(
      sandboxAllocationBlocksSubmit(
        state({
          sandboxAllocation: pending,
          sandboxSelection: selection([
            { allocation: destination('aws-ec2', 'byoc', 'm7i.large') },
          ]),
        })
      )
    ).toBe(true);
  });

  it('never blocks an unchanged saved allocation or clearing to Automatic', () => {
    const saved = state({
      mode: 'edit',
      sandboxAllocation: 'isolated-standard',
      initialSandboxAllocation: 'isolated-standard',
      canSetSandboxAllocation: false,
      hasCapabilitiesError: true,
    });
    expect(sandboxAllocationBlocksSubmit(saved)).toBe(false);
    expect(sandboxAllocationBlocksSubmit({ ...saved, sandboxAllocation: null })).toBe(false);
  });

  it('only marks unavailable once capabilities are loaded and current', () => {
    const saved = state({
      mode: 'edit',
      sandboxAllocation: 'isolated-standard',
      initialSandboxAllocation: 'isolated-standard',
      sandboxSelection: selection(),
    });
    expect(showUnavailableSandbox(saved)).toBe(true);
    expect(showUnavailableSandbox({ ...saved, sandboxSelection: undefined })).toBe(false);
    expect(showUnavailableSandbox({ ...saved, isLoadingCapabilities: true })).toBe(false);
    expect(showUnavailableSandbox({ ...saved, hasCapabilitiesError: true })).toBe(false);
    expect(isSandboxAllocationAvailable(saved.sandboxSelection, 'aws-ec2-8g')).toBe(true);
    expect(isSandboxAllocationAvailable(saved.sandboxSelection, 'isolated-standard')).toBe(false);
  });
});
