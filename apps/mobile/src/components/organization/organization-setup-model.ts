import { type Href } from 'expo-router';

import { i18n } from '@/i18n';
import { ORGANIZATION_HUB_PATH } from '@/lib/organization-navigation';
import { parseTimestamp } from '@/lib/utils';

export type OrganizationSetupStepKey = 'source-control' | 'code-reviewer' | 'invite-team';

const ORGANIZATION_SETUP_STEP_KEYS = [
  'source-control',
  'code-reviewer',
  'invite-team',
] as const satisfies readonly OrganizationSetupStepKey[];

export type OrganizationSetupChecklist = Readonly<{
  steps: readonly Readonly<{ key: OrganizationSetupStepKey; done: boolean }>[];
  completedCount: number;
  totalCount: number;
  connectedPlatform: 'github' | null;
}>;

export type OrganizationSetupSummary = Readonly<{
  balanceMicrodollars: number;
  recommendationsDigestEnabled?: boolean;
}>;

export type OrganizationSetupAction =
  | 'open-integrations'
  | 'enable-code-reviewer'
  | 'open-invite'
  | 'none';

type OrganizationSetupProgress = Readonly<{
  completedCount: number;
  totalCount: number;
  complete: boolean;
  notStarted: boolean;
  label: string;
  accessibilityLabel: string;
}>;

type OrganizationSetupStep = Readonly<{
  key: OrganizationSetupStepKey;
  done: boolean;
  title: string;
  description: string;
  subtitle: string;
  action: OrganizationSetupAction;
  actionLabel: string;
  href: Href | null;
}>;

type OrganizationSetupCompletion = Readonly<{
  complete: boolean;
  title: string;
  description: string;
  creditsNote: string | null;
  openOrganizationLabel: string;
  hubHref: Href;
}>;

const STEP_TITLE_KEYS = {
  'source-control': 'organization.setup.steps.sourceControl.title',
  'code-reviewer': 'organization.setup.steps.codeReviewer.title',
  'invite-team': 'organization.setup.steps.inviteTeam.title',
} as const satisfies Record<OrganizationSetupStepKey, string>;

const STEP_DESCRIPTION_KEYS = {
  'source-control': 'organization.setup.steps.sourceControl.description',
  'code-reviewer': 'organization.setup.steps.codeReviewer.description',
  'invite-team': 'organization.setup.steps.inviteTeam.description',
} as const satisfies Record<OrganizationSetupStepKey, string>;

const INTEGRATIONS_HREF_PREFIX = '/(app)/(tabs)/(3_profile)/integrations';
const INVITE_MEMBER_HREF = '/(app)/(tabs)/(3_profile)/organization/invite-member' as Href;
const RECENT_ORGANIZATION_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Whether the hub offers the setup checklist to this organization: the web
 * sidebar links onboarding for organizations created within the last week, and
 * this gate keeps that same recency window.
 */
export function isRecentOrganizationForSetup(
  createdAt: string | null | undefined,
  nowMs: number = Date.now()
): boolean {
  if (createdAt == null) {
    return false;
  }
  const created = parseTimestamp(createdAt);
  if (Number.isNaN(created.getTime())) {
    return false;
  }
  return created.getTime() > nowMs - RECENT_ORGANIZATION_WINDOW_MS;
}

function stepDone(checklist: OrganizationSetupChecklist, key: OrganizationSetupStepKey): boolean {
  return checklist.steps.find(step => step.key === key)?.done ?? false;
}

function integrationsHref(organizationId: string): Href {
  return `${INTEGRATIONS_HREF_PREFIX}?org=${organizationId}` as Href;
}

export function getOrganizationSetupProgress(
  checklist: OrganizationSetupChecklist
): OrganizationSetupProgress {
  const completedCount = checklist.completedCount;
  const totalCount = checklist.totalCount;
  const complete = totalCount > 0 && completedCount >= totalCount;
  return {
    completedCount,
    totalCount,
    complete,
    notStarted: completedCount <= 0,
    label: i18n.t('organization.setup.progressLabel', {
      completed: completedCount,
      total: totalCount,
    }),
    accessibilityLabel: i18n.t('organization.setup.progressAccessibilityLabel', {
      completed: completedCount,
      total: totalCount,
    }),
  };
}

export function getOrganizationSetupSteps(
  checklist: OrganizationSetupChecklist,
  organizationId: string
): readonly OrganizationSetupStep[] {
  const connectedPlatform = checklist.connectedPlatform;
  return ORGANIZATION_SETUP_STEP_KEYS.map(key => {
    const done = stepDone(checklist, key);
    const title = i18n.t(STEP_TITLE_KEYS[key]);
    const description = i18n.t(STEP_DESCRIPTION_KEYS[key]);
    let subtitle = description;
    let action: OrganizationSetupAction = 'none';
    let actionLabel = '';
    let href: Href | null = null;

    if (!done) {
      if (key === 'source-control') {
        action = 'open-integrations';
        actionLabel = i18n.t('common.connectGithub');
        href = integrationsHref(organizationId);
      } else if (key === 'code-reviewer') {
        if (connectedPlatform == null) {
          action = 'open-integrations';
          actionLabel = i18n.t('common.connectGithub');
          href = integrationsHref(organizationId);
          subtitle = i18n.t('organization.setup.connectSourceFirst');
        } else {
          action = 'enable-code-reviewer';
          actionLabel = title;
        }
      } else {
        action = 'open-invite';
        actionLabel = i18n.t('organization.inviteMember.title');
        href = INVITE_MEMBER_HREF;
      }
    }

    return {
      key,
      done,
      title,
      description,
      subtitle,
      action,
      actionLabel,
      href,
    };
  });
}

export function getOrganizationSetupCompletion(
  checklist: OrganizationSetupChecklist,
  summary: OrganizationSetupSummary | undefined
): OrganizationSetupCompletion {
  const progress = getOrganizationSetupProgress(checklist);
  let creditsNote: string | null = null;
  if (summary !== undefined) {
    creditsNote =
      summary.balanceMicrodollars > 0
        ? i18n.t('organization.setup.completion.hasCredits')
        : i18n.t('organization.setup.completion.noCredits');
  }
  return {
    complete: progress.complete,
    title: i18n.t('organization.setup.completion.title'),
    description: i18n.t('organization.setup.completion.description', {
      completed: progress.completedCount,
      total: progress.totalCount,
    }),
    creditsNote,
    openOrganizationLabel: i18n.t('organization.setup.completion.openOrganization'),
    hubHref: ORGANIZATION_HUB_PATH,
  };
}
