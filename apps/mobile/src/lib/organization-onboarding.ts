import {
  canManageOrganizationBilling,
  type OrganizationRole,
} from '@kilocode/app-shared/organizations';
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';

import { parseTimestamp } from '@/lib/utils';

type RouterOutputs = inferRouterOutputs<MobileRouter>;

type OrganizationOnboardingChecklist = RouterOutputs['organizations']['getOnboardingChecklist'];

const ORGANIZATION_SETUP_STEP_KEYS = ['source-control', 'code-reviewer', 'invite-team'] as const;

export type OrganizationSetupStepKey = (typeof ORGANIZATION_SETUP_STEP_KEYS)[number];

export type OrganizationSetupProgress = Readonly<{
  steps: readonly Readonly<{ key: OrganizationSetupStepKey; done: boolean }>[];
  completedCount: number;
  totalCount: number;
  isComplete: boolean;
}>;

const ORGANIZATION_SETUP_REOPEN_WINDOW_MS = 6 * 60 * 60 * 1000;

/**
 * Map the server checklist onto the three canonical setup steps, preserving
 * each step's completion state and deriving the progress totals from what the
 * screen actually renders.
 */
export function organizationSetupProgress(
  checklist: Pick<OrganizationOnboardingChecklist, 'steps'>
): OrganizationSetupProgress {
  const doneByKey = new Map(checklist.steps.map(step => [step.key, step.done] as const));
  const steps = ORGANIZATION_SETUP_STEP_KEYS.map(key => ({
    key,
    done: doneByKey.get(key) === true,
  }));
  const completedCount = steps.filter(step => step.done).length;
  const totalCount = steps.length;
  return {
    steps,
    completedCount,
    totalCount,
    isComplete: completedCount === totalCount,
  };
}

/**
 * Whether the hub offers the reopen-setup row: only a billing-role member of an
 * organization created within the last six hours, matching the web dashboard's
 * new-organization welcome window.
 */
export function shouldShowOrganizationSetupRow({
  role,
  createdAt,
  nowMs,
}: Readonly<{
  role: OrganizationRole | undefined;
  createdAt: string | null | undefined;
  nowMs: number;
}>): boolean {
  if (!canManageOrganizationBilling(role) || createdAt == null || createdAt === '') {
    return false;
  }
  const createdMs = parseTimestamp(createdAt).getTime();
  if (Number.isNaN(createdMs)) {
    return false;
  }
  return createdMs >= nowMs - ORGANIZATION_SETUP_REOPEN_WINDOW_MS;
}
