import { describe, expect, it } from 'vitest';

import {
  buildContainerUsageMetadata,
  containerCapacityFromSandboxCapacity,
  containerCapacityFromUsageMetadata,
  containerUsageMetadataSchema,
  containerUsageProviderIdentitySchema,
} from './sandbox-presentation';

describe('container usage metadata contract', () => {
  it('shares binary MiB and decimal MB capacity conversion', () => {
    const capacity = containerCapacityFromSandboxCapacity({
      vcpu: 4,
      memoryMiB: 12_288,
      diskMB: 20_000,
    });
    expect(capacity).toEqual({
      vcpu: 4,
      memoryBytes: 12_884_901_888,
      diskBytes: 20_000_000_000,
    });
    expect(
      containerCapacityFromUsageMetadata({ vcpu: '4', memory_mib: '12288', disk_mb: '20000' })
    ).toEqual(capacity);
  });

  it('rejects invalid recorded capacity values', () => {
    expect(
      containerCapacityFromUsageMetadata({ vcpu: '0', memory_mib: '12288', disk_mb: '20000' })
    ).toBeNull();
    expect(
      containerCapacityFromUsageMetadata({ vcpu: '4', memory_mib: '1.5', disk_mb: '20000' })
    ).toBeNull();
    expect(containerCapacityFromUsageMetadata({ vcpu: '4' })).toBeNull();
  });

  it('validates durable_object_id uniformly by trimming and bounding length', () => {
    expect(
      containerUsageMetadataSchema.parse({ durable_object_id: '  do-1  ' }).durable_object_id
    ).toBe('do-1');
    expect(containerUsageMetadataSchema.safeParse({ durable_object_id: '   ' }).success).toBe(
      false
    );
    expect(
      containerUsageMetadataSchema.safeParse({ durable_object_id: 'x'.repeat(257) }).success
    ).toBe(false);
    expect(containerUsageMetadataSchema.parse({ durable_object_id: 'x'.repeat(256) })).toEqual({
      durable_object_id: 'x'.repeat(256),
    });
  });

  it('accepts a valid provider identity alongside malformed unrelated metadata', () => {
    const result = containerUsageProviderIdentitySchema.safeParse({
      durable_object_id: ' do-1 ',
      unexpected: 123,
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.durable_object_id).toBe('do-1');
    }
  });

  it('builds metadata matching the parsed schema and omits empty optional fields', () => {
    const metadata = buildContainerUsageMetadata({
      containerClass: 'SandboxContainersStandard4',
      durableObjectId: 'do-1',
      capacity: { vcpu: 4, memoryMiB: 12_288, diskMB: 20_000 },
      origin: '',
    });
    expect(metadata).toEqual({
      container_class: 'SandboxContainersStandard4',
      durable_object_id: 'do-1',
      vcpu: '4',
      memory_mib: '12288',
      disk_mb: '20000',
    });
    expect(containerUsageMetadataSchema.parse(metadata)).toEqual(metadata);

    const withOptional = buildContainerUsageMetadata({
      containerClass: 'SandboxContainersStandard4',
      durableObjectId: 'do-1',
      capacity: { vcpu: 4, memoryMiB: 12_288, diskMB: 20_000 },
      origin: 'cloud-agent',
      billingUserId: 'oauth/member',
    });
    expect(withOptional).toMatchObject({
      origin: 'cloud-agent',
      billingUserId: 'oauth/member',
    });
  });
});
