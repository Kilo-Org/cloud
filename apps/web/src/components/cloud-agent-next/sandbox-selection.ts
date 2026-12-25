import {
  type SandboxDestination,
  type SandboxSelectionCapabilities,
} from '@kilocode/worker-utils/sandbox-allocation';
import {
  CLOUD_AGENT_SANDBOX_DIND_SERVICE,
  CLOUD_AGENT_SANDBOX_SERVICE,
  CLOUD_AGENT_SANDBOX_SMALL_SERVICE,
  usageServiceForSandboxClass,
} from '@kilocode/worker-utils/cloud-agent-compute';
import { AWS_EC2_INSTANCE_CAPACITY } from '@kilocode/worker-utils/aws-ec2';
import {
  containerCapacityForService,
  formatContainerCapacity,
} from '@/lib/cloudflare/container-capacity';

const providerLabels: Record<SandboxDestination['provider']['id'], string> = {
  cloudflare: 'Cloudflare',
  'cloudflare-containers': 'Cloudflare Containers',
  vercel: 'Vercel',
  'aws-ec2': 'AWS EC2',
};

const cloudflareServices: Partial<Record<SandboxDestination['instanceType'], string>> = {
  single: CLOUD_AGENT_SANDBOX_SMALL_SERVICE,
  shared: CLOUD_AGENT_SANDBOX_SERVICE,
  'isolated-standard': CLOUD_AGENT_SANDBOX_SERVICE,
  devcontainer: CLOUD_AGENT_SANDBOX_DIND_SERVICE,
  'standard-3': usageServiceForSandboxClass('SandboxContainersStandard3'),
  'standard-4': usageServiceForSandboxClass('SandboxContainersStandard4'),
};

type InstanceType = SandboxDestination['instanceType'];
type AwsInstanceType = keyof typeof AWS_EC2_INSTANCE_CAPACITY;

const instanceLabels: Record<Exclude<InstanceType, AwsInstanceType>, string> = {
  single: 'Small',
  shared: 'Large · Shared',
  'isolated-standard': 'Large',
  'standard-3': 'Medium',
  'standard-4': 'Large',
  devcontainer: 'Retired devcontainer',
  small: 'Small',
  large: 'Medium',
  default: 'Provider default',
};

export function formatSandboxProvider(provider: SandboxDestination['provider']): string {
  const account = provider.account === 'byoc' ? 'BYOC' : 'Kilo';
  return `${account} · ${formatSandboxProviderName(provider)}`;
}

export function formatSandboxProviderName(provider: SandboxDestination['provider']): string {
  return providerLabels[provider.id];
}

/**
 * Splits an instance into the capacity every provider can be compared by and the
 * tenancy tier only the provider names on top of it.
 */
function getSandboxInstanceLabels(destination: SandboxDestination): {
  capacity: string;
  tier?: string;
} {
  const awsCapacity = AWS_EC2_INSTANCE_CAPACITY[destination.instanceType as AwsInstanceType];
  const name = awsCapacity
    ? `${awsCapacity.vcpus} vCPU · ${awsCapacity.memoryGib} GiB`
    : instanceLabels[destination.instanceType as Exclude<InstanceType, AwsInstanceType>];
  const service = cloudflareServices[destination.instanceType];
  const containerCapacity = service ? containerCapacityForService(service) : null;
  const capacity = containerCapacity ? formatContainerCapacity(containerCapacity) : null;
  return capacity ? { capacity, tier: name } : { capacity: name };
}

export function formatSandboxCapacity(destination: SandboxDestination): string {
  return getSandboxInstanceLabels(destination).capacity;
}

export function formatSandboxInstance(destination: SandboxDestination): string {
  const { capacity, tier } = getSandboxInstanceLabels(destination);
  return tier ? `${capacity} · ${tier}` : capacity;
}

export function formatSandboxDestination(destination: SandboxDestination | undefined): string {
  if (!destination) return 'Default';
  return `${formatSandboxProvider(destination.provider)} · ${formatSandboxInstance(destination)}`;
}

export function getSandboxSelectionOptions(
  capabilities: SandboxSelectionCapabilities | undefined
): SandboxSelectionCapabilities['options'] {
  const options = capabilities?.enabled
    ? capabilities.options.filter(
        option =>
          option.unavailableReason === undefined && option.repositoryUnavailableReason === undefined
      )
    : [];

  // Display order for the picker: BYOC accounts first, then one block per
  // provider, keeping each provider's instances in the order the Worker offers.
  return options.sort(
    (a, b) =>
      Number(a.allocation.provider.account !== 'byoc') -
        Number(b.allocation.provider.account !== 'byoc') ||
      a.allocation.provider.id.localeCompare(b.allocation.provider.id)
  );
}
