import {
  baseGetSandboxStatusNextOutputSchema,
  baseGetSandboxStatusNextSchema,
  SANDBOX_STATUS_DETAIL_MESSAGES,
  type SandboxLifecycleStatus,
  type SandboxProviderLabel,
  type SandboxStatusSnapshot,
} from '@/routers/cloud-agent-next-schemas';
import {
  containerCapacityForService,
  formatContainerCapacity,
} from '@/lib/cloudflare/container-capacity';
import { AWS_EC2_INSTANCE_CAPACITY } from '@kilocode/worker-utils/aws-ec2';
import {
  CLOUD_AGENT_SANDBOX_CODE_REVIEW_SERVICE,
  CLOUD_AGENT_SANDBOX_DIND_SERVICE,
  CLOUD_AGENT_SANDBOX_SERVICE,
  CLOUD_AGENT_SANDBOX_SMALL_SERVICE,
  usageServiceForSandboxClass,
} from '@kilocode/worker-utils/cloud-agent-compute';
import type { ResolvedSession } from '@kilocode/cloud-agent-sdk';

export const SANDBOX_STATUS_FRESHNESS_MS = 15_000;
export const SANDBOX_SLEEP_ESTIMATE_DELAY_MS = 120_000;
export const SANDBOX_SLEEP_SOON_MS = 60_000;

export type SandboxObservation = { snapshot: unknown; requestedAt: number; receivedAt: number };

export function sandboxObservationKey(scopeId: string, organizationId?: string) {
  return ['cloud-agent-sandbox-observation', organizationId ?? null, scopeId];
}

export type SandboxStreamState = 'idle' | 'live' | 'transient' | 'refused';

/**
 * How the indicator describes the observation. A refused ticket is unknown, not
 * "not available yet": no retry is pending, so the page must not suggest one.
 */
export function sandboxObservationState({
  initialized,
  enabled,
  stream,
  hasData,
}: {
  initialized: boolean;
  enabled: boolean;
  stream: SandboxStreamState;
  hasData: boolean;
}): 'checking' | 'paused' | 'unavailable' | 'observing' {
  if (!initialized) return 'checking';
  if (!enabled) return 'paused';
  if (stream === 'refused') return 'unavailable';
  if (stream !== 'live') return hasData ? 'unavailable' : 'checking';
  return 'observing';
}

/** Use the observed allocation, which can differ from the requested sandbox after a fallback. */
export function sandboxComputeInstance(data: unknown): 'standard-3' | 'standard-4' | null {
  const parsed = baseGetSandboxStatusNextOutputSchema.safeParse(data);
  if (!parsed.success || parsed.data.provider !== 'Cloudflare Containers') return null;
  switch (parsed.data.runtime?.sandboxType) {
    case 'containers-standard-3':
      return 'standard-3';
    case 'containers-standard-4':
      return 'standard-4';
    default:
      return null;
  }
}

export async function observeSandboxStatus(read: () => Promise<unknown>) {
  const requestedAt = Date.now();
  const snapshot = await read();
  return { snapshot, requestedAt, receivedAt: Date.now() };
}

export function isSandboxStatusEligible({
  currentUserId,
  sessionId,
  sessionIdFromParams,
  organizationId,
  activeSessionType,
  isReadOnly,
  fetchedSessionData,
}: {
  currentUserId?: string;
  sessionId: string | null;
  sessionIdFromParams: string | null;
  organizationId?: string;
  activeSessionType: ResolvedSession['type'] | null;
  isReadOnly: boolean;
  fetchedSessionData: {
    kiloSessionId: string;
    cloudAgentSessionId: string | null;
    organizationId: string | null;
  } | null;
}): boolean {
  return Boolean(
    currentUserId &&
    activeSessionType === 'cloud-agent' &&
    !isReadOnly &&
    fetchedSessionData &&
    fetchedSessionData.kiloSessionId === sessionIdFromParams &&
    fetchedSessionData.cloudAgentSessionId === sessionId &&
    (fetchedSessionData.organizationId ?? undefined) === organizationId &&
    baseGetSandboxStatusNextSchema.safeParse({ cloudAgentSessionId: sessionId }).success
  );
}

