import { describe, expect, it } from 'vitest';

import { i18n } from '@/i18n';
import { ORGANIZATION_HUB_PATH } from '@/lib/organization-navigation';

import {
  getOrganizationSetupCompletion,
  getOrganizationSetupProgress,
  getOrganizationSetupSteps,
  isRecentOrganizationForSetup,
  type OrganizationSetupChecklist,
} from './organization-setup-model';

function checklist(
  done: readonly [boolean, boolean, boolean],
  connectedPlatform: 'github' | null = 'github'
): OrganizationSetupChecklist {
  const steps = [
    { key: 'source-control' as const, done: done[0] },
    { key: 'code-reviewer' as const, done: done[1] },
    { key: 'invite-team' as const, done: done[2] },
  ];
  return {
    steps,
    completedCount: steps.filter(step => step.done).length,
    totalCount: steps.length,
    connectedPlatform,
  };
}

describe('getOrganizationSetupProgress', () => {
  it('reports the not-started checklist as zero complete', () => {
    const progress = getOrganizationSetupProgress(checklist([false, false, false]));

    expect(progress).toMatchObject({
      completedCount: 0,
      totalCount: 3,
      complete: false,
      notStarted: true,
    });
    expect(progress.label).toBe(
      i18n.t('organization.setup.progressLabel', { completed: 0, total: 3 })
    );
    expect(progress.accessibilityLabel).toBe(
      i18n.t('organization.setup.progressAccessibilityLabel', { completed: 0, total: 3 })
    );
  });

  it('reports a fully completed checklist as complete', () => {
    const progress = getOrganizationSetupProgress(checklist([true, true, true]));

    expect(progress.complete).toBe(true);
    expect(progress.notStarted).toBe(false);
    expect(progress.label).toBe(
      i18n.t('organization.setup.progressLabel', { completed: 3, total: 3 })
    );
  });
});

describe('getOrganizationSetupSteps', () => {
  it('maps the three checklist rows to their actions and destinations', () => {
    const steps = getOrganizationSetupSteps(checklist([true, false, false]), 'org-1');

    expect(steps.map(step => step.key)).toEqual(['source-control', 'code-reviewer', 'invite-team']);
    expect(steps[0]).toMatchObject({
      done: true,
      action: 'none',
      href: null,
    });
    expect(steps[1]).toMatchObject({
      done: false,
      action: 'enable-code-reviewer',
      actionLabel: i18n.t('organization.setup.steps.codeReviewer.title'),
      href: null,
    });
    expect(steps[2]).toMatchObject({
      done: false,
      action: 'open-invite',
      actionLabel: i18n.t('organization.inviteMember.title'),
      href: '/(app)/(tabs)/(3_profile)/organization/invite-member',
    });
  });

  it('opens the organization integrations screen for source control', () => {
    const [sourceControl] = getOrganizationSetupSteps(checklist([false, false, false]), 'org-1');

    expect(sourceControl).toMatchObject({
      done: false,
      action: 'open-integrations',
      actionLabel: i18n.t('common.connectGithub'),
      href: '/(app)/(tabs)/(3_profile)/integrations?org=org-1',
    });
  });

  it('directs Code Reviewer setup to source control until GitHub is connected', () => {
    const steps = getOrganizationSetupSteps(checklist([false, false, false], null), 'org-1');
    const codeReviewer = steps.find(step => step.key === 'code-reviewer');

    expect(codeReviewer).toMatchObject({
      action: 'open-integrations',
      actionLabel: i18n.t('common.connectGithub'),
      subtitle: i18n.t('organization.setup.connectSourceFirst'),
      href: '/(app)/(tabs)/(3_profile)/integrations?org=org-1',
    });
  });
});

describe('isRecentOrganizationForSetup', () => {
  it('accepts recent dates and rejects older or unknown dates', () => {
    const now = Date.UTC(2026, 11, 28, 12);
    const day = 24 * 60 * 60 * 1000;

    expect(isRecentOrganizationForSetup(new Date(now - day).toISOString(), now)).toBe(true);
    expect(isRecentOrganizationForSetup(new Date(now - 8 * day).toISOString(), now)).toBe(false);
    expect(isRecentOrganizationForSetup(null, now)).toBe(false);
    expect(isRecentOrganizationForSetup('not-a-date', now)).toBe(false);
  });
});

describe('getOrganizationSetupCompletion', () => {
  it('builds the completion summary with a hub link and credit readout', () => {
    const completion = getOrganizationSetupCompletion(checklist([true, true, true]), {
      balanceMicrodollars: 5_000_000,
      recommendationsDigestEnabled: true,
    });

    expect(completion).toMatchObject({
      complete: true,
      title: i18n.t('organization.setup.completion.title'),
      description: i18n.t('organization.setup.completion.description', {
        completed: 3,
        total: 3,
      }),
      creditsNote: i18n.t('organization.setup.completion.hasCredits'),
      openOrganizationLabel: i18n.t('organization.setup.completion.openOrganization'),
      hubHref: ORGANIZATION_HUB_PATH,
    });
  });

  it('names the no-credits copy when the organization has no usage credits', () => {
    const completion = getOrganizationSetupCompletion(checklist([true, true, true]), {
      balanceMicrodollars: 0,
    });

    expect(completion.creditsNote).toBe(i18n.t('organization.setup.completion.noCredits'));
  });

  it('omits the credits readout until the summary is known', () => {
    const completion = getOrganizationSetupCompletion(checklist([false, true, false]), undefined);

    expect(completion.complete).toBe(false);
    expect(completion.creditsNote).toBeNull();
    expect(completion.hubHref).toBe(ORGANIZATION_HUB_PATH);
  });
});
