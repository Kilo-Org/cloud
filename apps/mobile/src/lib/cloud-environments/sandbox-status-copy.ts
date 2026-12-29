// The sandbox's lifecycle in the app's language. The worker's snapshot carries
// a closed status and detail code; every one of them resolves through the
// catalog, so the session sheet never prints a worker sentence or a raw code.
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';
import { type TFunction } from 'i18next';

import { i18n } from '@/i18n';
import { isolateLtrBidiText } from '@/lib/bidi';
import { formatPrefixedMoney, UNMEASURED_VALUE } from '@/lib/format';

export type SandboxStatusRow =
  inferRouterOutputs<MobileRouter>['cloudAgentNext']['getSandboxStatus'];

const STATUS_LABEL_KEYS = {
  active: 'agentChat.environment.sandboxActive',
  sleeping: 'agentChat.environment.sandboxSleeping',
  starting: 'agentChat.environment.sandboxStarting',
  stopping: 'agentChat.environment.sandboxStopping',
  error: 'agentChat.environment.sandboxError',
  unreachable: 'agentChat.environment.sandboxUnreachable',
  unknown: 'agentChat.environment.sandboxStatusUnknown',
} satisfies Record<SandboxStatusRow['status'], string>;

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
export function sandboxStatusLabel(status: SandboxStatusRow['status'], t: TFunction): string {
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

export function sandboxDetailText(
  detailCode: SandboxStatusRow['detailCode'],
  t: TFunction
): string | null {
  const key = DETAIL_KEYS[detailCode];
  return key === null ? null : t(key);
}

export type SandboxComputeInstance = 'standard-3' | 'standard-4';

export type SandboxComputePolicyStatus = {
  policy?: 'charged' | 'exempt' | 'shadow';
  admitted?: boolean;
  billingMode?: 'paid' | 'shadow';
};

export type SandboxComputeRate = {
  hourlyUsd: number | null;
  available: boolean;
};

/**
 * The Kilo-hosted container instance the observed sandbox bills against.
 * Other providers bill compute themselves, and the shared sandbox classes
 * have no next-start compute rate section.
 */
export function sandboxComputeInstance(snapshot: unknown): SandboxComputeInstance | null {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- the snapshot arrives from the untyped tRPC sandbox status read
  if (typeof snapshot !== 'object' || snapshot === null) {
    return null;
  }
  const candidate = snapshot as {
    provider?: unknown;
    runtime?: { sandboxType?: unknown } | null;
  };
  if (candidate.provider !== 'Cloudflare Containers') {
    return null;
  }
  const sandboxType = candidate.runtime?.sandboxType;
  if (sandboxType === 'containers-standard-3') {
    return 'standard-3';
  }
  if (sandboxType === 'containers-standard-4') {
    return 'standard-4';
  }
  return null;
}

export function sandboxComputeInstanceLabel(instance: SandboxComputeInstance): string {
  return instance === 'standard-3'
    ? i18n.t('cloudAgent.compute.mediumSandbox')
    : i18n.t('cloudAgent.compute.largeSandbox');
}

function isKnownHourlyRate(hourlyUsd: number | null | undefined): hourlyUsd is number {
  return hourlyUsd != null && Number.isFinite(hourlyUsd) && hourlyUsd > 0;
}

/**
 * A per-hour compute price with the amount isolated left-to-right inside the
 * localized rate sentence. Isolating only the amount keeps the currency and
 * tilde ordered while letting a right-to-left sentence read the price before
 * its hour unit.
 */
function formatSandboxComputeHourlyRate(hourlyUsd: number): string {
  const amount =
    hourlyUsd < 0.01
      ? `<${formatPrefixedMoney(0.01, i18n.language)}`
      : `~${formatPrefixedMoney(hourlyUsd, i18n.language)}`;
  return i18n.t('cloudAgent.compute.perHour', { rate: isolateLtrBidiText(amount) });
}

/**
 * The value of the next-start compute rate row. Policy labels come first so an
 * included or rollout sandbox never reports a price or an availability failure;
 * a pending policy or unresolved rate keeps the unmeasured dash.
 */
export function resolveSandboxComputeRateValue(
  status: SandboxComputePolicyStatus | undefined,
  rate: SandboxComputeRate | undefined
): string {
  if (status?.policy === 'exempt') {
    return i18n.t('agentChat.environment.computeIncluded');
  }
  if (status?.policy === 'shadow') {
    return status.admitted
      ? i18n.t('agentChat.environment.computeNoChargeRollout')
      : i18n.t('agentChat.modelSelector.unavailable');
  }
  if (status?.billingMode === undefined || rate === undefined) {
    return UNMEASURED_VALUE;
  }
  if (!rate.available || !isKnownHourlyRate(rate.hourlyUsd)) {
    return i18n.t('credits.priceUnavailable');
  }
  const price = formatSandboxComputeHourlyRate(rate.hourlyUsd);
  return status.billingMode === 'shadow'
    ? `${i18n.t('agentChat.environment.computeUpcoming')}: ${price}`
    : price;
}
