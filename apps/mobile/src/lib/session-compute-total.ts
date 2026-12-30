import { cloudAgentSessionIdSchema } from '@kilocode/session-ingest-contracts';
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';
import { z } from 'zod';

/** What the compute-billing router records for one session. */
export type SessionComputeCharges =
  inferRouterOutputs<MobileRouter>['computeBilling']['sessionCharges'];

/** The account or organization container billing policy for one instance. */
export type ComputeContainerPolicy =
  inferRouterOutputs<MobileRouter>['computeBilling']['containerPolicy'];

/** One current compute rate from the billing catalogue. */
export type SessionComputeRate =
  inferRouterOutputs<MobileRouter>['computeBilling']['rates'][number];

/** The Kilo-hosted container instance whose usage is metered in the catalogue. */
export type SandboxComputeInstance = 'standard-3' | 'standard-4';

/** One charged sandbox run of the session, as the session sheet lists it. */
export type SessionComputeRun = SessionComputeCharges['runs'][number];

/**
 * Compute reads and previews are addressed by a Cloud Agent session id, and
 * those carry the `workspace_` prefix. A session stored before that shape keeps
 * the id it was created with, so its compute and preview reads are skipped
 * instead of turning every open into a validation failure.
 */
export function isCloudAgentSessionId(value: unknown): value is `workspace_${string}` {
  return cloudAgentSessionIdSchema.safeParse(value).success;
}

/**
 * One run's hour rate in dollars, from the cents-per-second rate the billing
 * rows carry. 3600 seconds × cents ÷ 100 cents per dollar is × 36, and the
 * catalogue reads its own rates the same way, so a run's row and the current
 * rates agree.
 */
export function computeHourlyUsdFromCentsPerSecond(rateCentsPerSecond: number): number {
  return rateCentsPerSecond * 36;
}

/**
 * The metered container instance an observed sandbox status snapshot describes.
 * Only Kilo-hosted Cloudflare Containers sandboxes carry a compute catalogue
 * rate; every other provider, missing runtime, or unknown sandbox type has no
 * next-start compute rate to show.
 */
const sandboxComputeSnapshotSchema = z.object({
  provider: z.literal('Cloudflare Containers'),
  runtime: z.object({
    sandboxType: z.enum(['containers-standard-3', 'containers-standard-4']),
  }),
});

const SANDBOX_TYPES = {
  'containers-standard-3': 'standard-3',
  'containers-standard-4': 'standard-4',
} as const satisfies Record<string, SandboxComputeInstance>;

export function sandboxComputeInstance(snapshot: unknown): SandboxComputeInstance | null {
  const parsed = sandboxComputeSnapshotSchema.safeParse(snapshot);
  if (!parsed.success) {
    return null;
  }
  return SANDBOX_TYPES[parsed.data.runtime.sandboxType];
}

type ComputeBillingMode = 'shadow' | 'paid';

type ComputePolicyLabelKey =
  | 'cloudAgent.compute.included'
  | 'cloudAgent.compute.noChargeRollout'
  | 'agentChat.modelSelector.unavailable';

export type ComputeRatePresentation =
  | { kind: 'policy'; labelKey: ComputePolicyLabelKey }
  | { kind: 'price'; billingMode: ComputeBillingMode; hourlyUsd: number }
  | { kind: 'unavailable' }
  | { kind: 'pending' };

function isKnownHourlyRate(hourlyUsd: number | null | undefined): hourlyUsd is number {
  return hourlyUsd != null && Number.isFinite(hourlyUsd) && hourlyUsd > 0;
}

function computePolicyLabelKey(
  status: Partial<ComputeContainerPolicy>
): ComputePolicyLabelKey | undefined {
  if (status.policy === 'exempt') {
    return 'cloudAgent.compute.included';
  }
  if (status.policy === 'shadow') {
    return status.admitted
      ? 'cloudAgent.compute.noChargeRollout'
      : 'agentChat.modelSelector.unavailable';
  }
  return undefined;
}

/**
 * One policy, availability, and billing-mode decision for the next-start compute
 * rate, matching the web sandbox compute rate surface.
 */
export function resolveComputeRatePresentation(
  status: Partial<ComputeContainerPolicy> | undefined,
  rate: Pick<SessionComputeRate, 'available' | 'hourlyUsd'> | undefined
): ComputeRatePresentation {
  if (!status) {
    return { kind: 'pending' };
  }
  const labelKey = computePolicyLabelKey(status);
  if (labelKey) {
    return { kind: 'policy', labelKey };
  }
  if (!status.billingMode) {
    return { kind: 'pending' };
  }
  if (!rate) {
    return { kind: 'pending' };
  }
  if (!rate.available || !isKnownHourlyRate(rate.hourlyUsd)) {
    return { kind: 'unavailable' };
  }
  return {
    kind: 'price',
    billingMode: status.billingMode,
    hourlyUsd: rate.hourlyUsd,
  };
}

/**
 * How often a session's charges are re-read while a surface showing them is on
 * screen. The web session information dialog polls its own read at this same
 * interval.
 */
export const SESSION_COMPUTE_POLL_MS = 15_000;

/** The session's compute amount in microdollars, or null when none is recorded. */
export function computeChargesMicrodollars(
  charges: Pick<SessionComputeCharges, 'amountMicrodollars'> | undefined
): number | null {
  if (charges === undefined || !Number.isFinite(charges.amountMicrodollars)) {
    return null;
  }
  return charges.amountMicrodollars;
}

/**
 * The one total a surface paints: the recorded model cost plus the recorded
 * compute charges. A side that has recorded nothing does not erase the other,
 * and both unknown collapses to null so the surface paints no total at all.
 */
export function sessionTotalMicrodollars(
  modelMicrodollars: number | null,
  computeMicrodollars: number | null
): number | null {
  if (computeMicrodollars === null) {
    return modelMicrodollars;
  }
  if (modelMicrodollars === null) {
    return computeMicrodollars;
  }
  return modelMicrodollars + computeMicrodollars;
}
