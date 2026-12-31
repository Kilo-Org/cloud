import { describe, expect, it } from 'vitest';
import { COUNCIL_FINDING_SEVERITIES } from '@kilocode/app-shared/code-review';
import { i18n } from '@/i18n';

import {
  councilDecisionLabel,
  councilVoteLabel,
  findingsEmptyCopyKey,
  flattenCouncilFindings,
  gateThresholdLabel,
  isRejectedGitLabCredentialError,
  reviewFailureCopy,
  selectRetryAction,
  severityLabelKey,
  severityMeta,
} from './review-detail-helpers';

type Finding = { path: string; severity: string };

function specialist(findings: Finding[]) {
  return { findings };
}

describe('flattenCouncilFindings', () => {
  it('returns no findings for a null council result', () => {
    expect(flattenCouncilFindings<Finding>(null)).toEqual([]);
  });

  it('returns no findings for an undefined council result', () => {
    expect(flattenCouncilFindings<Finding>(undefined)).toEqual([]);
  });

  it('returns no findings when every specialist has zero findings', () => {
    expect(
      flattenCouncilFindings<Finding>({ specialists: [specialist([]), specialist([])] })
    ).toEqual([]);
  });

  it('flattens findings across specialists in order', () => {
    const result = flattenCouncilFindings<Finding>({
      specialists: [
        specialist([
          { path: 'a.ts', severity: 'critical' },
          { path: 'b.ts', severity: 'warning' },
        ]),
        specialist([{ path: 'c.ts', severity: 'nitpick' }]),
      ],
    });
    expect(result.map(f => f.path)).toEqual(['a.ts', 'b.ts', 'c.ts']);
  });
});

describe('councilDecisionLabel', () => {
  it('labels pass and block', () => {
    expect(councilDecisionLabel('pass')).toBe('Pass');
    expect(councilDecisionLabel('block')).toBe('Block');
  });

  it('labels a null decision (advisory) as no decision', () => {
    expect(councilDecisionLabel(null)).toBe('No decision');
    expect(councilDecisionLabel(undefined)).toBe('No decision');
  });
});

describe('councilVoteLabel', () => {
  it('labels pass and block', () => {
    expect(councilVoteLabel('pass')).toBe('Pass');
    expect(councilVoteLabel('block')).toBe('Block');
  });

  it('labels a null vote as no result', () => {
    expect(councilVoteLabel(null)).toBe('No result');
    expect(councilVoteLabel(undefined)).toBe('No result');
  });
});

describe('reviewFailureCopy', () => {
  it.each([
    ['github_installation_required', 'githubInstallationRequired'],
    ['github_ip_allow_list', 'githubIpAllowList'],
    ['gitlab_project_access_required', 'gitlabProjectAccessRequired'],
    ['byok_invalid_key', 'byokInvalidKey'],
    ['selected_model_unavailable', 'selectedModelUnavailable'],
    ['repeated_repository_clone_timeout', 'repeatedRepositoryCloneTimeout'],
  ] as const)('uses localized action-required copy for %s', (reason, copyKey) => {
    expect(reviewFailureCopy(i18n.t, 'Internal diagnostic', reason)).toEqual({
      message: i18n.t(`codeReviewer.actionRequired.${copyKey}.description`),
      namesRecovery: true,
    });
  });

  it.each([null, 'upstream_error', 'future-reason'])(
    'does not expose unknown diagnostics for %s',
    reason => {
      expect(reviewFailureCopy(i18n.t, 'Internal diagnostic', reason)).toEqual({
        message: i18n.t('codeReviewer.reviewDetail.reviewFailed'),
        namesRecovery: false,
      });
    }
  );

  it('reports the generic failure copy for a review with no persisted message', () => {
    expect(reviewFailureCopy(i18n.t, null, null)).toEqual({
      message: i18n.t('codeReviewer.reviewDetail.reviewFailed'),
      namesRecovery: false,
    });
  });

  it.each([
    'GitLab rejected the connected credential while preparing this review of org/repo. Reconnect the GitLab integration, then retry.',
    'Dispatch failed: GitLab rejected the connected credential while preparing this review of org/repo. Reconnect the GitLab integration, then retry.',
  ])('recognizes a rejected GitLab credential message: %s', message => {
    expect(isRejectedGitLabCredentialError(message)).toBe(true);
    expect(reviewFailureCopy(i18n.t, message, 'upstream_error')).toEqual({
      message: i18n.t('codeReviewer.reviewDetail.gitlabCredentialRejected'),
      namesRecovery: true,
    });
  });

  it.each([
    null,
    undefined,
    '',
    'GitLab rejected the connected credential while preparing this review of . Reconnect the GitLab integration, then retry.',
    'Dispatch failed: GitLab rejected the connected credential while preparing this review of . Reconnect the GitLab integration, then retry.',
    'GitLab rejected the connected credential while preparing this review of    . Reconnect the GitLab integration, then retry.',
    'Dispatch failed: GitLab rejected the connected credential while preparing this review of    . Reconnect the GitLab integration, then retry.',
    'GitLab rejected the connected credential while preparing this review of org/repo.',
    'Dispatch failed: some other error',
  ])('does not recognize an unrelated message: %s', message => {
    expect(isRejectedGitLabCredentialError(message)).toBe(false);
  });

  it('localizes the known service-unreachable dispatch message', () => {
    expect(
      reviewFailureCopy(
        i18n.t,
        'Dispatch failed: could not reach the code review service. ' +
          'It may be offline — retry the review once it is running.',
        'upstream_error'
      )
    ).toEqual({
      message: i18n.t('codeReviewer.reviewDetail.serviceUnavailable'),
      namesRecovery: true,
    });
  });
});

