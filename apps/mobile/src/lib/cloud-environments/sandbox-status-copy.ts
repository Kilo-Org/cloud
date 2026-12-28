// The sandbox's lifecycle in the app's language. The worker's snapshot carries
// a closed status and detail code; every one of them resolves through the
// catalog, so the session sheet never prints a worker sentence or a raw code.
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';
import { type TFunction } from 'i18next';

export type SandboxStatusRow =
  inferRouterOutputs<MobileRouter>['cloudAgentNext']['getSandboxStatus'];

type SandboxRuntimeRow = NonNullable<SandboxStatusRow['runtime']>;
type ObservedSandboxType = NonNullable<SandboxRuntimeRow['sandboxType']>;
type SandboxAwsInstanceType = NonNullable<SandboxRuntimeRow['instanceType']>;
type SandboxDisplayStatus = SandboxStatusRow['status'] | 'sleeping-soon';

export const SANDBOX_SLEEP_ESTIMATE_DELAY_MS = 120_000;
export const SANDBOX_SLEEP_SOON_MS = 60_000;

const CLOUD_AGENT_SANDBOX_SERVICE = 'cloud-agent-next-sandbox';
const CLOUD_AGENT_SANDBOX_SMALL_SERVICE = 'cloud-agent-next-sandbox-small';
const CLOUD_AGENT_SANDBOX_DIND_SERVICE = 'cloud-agent-next-sandbox-dind';
const CLOUD_AGENT_SANDBOX_CODE_REVIEW_SERVICE = 'cloud-agent-next-sandbox-code-review';
const CLOUD_AGENT_CONTAINERS_STANDARD_3_SERVICE = 'cloud-agent-next-sandbox-containers-standard3';
const CLOUD_AGENT_CONTAINERS_STANDARD_4_SERVICE = 'cloud-agent-next-sandbox-containers-standard4';

type SandboxDescriptor = Readonly<{
  label: string;
  service: string | null;
  computeInstance: 'standard-3' | 'standard-4' | null;
}>;

/**
 * Mirrors apps/web/src/components/cloud-agent-next/sandbox-descriptor.ts so the
 * mobile sheet names every observed sandbox class exactly as the web panel
 * does, and a new class cannot arrive without this table declaring it.
 */
const SANDBOX_DESCRIPTORS = {
  shared: {
    label: 'Large · Shared',
    service: CLOUD_AGENT_SANDBOX_SERVICE,
    computeInstance: null,
  },
  'isolated-small': {
    label: 'Small',
    service: CLOUD_AGENT_SANDBOX_SMALL_SERVICE,
    computeInstance: null,
  },
  'isolated-standard': {
    label: 'Large',
    service: CLOUD_AGENT_SANDBOX_SERVICE,
    computeInstance: null,
  },
  'code-review': {
    label: 'Code review',
    service: CLOUD_AGENT_SANDBOX_CODE_REVIEW_SERVICE,
    computeInstance: null,
  },
  devcontainer: {
    label: 'Retired devcontainer',
    service: CLOUD_AGENT_SANDBOX_DIND_SERVICE,
    computeInstance: null,
  },
  'containers-standard-3': {
    label: 'Medium',
    service: CLOUD_AGENT_CONTAINERS_STANDARD_3_SERVICE,
    computeInstance: 'standard-3',
  },
  'containers-standard-4': {
    label: 'Large',
    service: CLOUD_AGENT_CONTAINERS_STANDARD_4_SERVICE,
    computeInstance: 'standard-4',
  },
  unknown: {
    label: 'Unknown',
    service: null,
    computeInstance: null,
  },
} as const satisfies Record<ObservedSandboxType, SandboxDescriptor>;

type SandboxCapacity = Readonly<{ vcpu: number; memoryMiB: number }>;

const CONTAINER_CAPACITIES = {
  containment: { vcpu: 4, memoryMiB: 12_288 },
  smallContainment: { vcpu: 2, memoryMiB: 6_144 },
  containersStandard3: { vcpu: 2, memoryMiB: 8_192 },
  containersStandard4: { vcpu: 4, memoryMiB: 12_288 },
  containersCodeReview: { vcpu: 1, memoryMiB: 4_096 },
} as const satisfies Record<string, SandboxCapacity>;

