// Automation-settings approval-gate contract: the "Require approval before
// auto-remediation" toggle hydrates from the loaded config, persists through
// the save patch object, and renders disabled for read-only viewers.

// The helper import is first: its vi.mock registrations must be in place
// before any other import evaluates.
import {
  approvalRow,
  capability,
  config,
  connectivity,
  enabledConfig,
  minSeverityExpectedOptions,
  minSeverityGroups,
  pillGroups,
  platformError,
  recoveryStatuses,
  retryConfig,
  save,
  saveButton,
  settingsRecovery,
  textContents,
  toastSuccess,
  toggleRows,
  trackInteraction,
} from './automation-settings-screen.mounted.test-helpers';

import {
  AUTO_DISMISS_CONFIDENCE_THRESHOLDS,
  SECURITY_AUTOMATION_MIN_SEVERITIES,
} from '@kilocode/app-shared/security-agent';
import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it } from 'vitest';

import { i18n } from '@/i18n';
import { AutomationSettingsScreen } from './automation-settings-screen';

function renderScreen(): TestRenderer.ReactTestRenderer {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    ref.current = TestRenderer.create(
      createElement(AutomationSettingsScreen, { scope: 'personal' })
    );
  });
  const renderer = ref.current;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  return renderer;
}

describe('AutomationSettingsScreen approval gate', () => {
  beforeEach(() => {
    config.data = null;
    config.isLoading = false;
    config.isError = false;
    config.error = null;
    config.isPending = false;
    config.fetchStatus = 'idle';
    capability.canManage = true;
    capability.status = 'allowed';
    capability.isPending = false;
    capability.fetchStatus = 'idle';
    settingsRecovery.retry.mockClear();
    settingsRecovery.isRetrying = false;
    retryConfig.retry.mockClear();
    retryConfig.isRetrying = false;
    save.isPending = false;
    save.mutateAsync.mockReset();
    save.mutateAsync.mockResolvedValue({});
    trackInteraction.mutate.mockClear();
    toggleRows.rows = [];
    pillGroups.groups = [];
    saveButton.onSave = null;
    toastSuccess.mockClear();
    connectivity.committed = 'online';
    platformError.props = null;
  });

  it('hydrates the approval toggle from the loaded config', () => {
    config.data = enabledConfig({ autoRemediationRequireApproval: false });
    renderScreen();

    expect(approvalRow().value).toBe(false);
  });

  it('persists the approval toggle through the save patch object', async () => {
    config.data = enabledConfig({ autoRemediationRequireApproval: true });
    renderScreen();

    act(() => {
      approvalRow().onValueChange(false);
    });
    await act(async () => {
      await saveButton.onSave?.();
    });

    expect(save.mutateAsync).toHaveBeenCalledWith(
      expect.objectContaining({ autoRemediationRequireApproval: false })
    );
  });

  it.each([
    // The queued count is this screen's own outcome; without one the screen
    // still confirms the save, so the shared hook must not announce as well.
    [{ existingFindingsQueuedCount: 3 }, 'securityAgent.automation.queued'],
    [{}, 'securityAgent.settingsSave.saved'],
  ])('announces one confirmation for a save result of %j', async (result, expectedKey) => {
    config.data = enabledConfig();
    save.mutateAsync.mockResolvedValue(result);
    renderScreen();

    await act(async () => {
      await saveButton.onSave?.();
    });

    expect(save.options?.announceSaved).toBe(false);
    expect(toastSuccess).toHaveBeenCalledTimes(1);
    expect(toastSuccess.mock.calls[0]?.[0]).toBe(
      i18n.t(expectedKey, { count: 3, displayCount: '3' })
    );
  });

  it('renders the approval toggle disabled for read-only viewers', () => {
    // Only a settled denial disables the draft: `canManage` alone is what a
    // failed or still-unanswered role read also reports.
    capability.canManage = false;
    capability.status = 'denied';
    config.data = enabledConfig();
    renderScreen();

    expect(approvalRow().disabled).toBe(true);
  });

  it('offers Retry and keeps the rows editable when the role read failed', () => {
    capability.status = 'error';
    config.data = enabledConfig();
    const renderer = renderScreen();

    expect(recoveryStatuses(renderer)).toHaveLength(1);
    expect(recoveryStatuses(renderer)[0]?.props).toMatchObject({
      message: i18n.t('securityAgent.settingsOverview.couldNotLoadPermissions'),
      isRetrying: false,
    });
    // A failed role read is not evidence of a denial: the draft stays editable.
    expect(approvalRow().disabled).toBe(false);
  });

  it('keeps the permission note and disables the rows for a settled denial', () => {
    capability.canManage = false;
    capability.status = 'denied';
    config.data = enabledConfig();
    const renderer = renderScreen();

    // A denial is settled, so the recovery row has nothing to retry and the
    // permission note is the one explanation.
    expect(recoveryStatuses(renderer)).toHaveLength(0);
    expect(textContents(renderer)).toContain(i18n.t('securityAgent.sla.permissionNote'));
    expect(approvalRow().disabled).toBe(true);
  });

  it('offers Retry for a role read paused by a confirmed-offline device', () => {
    capability.status = 'loading';
    capability.isPending = true;
    capability.fetchStatus = 'paused';
    connectivity.committed = 'offline';
    config.data = enabledConfig();
    const renderer = renderScreen();

    // A paused read can never finish on its own, so it names the action instead
    // of holding the screen as if the role were still being read.
    expect(recoveryStatuses(renderer)).toHaveLength(1);
  });

  it('keeps the recovery row off a role read still in flight', () => {
    capability.status = 'loading';
    capability.isPending = true;
    capability.fetchStatus = 'fetching';
    config.data = enabledConfig();
    const renderer = renderScreen();

    expect(recoveryStatuses(renderer)).toHaveLength(0);
    expect(approvalRow().disabled).toBe(false);
  });

  it('names the connection and offers Retry for a first read paused offline', () => {
    // The online manager paused the cold read on a confirmed-offline device:
    // pending, no data, no error. The loading gate would hold the skeleton
    // until connectivity returns.
    config.data = null;
    config.isPending = true;
    config.fetchStatus = 'paused';
    connectivity.committed = 'offline';
    renderScreen();

    const error = platformError.props;
    if (!error) {
      throw new Error('paused first read did not render the failure screen');
    }
    expect(error.variant).toBe('offline');
    expect(error.errorTitle).toBe(i18n.t('securityAgent.automation.couldNotLoad'));
    expect(error.message).toBeUndefined();
    expect(error.title).toBe(i18n.t('securityAgent.automation.title'));
    // The retry routes through the deliberate paused-read hook, not the plain
    // query refetch, and the branch forwards the hook's busy state.
    expect(error.isRetrying).toBe(false);
    act(() => {
      error.onRetry?.();
    });
    expect(retryConfig.retry).toHaveBeenCalledOnce();
    expect(config.refetch).not.toHaveBeenCalled();
  });

  it("pushes the retry hook's busy state into the paused failure screen", () => {
    config.data = null;
    config.isPending = true;
    config.fetchStatus = 'paused';
    connectivity.committed = 'offline';
    retryConfig.isRetrying = true;
    renderScreen();

    const error = platformError.props;
    if (!error) {
      throw new Error('paused first read did not render the failure screen');
    }
    expect(error.isRetrying).toBe(true);
    expect(error.variant).toBe('offline');
  });

  it('keeps the skeleton for a pause while connectivity is unsettled', () => {
    // The online manager also pauses on an unsettled NetInfo report, which is
    // the normal cold-launch window: that is not a connection failure yet.
    config.data = null;
    config.isPending = true;
    config.fetchStatus = 'paused';
    connectivity.committed = 'unknown';
    renderScreen();

    expect(platformError.props).toBeNull();
  });

  it('keeps the skeleton for a first read still in flight', () => {
    config.data = null;
    config.isLoading = true;
    config.fetchStatus = 'fetching';
    renderScreen();

    expect(platformError.props).toBeNull();
  });

  it('names each repeated control with the section it belongs to', () => {
    config.data = enabledConfig({ autoAnalysisEnabled: true, autoRemediationEnabled: true });
    renderScreen();

    const analysisSection = i18n.t('securityAgent.automation.autoAnalysis');
    const remediationSection = i18n.t('securityAgent.automation.autoRemediation');
    const includeTitle = i18n.t('securityAgent.automation.includeExistingFindings');
    const severityTitle = i18n.t('securityAgent.automation.minimumSeverity');

    const includeNames = toggleRows.rows
      .filter(row => row.title === includeTitle)
      .map(row => row.accessibilityLabel);
    expect(includeNames).toHaveLength(2);
    const includeAnalysis = includeNames.filter(name => name?.includes(analysisSection));
    const includeRemediation = includeNames.filter(name => name?.includes(remediationSection));
    expect(includeAnalysis).toHaveLength(1);
    expect(includeRemediation).toHaveLength(1);

    const severityGroups = pillGroups.groups.filter(group => group.label === severityTitle);
    expect(severityGroups).toHaveLength(2);
    const severityNames = severityGroups.map(group => group.accessibilityLabel);
    const severityAnalysis = severityNames.filter(name => name?.includes(analysisSection));
    const severityRemediation = severityNames.filter(name => name?.includes(remediationSection));
    expect(severityAnalysis).toHaveLength(1);
    expect(severityRemediation).toHaveLength(1);

    // Label in name: each accessible name starts with the control's visible
    // title, so a composed name that dropped it cannot pass.
    for (const name of includeNames) {
      expect(name?.startsWith(includeTitle)).toBe(true);
    }
    for (const name of severityNames) {
      expect(name?.startsWith(severityTitle)).toBe(true);
    }

    const names = [...includeNames, ...severityNames];
    expect(new Set(names).size).toBe(4);
  });

  it('maps minimum-severity options from the shared order and persists both selections', async () => {
    config.data = enabledConfig({ autoAnalysisEnabled: true, autoRemediationEnabled: true });
    renderScreen();
    const groups = minSeverityGroups(i18n.t('securityAgent.automation.minimumSeverity'));
    const expected = minSeverityExpectedOptions(SECURITY_AUTOMATION_MIN_SEVERITIES);
    for (const group of groups) {
      expect(group.options).toEqual(expected);
    }
    const [analysis, remediation] = groups;
    act(() => {
      analysis.onChange('critical');
      remediation.onChange('medium');
    });
    await act(async () => {
      await saveButton.onSave?.();
    });
    const saved = { autoAnalysisMinSeverity: 'critical', autoRemediationMinSeverity: 'medium' };
    expect(save.mutateAsync).toHaveBeenCalledWith(expect.objectContaining(saved));
  });

  it('maps confidence-threshold options from the shared order and persists the selection', async () => {
    const labelKeys: Record<(typeof AUTO_DISMISS_CONFIDENCE_THRESHOLDS)[number], string> = {
      high: 'securityAgent.automation.confidenceHighOnly',
      medium: 'securityAgent.automation.confidenceMediumOrHigher',
      low: 'securityAgent.automation.confidenceAny',
    };
    config.data = enabledConfig({ autoDismissEnabled: true });
    renderScreen();

    const group = pillGroups.groups.find(
      pillGroup => pillGroup.label === i18n.t('securityAgent.automation.confidenceThreshold')
    );
    expect(group?.options).toEqual(
      AUTO_DISMISS_CONFIDENCE_THRESHOLDS.map(value => ({
        value,
        label: i18n.t(labelKeys[value]),
      }))
    );

    const next = AUTO_DISMISS_CONFIDENCE_THRESHOLDS[1];
    act(() => {
      group?.onChange(next);
    });
    await act(async () => {
      await saveButton.onSave?.();
    });
    expect(save.mutateAsync).toHaveBeenCalledWith(
      expect.objectContaining({ autoDismissConfidenceThreshold: next })
    );
  });

  it('titles each section switch briefly with its description as muted copy', () => {
    config.data = enabledConfig();
    renderScreen();

    const sectionNames = [
      'securityAgent.automation.autoAnalysis',
      'securityAgent.automation.autoRemediation',
      'securityAgent.automation.autoDismiss',
    ].map(key => i18n.t(key));
    const sections = [
      {
        title: i18n.t('securityAgent.automation.analyzeNewFindings'),
        description: i18n.t('securityAgent.automation.autoAnalysisDescription'),
      },
      {
        title: i18n.t('securityAgent.automation.openFixPrs'),
        description: i18n.t('securityAgent.automation.autoRemediationDescription'),
      },
      {
        title: i18n.t('securityAgent.automation.dismissNonExploitable'),
        description: i18n.t('securityAgent.automation.autoDismissDescription'),
      },
    ];

    // The rendered rows carry the proof, not the expected pairs: the screen
    // draws one row per section in section order, so a row that repeated or
    // swapped another section's title fails here.
    const rendered = toggleRows.rows.filter(row =>
      sections.some(section => section.title === row.title)
    );
    expect(rendered.map(row => row.title)).toEqual(sections.map(section => section.title));

    for (const [index, section] of sections.entries()) {
      const row = rendered[index];
      if (!row) {
        throw new Error(`section toggle row ${section.title} not found`);
      }

      // Each short title keeps its own description under it, so the three rows
      // cannot swap copy between sections.
      expect(row.subtitle).toBe(section.description);

      // The sentence adds only what the title and heading cannot: the heading
      // already says "Auto", so a subtitle that names the automatic behaviour
      // is the repeated copy this row was trimmed of.
      expect((row.subtitle ?? '').toLowerCase()).not.toMatch(/\bauto/);

      // A title names the setting, not the section it sits under.
      for (const sectionName of sectionNames) {
        expect(row.title).not.toContain(sectionName);
      }
      expect(row.title.endsWith('.')).toBe(false);

      // Label in name: the switch is named by the text the row shows.
      expect(row.accessibilityLabel).toBeUndefined();
    }
  });
  it('titles a failed first read with the screen and leaves the description to the variant', () => {
    config.data = null;
    config.isError = true;
    config.error = { data: { code: 'INTERNAL_SERVER_ERROR' } };
    renderScreen();

    const error = platformError.props;
    if (!error) {
      throw new Error('failed first read did not render the failure screen');
    }
    // The failed read is named once, in the error's own title. A message here
    // would repeat the same words above the variant's cause.
    expect(error.errorTitle).toBe(i18n.t('securityAgent.automation.couldNotLoad'));
    expect(error.message).toBeUndefined();
    expect(error.variant).toBe('server');
  });
});