describe('gateThresholdLabel', () => {
  it.each(['off', 'all', 'critical', 'warning'] as const)('localizes %s', threshold => {
    expect(gateThresholdLabel(threshold)).toBe(i18n.t(`codeReviewer.gate.${threshold}`));
  });

  it.each(['future-threshold', 'constructor', ''])('labels unknown %s', threshold => {
    expect(gateThresholdLabel(threshold)).toBe(i18n.t('common.unknown'));
  });
});

describe('severityMeta', () => {
  const expected = {
    critical: { labelKey: 'common.critical', className: 'text-destructive' },
    warning: { labelKey: 'codeReviewer.gateThreshold.warning', className: 'text-warn' },
    suggestion: { labelKey: 'agentChat.suggestion.title', className: 'text-info' },
    nitpick: {
      labelKey: 'codeReviewer.reviewDetail.severityNitpick',
      className: 'text-muted-foreground',
    },
  } as const;

  it('covers every canonical severity', () => {
    expect([...COUNCIL_FINDING_SEVERITIES].sort()).toEqual(Object.keys(expected).sort());
    for (const severity of COUNCIL_FINDING_SEVERITIES) {
      expect(severityMeta(severity)).toEqual(expected[severity]);
      expect(severityLabelKey(severity)).toBe(expected[severity].labelKey);
    }
  });

  it.each(['future-tier', 'constructor', ''])('falls back for an unknown %s', severity => {
    expect(severityMeta(severity)).toEqual({
      labelKey: 'common.unknown',
      className: 'text-muted-foreground',
    });
    expect(i18n.t(severityLabelKey(severity))).toBe(i18n.t('common.unknown'));
  });
});

describe('selectRetryAction', () => {
  const enabled = { isEnabled: true, actionRequired: null };

  it('keeps Retry for a manual review whatever the config says', () => {
    expect(
      selectRetryAction({
        hasManualConfig: true,
        configPending: false,
        config: { isEnabled: false, actionRequired: { reason: 'byok_invalid_key' } },
      })
    ).toBe('retry');
  });

  it('shows nothing while the config loads', () => {
    expect(
      selectRetryAction({ hasManualConfig: false, configPending: true, config: undefined })
    ).toBeNull();
  });

  it('keeps Retry when the config is unknown', () => {
    expect(
      selectRetryAction({ hasManualConfig: false, configPending: false, config: undefined })
    ).toBe('retry');
  });

  it('keeps Retry when Code Reviewer is on and needs no attention', () => {
    expect(
      selectRetryAction({ hasManualConfig: false, configPending: false, config: enabled })
    ).toBe('retry');
  });

  it('links to the settings when Code Reviewer is off', () => {
    expect(
      selectRetryAction({
        hasManualConfig: false,
        configPending: false,
        config: { isEnabled: false, actionRequired: null },
      })
    ).toBe('fix-settings');
  });

  it('links to the settings when the configuration needs attention', () => {
    expect(
      selectRetryAction({
        hasManualConfig: false,
        configPending: false,
        config: { ...enabled, actionRequired: { reason: 'byok_invalid_key' } },
      })
    ).toBe('fix-settings');
  });
});

describe('findingsEmptyCopyKey', () => {
  it.each(['queued', 'pending', 'running'])(
    'reports an unfinished review as still in progress (%s)',
    status => {
      expect(findingsEmptyCopyKey(status)).toBe('codeReviewer.reviewDetail.findingsInProgress');
    }
  );

  it.each(['cancelled', 'interrupted'])('reports an early ending (%s)', status => {
    expect(findingsEmptyCopyKey(status)).toBe(
      'codeReviewer.reviewDetail.findingsEndedWithoutResults'
    );
  });

  it('says the results are unavailable without repeating the failure', () => {
    expect(findingsEmptyCopyKey('failed')).toBe('codeReviewer.reviewDetail.findingsUnavailable');
    const line = i18n.t('codeReviewer.reviewDetail.findingsUnavailable');
    expect(line).not.toBe(i18n.t('codeReviewer.reviewDetail.reviewFailed'));
    expect(line).not.toMatch(/fail/i);
    expect(line).not.toBe(i18n.t('codeReviewer.reviewDetail.noFindings'));
  });

  it('reports an ended review with no findings as a result', () => {
    expect(findingsEmptyCopyKey('completed')).toBe('codeReviewer.reviewDetail.noFindings');
    expect(findingsEmptyCopyKey('something-new')).toBe('codeReviewer.reviewDetail.noFindings');
  });

  it('names a catalog key the active locale actually translates', () => {
    const key = findingsEmptyCopyKey('running');
    expect(i18n.t(key)).not.toBe(key);
    expect(i18n.t('codeReviewer.reviewDetail.findingsEndedWithoutResults')).not.toBe(
      'codeReviewer.reviewDetail.findingsEndedWithoutResults'
    );
  });
});