const statusLabels = {
  active: 'Active',
  sleeping: 'Sleeping',
  starting: 'Starting',
  stopping: 'Stopping',
  error: 'Error',
  unreachable: 'Unreachable',
  unknown: 'Unknown',
} satisfies Record<SandboxLifecycleStatus, string>;

type SandboxType = NonNullable<NonNullable<SandboxStatusSnapshot['runtime']>['sandboxType']>;

const sandboxTypes = {
  shared: 'Large · Shared',
  'isolated-small': 'Small',
  'isolated-standard': 'Large',
  'code-review': 'Code review',
  devcontainer: 'Retired devcontainer',
  'containers-standard-3': 'Medium',
  'containers-standard-4': 'Large',
  unknown: 'Unknown',
} satisfies Record<SandboxType, string>;

/**
 * The container class each observed sandbox type runs on, mirroring
 * `expectedSandboxClassName` in the Worker. Containment variants share their base
 * class's capacity, so the classification alone fixes the vCPU and memory.
 *
 * `sandbox-selection.ts` keys a similar map off a requested destination instead;
 * the two stay separate because a request and an observed sandbox can disagree
 * after a fallback. `sandbox-status.test.ts` locks the values they share.
 */
const sandboxTypeServices: Record<SandboxType, string | null> = {
  shared: CLOUD_AGENT_SANDBOX_SERVICE,
  'isolated-small': CLOUD_AGENT_SANDBOX_SMALL_SERVICE,
  'isolated-standard': CLOUD_AGENT_SANDBOX_SERVICE,
  'code-review': CLOUD_AGENT_SANDBOX_CODE_REVIEW_SERVICE,
  devcontainer: CLOUD_AGENT_SANDBOX_DIND_SERVICE,
  'containers-standard-3': usageServiceForSandboxClass('SandboxContainersStandard3'),
  'containers-standard-4': usageServiceForSandboxClass('SandboxContainersStandard4'),
  unknown: null,
};

/** The vCPU and memory an observed sandbox type runs with, or null when unknown. */
export function sandboxTypeCapacity(sandboxType: SandboxType | null | undefined): string | null {
  const service = sandboxTypeServices[sandboxType ?? 'unknown'];
  const capacity = service ? containerCapacityForService(service) : null;
  return capacity ? formatContainerCapacity(capacity) : null;
}

export type SandboxStatusPresentation = {
  status: SandboxLifecycleStatus | 'sleeping-soon';
  label: string;
  detail: string;
  provider: SandboxProviderLabel;
  sandboxType: string;
  /** The fixed instance type, when the provider runs one. */
  instanceType: string | null;
  capacity: string | null;
  kiloCliVersion: string | null;
  wrapperVersion: string | null;
  startedAt: number | null;
  stoppedAt: number | null;
  snapshotCapturedAt: number | null;
  estimatedSleepAt: number | null;
  sleepMinutesRemaining: number | null;
  nextChangeAt: number | null;
};