/**
 * The metering capacities from packages/worker-utils/src/cloud-agent-compute.ts,
 * resolved for each observed sandbox class the way the web capacity helper does.
 */
const SANDBOX_TYPE_CAPACITIES = {
  shared: CONTAINER_CAPACITIES.containment,
  'isolated-small': CONTAINER_CAPACITIES.smallContainment,
  'isolated-standard': CONTAINER_CAPACITIES.containment,
  'code-review': CONTAINER_CAPACITIES.containersCodeReview,
  devcontainer: CONTAINER_CAPACITIES.smallContainment,
  'containers-standard-3': CONTAINER_CAPACITIES.containersStandard3,
  'containers-standard-4': CONTAINER_CAPACITIES.containersStandard4,
  unknown: null,
} as const satisfies Record<ObservedSandboxType, SandboxCapacity | null>;

/** AWS EC2 capacities from packages/worker-utils/src/aws-ec2.ts. */
const AWS_EC2_INSTANCE_CAPACITY = {
  'm7i.large': { vcpus: 2, memoryGib: 8 },
  'c7i.large': { vcpus: 2, memoryGib: 4 },
  'c7i.xlarge': { vcpus: 4, memoryGib: 8 },
  'm7i.xlarge': { vcpus: 4, memoryGib: 16 },
} as const satisfies Record<SandboxAwsInstanceType, Readonly<{ vcpus: number; memoryGib: number }>>;

function formatSandboxCapacity(vcpu: number, memoryGiB: number): string {
  return `${vcpu} vCPU / ${memoryGiB} GiB`;
}

function sandboxTypeCapacity(sandboxType: ObservedSandboxType | null): string | null {
  if (sandboxType === null) {
    return null;
  }
  const capacity = SANDBOX_TYPE_CAPACITIES[sandboxType];
  return capacity === null ? null : formatSandboxCapacity(capacity.vcpu, capacity.memoryMiB / 1024);
}

const STATUS_LABEL_KEYS = {
  active: 'agentChat.environment.sandboxActive',
  sleeping: 'agentChat.environment.sandboxSleeping',
  'sleeping-soon': 'agentChat.environment.sandboxSleepingSoon',
  starting: 'agentChat.environment.sandboxStarting',
  stopping: 'agentChat.environment.sandboxStopping',
  error: 'agentChat.environment.sandboxError',
  unreachable: 'agentChat.environment.sandboxUnreachable',
  unknown: 'agentChat.environment.sandboxStatusUnknown',
} satisfies Record<SandboxDisplayStatus, string>;

/**
 * The states a sandbox leaves only when a person acts: a sleeping sandbox wakes
 * on the next message, and a failed one retries on it. Everything else moves on
 * its own — a running sandbox falls asleep after its idle timeout, a transition
 * resolves, and an unresolved read is being checked — so only those are worth
 * polling for.
 */
const SETTLED_STATUSES = {
  sleeping: true,
  error: true,
} satisfies Partial<Record<SandboxStatusRow['status'], true>>;

export function sandboxStatusSettled(status: SandboxStatusRow['status'] | undefined): boolean {
  return status !== undefined && Object.hasOwn(SETTLED_STATUSES, status);
}

/** The one line naming the sandbox's state. */
function sandboxStatusLabel(status: SandboxDisplayStatus, t: TFunction): string {
  return t(STATUS_LABEL_KEYS[status]);
}

/**
 * What the state means for the person and what they can do about it. A state
 * whose label already says everything carries no detail line.
 */
const DETAIL_KEYS = {
  sandbox_ready: null,
  sandbox_stopped: 'agentChat.environment.sandboxDetailStopped',
  sandbox_starting: null,
  sandbox_stopping: null,
  sandbox_failed: 'agentChat.environment.sandboxDetailFailed',
  connection_unavailable: 'agentChat.environment.sandboxDetailConnection',
  status_unavailable: 'agentChat.environment.sandboxDetailUnavailable',
  insufficient_evidence: 'agentChat.environment.sandboxDetailInsufficient',
  check_needed: 'agentChat.environment.sandboxDetailCheckNeeded',
} satisfies Record<SandboxStatusRow['detailCode'], string | null>;

