import { describe, expect, it } from '@jest/globals';
import {
  getSandboxAllocationRequest,
  type SandboxDestination,
  type SandboxSelectionCapabilities,
} from '@kilocode/worker-utils/sandbox-allocation';
import { AWS_EC2_INSTANCE_CAPACITY, AWS_EC2_INSTANCE_TYPES } from '@kilocode/worker-utils/aws-ec2';
import {
  formatSandboxCapacity,
  formatSandboxInstance,
  getSandboxSelectionOptions,
} from './sandbox-selection';

const awsLarge = getSandboxAllocationRequest('aws-ec2-8g');
const capabilities: SandboxSelectionCapabilities = {
  enabled: true,
  options: [{ allocation: structuredClone(awsLarge) }],
};

describe('formatSandboxCapacity', () => {
  it.each([
    [getSandboxAllocationRequest('cloudflare-single'), '2 vCPU / 6 GiB'],
    [getSandboxAllocationRequest('cloudflare-shared'), '4 vCPU / 12 GiB'],
    [getSandboxAllocationRequest('cloudflare-containers-standard-3'), '2 vCPU / 8 GiB'],
    [getSandboxAllocationRequest('cloudflare-containers-standard-4'), '4 vCPU / 12 GiB'],
    [getSandboxAllocationRequest('isolated-standard'), '4 vCPU / 12 GiB'],
    [getSandboxAllocationRequest('aws-ec2-4g'), '2 vCPU · 4 GiB'],
    [getSandboxAllocationRequest('aws-ec2-8g'), '2 vCPU · 8 GiB'],
    [getSandboxAllocationRequest('aws-ec2-8g-4vcpu'), '4 vCPU · 8 GiB'],
    [getSandboxAllocationRequest('aws-ec2-16g'), '4 vCPU · 16 GiB'],
    // A stored retired Vercel destination still displays.
    [getSandboxAllocationRequest('vercel-small'), 'Small'],
    [{ provider: { id: 'vercel', account: 'byoc' }, instanceType: 'default' }, 'Provider default'],
  ] satisfies Array<[SandboxDestination, string]>)(
    'reports the vCPU and memory a destination runs with: %j',
    (destination, label) => {
      expect(formatSandboxCapacity(destination)).toBe(label);
    }
  );

  it.each(AWS_EC2_INSTANCE_TYPES)(
    'derives the AWS instance capacity from the shared table: %s',
    instanceType => {
      const { vcpus, memoryGib } = AWS_EC2_INSTANCE_CAPACITY[instanceType];
      expect(
        formatSandboxCapacity({
          provider: { id: 'aws-ec2', account: 'byoc' },
          instanceType,
        })
      ).toBe(`${vcpus} vCPU · ${memoryGib} GiB`);
    }
  );
});

describe('formatSandboxInstance', () => {
  it.each([
    [getSandboxAllocationRequest('cloudflare-single'), '2 vCPU / 6 GiB · Small'],
    [getSandboxAllocationRequest('cloudflare-shared'), '4 vCPU / 12 GiB · Large · Shared'],
    [getSandboxAllocationRequest('cloudflare-containers-standard-3'), '2 vCPU / 8 GiB · Medium'],
    [getSandboxAllocationRequest('cloudflare-containers-standard-4'), '4 vCPU / 12 GiB · Large'],
    [getSandboxAllocationRequest('vercel-small'), 'Small'],
    [{ provider: { id: 'vercel', account: 'byoc' }, instanceType: 'default' }, 'Provider default'],
  ] satisfies Array<[SandboxDestination, string]>)(
    'formats an instance without repeating its account/provider heading: %j',
    (destination, label) => {
      expect(formatSandboxInstance(destination)).toBe(label);
    }
  );

  it('adds the tenancy tier that capacity alone cannot separate', () => {
    const shared = getSandboxAllocationRequest('cloudflare-shared');
    const dedicated = getSandboxAllocationRequest('isolated-standard');
    expect(formatSandboxCapacity(shared)).toBe(formatSandboxCapacity(dedicated));
    expect(formatSandboxInstance(shared)).not.toBe(formatSandboxInstance(dedicated));
  });
});

describe('getSandboxSelectionOptions', () => {
  it('places BYOC before Kilo and gathers each provider without reordering instances', () => {
    const options: SandboxSelectionCapabilities['options'] = [
      { allocation: getSandboxAllocationRequest('cloudflare-containers-standard-3') },
      { allocation: awsLarge },
      { allocation: getSandboxAllocationRequest('aws-ec2-4g') },
      { allocation: getSandboxAllocationRequest('cloudflare-containers-standard-4') },
      { allocation: getSandboxAllocationRequest('aws-ec2-16g') },
    ];
    const originalOrder = [...options];
    expect(getSandboxSelectionOptions({ enabled: true, options })).toEqual([
      options[1],
      options[2],
      options[4],
      options[0],
      options[3],
    ]);
    expect(options).toEqual(originalOrder);
  });

  it('uses only the options offered by the Worker', () => {
    expect(getSandboxSelectionOptions(capabilities)).toEqual(capabilities.options);
    expect(getSandboxSelectionOptions(undefined)).toEqual([]);
    expect(getSandboxSelectionOptions({ enabled: false, options: [] })).toEqual([]);
  });

  it('orders destination-shaped unresolved allocations without losing the provider order', () => {
    const options = [
      { allocation: getSandboxAllocationRequest('cloudflare-containers-standard-3') },
      { allocation: { provider: { id: 'mystery', account: 'kilo' }, instanceType: 'custom' } },
      { allocation: awsLarge },
      { allocation: null },
    ];
    expect(getSandboxSelectionOptions({ enabled: true, options })).toEqual([
      options[2],
      options[0],
      options[1],
      options[3],
    ]);
  });
});

describe('inherited object keys', () => {
  it('does not resolve inherited object properties as instance labels', () => {
    const destination = {
      provider: { id: 'aws-ec2', account: 'byoc' },
      instanceType: 'toString',
    };
    expect(formatSandboxCapacity(destination)).toBe('toString');
    expect(formatSandboxInstance(destination)).toBe('toString');
    expect(
      formatSandboxCapacity({
        provider: { id: 'vercel', account: 'byoc' },
        instanceType: 'constructor',
      })
    ).toBe('constructor');
  });
});