export function sandboxStatusPresentation({
  data,
  observation,
  requestedAt,
  receivedAt,
  freshAfter,
  estimateAfter,
  sessionActive,
  now,
  live = false,
}: {
  data: unknown;
  observation: 'checking' | 'paused' | 'unavailable' | 'observing';
  requestedAt: number;
  receivedAt: number;
  freshAfter: number;
  estimateAfter: number;
  sessionActive: boolean;
  now: number;
  live?: boolean;
}): SandboxStatusPresentation {
  const unavailable: SandboxStatusPresentation = {
    status: 'unknown',
    label: 'Unknown',
    detail: SANDBOX_STATUS_DETAIL_MESSAGES.status_unavailable,
    provider: 'Unknown',
    sandboxType: 'Unknown',
    instanceType: null,
    capacity: null,
    kiloCliVersion: null,
    wrapperVersion: null,
    startedAt: null,
    stoppedAt: null,
    snapshotCapturedAt: null,
    estimatedSleepAt: null,
    sleepMinutesRemaining: null,
    nextChangeAt: null,
  };

  if (observation === 'checking') {
    return { ...unavailable, detail: 'Sandbox status is not available yet.' };
  }
  if (observation === 'paused') {
    return {
      ...unavailable,
      detail: 'Status updates are paused while this page is hidden or offline.',
    };
  }
  if (observation === 'unavailable') return unavailable;

  const parsed = baseGetSandboxStatusNextOutputSchema.safeParse(data);
  if (!parsed.success) return unavailable;
  const snapshot = parsed.data;
  const freshUntil = requestedAt + SANDBOX_STATUS_FRESHNESS_MS;
  if (
    requestedAt < freshAfter ||
    receivedAt < requestedAt ||
    receivedAt > now ||
    (!live && now >= freshUntil)
  ) {
    return { ...unavailable, detail: 'Sandbox status is out of date. Waiting for a fresh update.' };
  }

  const localSleepDeadline =
    snapshot.estimatedSleepAt !== null
      ? requestedAt + (snapshot.estimatedSleepAt - snapshot.observedAt)
      : null;
  const sleepDeadline =
    !sessionActive &&
    snapshot.status === 'active' &&
    snapshot.provider !== 'Unknown' &&
    snapshot.inactivityTimeoutMs !== null &&
    (live || requestedAt >= estimateAfter) &&
    localSleepDeadline !== null &&
    localSleepDeadline > now
      ? localSleepDeadline
      : null;
  const estimateVisibleAt =
    sleepDeadline !== null && snapshot.inactivityTimeoutMs !== null
      ? sleepDeadline -
        snapshot.inactivityTimeoutMs +
        SANDBOX_SLEEP_ESTIMATE_DELAY_MS +
        (receivedAt - requestedAt)
      : null;
  const estimatedSleepAt =
    estimateVisibleAt !== null && now >= estimateVisibleAt ? snapshot.estimatedSleepAt : null;
  const sleepMinutesRemaining =
    estimatedSleepAt !== null && sleepDeadline !== null
      ? Math.ceil((sleepDeadline - now) / 60_000)
      : null;
  const sleepingSoon = sleepDeadline !== null && sleepDeadline - now <= SANDBOX_SLEEP_SOON_MS;
  const deadlines = live ? [] : [freshUntil];
  if (sleepDeadline !== null) {
    deadlines.push(sleepDeadline);
    const sleepingSoonAt = sleepDeadline - SANDBOX_SLEEP_SOON_MS;
    if (sleepingSoonAt > now) deadlines.push(sleepingSoonAt);
  }
  if (estimateVisibleAt !== null && estimateVisibleAt > now) deadlines.push(estimateVisibleAt);
  if (sleepDeadline !== null && sleepMinutesRemaining !== null) {
    deadlines.push(sleepDeadline - (sleepMinutesRemaining - 1) * 60_000);
  }

  const runtime = snapshot.runtime;
  const instanceType = runtime?.instanceType ?? null;
  const instanceCapacity =
    instanceType == null ? undefined : AWS_EC2_INSTANCE_CAPACITY[instanceType];
  const fixedCapacity =
    instanceCapacity == null
      ? null
      : `${instanceCapacity.vcpus} vCPU / ${instanceCapacity.memoryGib} GiB`;

  return {
    status: sleepingSoon ? 'sleeping-soon' : snapshot.status,
    label: sleepingSoon ? 'Sleeping soon' : statusLabels[snapshot.status],
    detail: sleepingSoon
      ? 'The sandbox will sleep soon if inactivity continues.'
      : snapshot.status === 'sleeping'
        ? 'Send a message to resume.'
        : SANDBOX_STATUS_DETAIL_MESSAGES[snapshot.detailCode],
    provider: snapshot.provider,
    sandboxType: sandboxTypes[runtime?.sandboxType ?? 'unknown'],
    instanceType,
    capacity: fixedCapacity ?? sandboxTypeCapacity(runtime?.sandboxType),
    kiloCliVersion: runtime?.kiloCliVersion ?? null,
    wrapperVersion: runtime?.wrapperVersion ?? null,
    startedAt: runtime?.startedAt ?? null,
    stoppedAt: runtime?.stoppedAt ?? null,
    snapshotCapturedAt: snapshot.workspaceSnapshot?.capturedAt ?? null,
    estimatedSleepAt,
    sleepMinutesRemaining,
    nextChangeAt: deadlines.length > 0 ? Math.min(...deadlines) : null,
  };
}
