import { describe, expect, it } from 'vitest';
import { i18n } from '@/i18n';

import {
  councilDecisionLabel,
  councilVoteLabel,
  findingsEmptyCopyKey,
  flattenCouncilFindings,
  gateThresholdLabel,
  reviewCancellationCopy,
  reviewFailureCopy,
  selectRetryAction,
  severityLabelKey,
} from './review-detail-helpers';

type Finding = { path: string; severity: string };

function specialist(findings: Finding[]) {
  return { findings };
}

describe('flattenCouncilFindings', () => {
  it.each([null, undefined])('returns no findings for a %s council result', result => {
    expect(flattenCouncilFindings<Finding>(result)).toEqual([]);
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
    // The action-required description ends with its own instruction, so the
    // caller must not print a second one under it.
    expect(reviewFailureCopy(i18n.t, 'Internal diagnostic', reason)).toEqual({
      message: i18n.t(`codeReviewer.actionRequired.${copyKey}.description`),
      namesRecovery: true,
    });
  });

  it.each([null, 'upstream_error', 'future-reason'])(
    'does not expose unknown diagnostics for %s',
    reason => {
      // The generic failure statement promises nothing, so the caller owns the
      // recovery control and this copy never asks for a retry.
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

describe('severityLabelKey', () => {
  it.each([
    ['critical', 'common.critical'],
    ['warning', 'codeReviewer.gateThreshold.warning'],
    ['suggestion', 'agentChat.suggestion.title'],
    ['nitpick', 'codeReviewer.reviewDetail.severityNitpick'],
  ] as const)('names the copy of %s', (severity, key) => {
    expect(i18n.t(severityLabelKey(severity))).toBe(i18n.t(key));
  });

  it.each(['future-tier', 'constructor', ''])('falls back for an unknown %s', severity => {
    expect(i18n.t(severityLabelKey(severity))).toBe(i18n.t('common.unknown'));
  });
});

describe('selectRetryAction', () => {
  const enabled = { isEnabled: true, actionRequired: null };
  const action = (over: Partial<Parameters<typeof selectRetryAction>[0]>) =>
    selectRetryAction({ hasManualConfig: false, configPending: false, config: undefined, ...over });

  it('keeps Retry for a manual review whatever the config says', () => {
    expect(
      action({
        hasManualConfig: true,
        config: { isEnabled: false, actionRequired: { reason: 'byok_invalid_key' } },
      })
    ).toBe('retry');
  });

  it('shows nothing while the config loads', () => {
    expect(action({ configPending: true })).toBeNull();
  });

  it('keeps Retry when the config is unknown', () => {
    expect(action({})).toBe('retry');
  });

  it('keeps Retry when Code Reviewer is on and needs no attention', () => {
    expect(action({ config: enabled })).toBe('retry');
  });

  it('links to the settings when Code Reviewer is off', () => {
    expect(action({ config: { isEnabled: false, actionRequired: null } })).toBe('fix-settings');
  });

  it('links to the settings when the configuration needs attention', () => {
    expect(action({ config: { ...enabled, actionRequired: { reason: 'byok_invalid_key' } } })).toBe(
      'fix-settings'
    );
  });
});

describe('reviewCancellationCopy', () => {
  const copy = (over: {
    status: string;
    errorMessage: string | null;
    terminalReason?: string | null;
    platformLabel?: string;
  }) => reviewCancellationCopy(i18n.t, { platformLabel: 'GitHub', ...over });

  it('leaves reviews that did not end cancelled or interrupted alone', () => {
    expect(
      copy({ status: 'completed', errorMessage: 'Superseded by new push', terminalReason: null })
    ).toBeNull();
  });

  it('shows nothing when there is no stored message to explain', () => {
    expect(copy({ status: 'cancelled', errorMessage: null })).toBeNull();
  });

  it('explains a review replaced by a newer commit, by reason or by message', () => {
    const expected = {
      message: i18n.t('codeReviewer.reviewDetail.cancelReasonSuperseded'),
      // A replacement states the outcome and no way forward of its own, so the
      // caller still owns the sentence that explains the recovery control.
      namesRecovery: false,
    };
    expect(copy({ status: 'cancelled', errorMessage: 'Superseded by new push' })).toEqual(expected);
    expect(
      copy({
        status: 'cancelled',
        errorMessage: 'Superseded by duplicate merge-commit continuation',
      })
    ).toEqual(expected);
    expect(
      copy({ status: 'cancelled', errorMessage: 'worker stopped', terminalReason: 'superseded' })
    ).toEqual(expected);
  });

  it('names the disconnected platform in the recovery step', () => {
    expect(
      copy({
        status: 'cancelled',
        errorMessage: 'Platform integration disconnected',
        platformLabel: 'GitLab',
      })
    ).toEqual({
      message: i18n.t('codeReviewer.reviewDetail.cancelReasonIntegrationDisconnected', {
        platform: 'GitLab',
      }),
      // The sentence ends by saying to reconnect and re-run, so the card must not
      // print a second instruction under it.
      namesRecovery: true,
    });
  });

  it('explains both Bitbucket cancellation causes', () => {
    expect(copy({ status: 'cancelled', errorMessage: 'Bitbucket Code Reviewer disabled' })).toEqual(
      {
        message: i18n.t('codeReviewer.reviewDetail.cancelReasonBitbucketReviewerDisabled'),
        // Ending with "Enable it again, then re-run the review." makes this the
        // second sentence that carries its own instruction.
        namesRecovery: true,
      }
    );
    expect(
      copy({
        status: 'cancelled',
        errorMessage: 'Bitbucket pull request state superseded this review',
      })
    ).toEqual({
      message: i18n.t('codeReviewer.reviewDetail.cancelReasonBitbucketPullRequestChanged'),
      namesRecovery: false,
    });
  });

  it('shows a plain cancellation for merged, closed, or no-longer-open pull requests', () => {
    const expected = {
      message: i18n.t('codeReviewer.reviewDetail.cancelReasonCancelled'),
      namesRecovery: false,
    };
    expect(copy({ status: 'cancelled', errorMessage: 'Pull request was merged' })).toEqual(
      expected
    );
    expect(
      copy({
        status: 'cancelled',
        errorMessage: 'Pull request was closed',
        terminalReason: 'pull_request_closed',
      })
    ).toEqual(expected);
    expect(
      copy({
        status: 'cancelled',
        errorMessage: 'Pull request is no longer open',
        terminalReason: 'superseded',
      })
    ).toEqual(expected);
  });

  it('falls back to the outcome for a cause the row cannot tell apart', () => {
    expect(copy({ status: 'cancelled', errorMessage: 'Cancelled by user' })).toEqual({
      message: i18n.t('codeReviewer.reviewDetail.cancelReasonCancelled'),
      // "This review was cancelled." names no next step either.
      namesRecovery: false,
    });
    expect(copy({ status: 'interrupted', errorMessage: 'container restarted' })).toEqual({
      message: i18n.t('codeReviewer.reviewDetail.cancelReasonInterrupted'),
      namesRecovery: false,
    });
  });

  it('reads an interrupt persisted as cancelled by its reason', () => {
    expect(
      copy({
        status: 'cancelled',
        errorMessage: 'container restarted',
        terminalReason: 'interrupted',
      })
    ).toEqual({
      message: i18n.t('codeReviewer.reviewDetail.cancelReasonInterrupted'),
      namesRecovery: false,
    });
  });
});

describe('findingsEmptyCopyKey', () => {
  it.each(['queued', 'pending', 'running'])(
    'reports an unfinished review as still in progress (%s)',
    status => {
      // A review that has not ended has no result to report, so the section may
      // never read as a clean "no findings" outcome.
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
    // The badge and the reason card state the failure, so this line only says
    // that the section has nothing to show and its results are unavailable.
    expect(line).not.toBe(i18n.t('codeReviewer.reviewDetail.reviewFailed'));
    expect(line).not.toMatch(/fail/i);
    // "No findings" is the result of a review that finished clean, so a failed
    // review may never read as one.
    expect(line).not.toBe(i18n.t('codeReviewer.reviewDetail.noFindings'));
  });

  it('reports an ended review with no findings as a result', () => {
    expect(findingsEmptyCopyKey('completed')).toBe('codeReviewer.reviewDetail.noFindings');
    // A status the catalog does not know yet still ended, so a clean result is
    // the only claim left to make.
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