function sandboxDetailText(
  detailCode: SandboxStatusRow['detailCode'],
  t: TFunction
): string | null {
  const key = DETAIL_KEYS[detailCode];
  return key === null ? null : t(key);
}

type SandboxStatusPresentation = Readonly<{
  status: SandboxDisplayStatus;
  label: string;
  detail: string | null;
  provider: SandboxStatusRow['provider'] | null;
  sandboxType: string | null;
  instanceType: SandboxAwsInstanceType | null;
  capacity: string | null;
  snapshotCapturedAt: number | null;
  startedAt: number | null;
  stoppedAt: number | null;
  estimatedSleepAt: number | null;
  sleepMinutesRemaining: number | null;
}>;

/**
 * The one model the sandbox section renders: lifecycle copy, the observed
 * runtime, workspace snapshot capture time, and the sleep countdown the web
 * panel derives. Unavailable values, hidden estimates, past deadlines, and the
 * runtime's debug version fields are all omitted rather than painted as blanks.
 */
export function sandboxStatusPresentation({
  data,
  now,
  dataUpdatedAt = 0,
  t,
}: {
  data: SandboxStatusRow;
  now: number;
  dataUpdatedAt?: number;
  t: TFunction;
}): SandboxStatusPresentation {
  let anchoredSleepAt: number | null = null;
  if (data.estimatedSleepAt !== null) {
    anchoredSleepAt =
      dataUpdatedAt > 0
        ? dataUpdatedAt + (data.estimatedSleepAt - data.observedAt)
        : data.estimatedSleepAt;
  }
  const sleepDeadline =
    data.status === 'active' &&
    data.provider !== 'Unknown' &&
    data.inactivityTimeoutMs !== null &&
    anchoredSleepAt !== null &&
    anchoredSleepAt > now
      ? anchoredSleepAt
      : null;
  const estimateVisibleAt =
    sleepDeadline !== null && data.inactivityTimeoutMs !== null
      ? sleepDeadline - data.inactivityTimeoutMs + SANDBOX_SLEEP_ESTIMATE_DELAY_MS
      : null;
  const sleepingSoon = sleepDeadline !== null && sleepDeadline - now <= SANDBOX_SLEEP_SOON_MS;
  const estimatedSleepAt =
    sleepDeadline !== null && estimateVisibleAt !== null && now >= estimateVisibleAt
      ? sleepDeadline
      : null;
  const sleepMinutesRemaining =
    estimatedSleepAt !== null && sleepDeadline !== null
      ? Math.ceil((sleepDeadline - now) / 60_000)
      : null;

  const status: SandboxDisplayStatus = sleepingSoon ? 'sleeping-soon' : data.status;
  const label = sandboxStatusLabel(status, t);
  const detail = sleepingSoon
    ? t('agentChat.environment.sandboxDetailSleepingSoon')
    : sandboxDetailText(data.detailCode, t);

  const runtime = data.runtime;
  const observedSandboxType = runtime?.sandboxType ?? null;
  const provider = data.provider === 'Unknown' ? null : data.provider;
  const sandboxType =
    observedSandboxType === null || observedSandboxType === 'unknown'
      ? null
      : SANDBOX_DESCRIPTORS[observedSandboxType].label;
  const instanceType = runtime?.instanceType ?? null;
  const instanceCapacity = instanceType === null ? null : AWS_EC2_INSTANCE_CAPACITY[instanceType];
  const capacity =
    instanceCapacity != null
      ? formatSandboxCapacity(instanceCapacity.vcpus, instanceCapacity.memoryGib)
      : sandboxTypeCapacity(observedSandboxType);

  return {
    status,
    label,
    detail,
    provider,
    sandboxType,
    instanceType,
    capacity,
    snapshotCapturedAt: data.workspaceSnapshot?.capturedAt ?? null,
    startedAt: runtime?.startedAt ?? null,
    stoppedAt: runtime?.stoppedAt ?? null,
    estimatedSleepAt,
    sleepMinutesRemaining,
  };
}
