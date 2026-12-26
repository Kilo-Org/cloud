import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from '@jest/globals';

jest.mock('react-markdown', () =>
  process.getBuiltinModule('module').createRequire(__filename)('react-markdown')
);
jest.mock('remark-gfm', () =>
  process.getBuiltinModule('module').createRequire(__filename)('remark-gfm')
);
import type { SecurityFinding } from '@kilocode/db/schema';
import type { SecurityFindingWithRemediation } from '@/lib/security-agent/db/security-remediation';
import {
  AttemptRecord,
  getAnalysisPresentation,
  getEffectiveRemediationPrUrl,
  getRemediationPresentation,
  getVerifiedRemediationPrUrl,
} from './FindingDetailDialog';

Object.assign(globalThis, { React });

const validPrUrl = 'https://github.com/acme/repo/pull/123';

function attempt(overrides: Partial<Parameters<typeof AttemptRecord>[0]['attempt']> = {}) {
  return {
    id: 'attempt-1',
    status: 'pr_opened',
    origin: 'manual',
    attemptNumber: 1,
    requestedByUserId: 'user-1',
    remediationModelSlug: 'model-slug',
    branchName: 'security/fix-1',
    prUrl: validPrUrl,
    prNumber: 123,
    prDraft: false,
    failureCode: null,
    blockedReason: null,
    lastErrorRedacted: null,
    validationEvidence: null,
    riskNotes: null,
    draftReason: null,
    cancellationRequestedAt: null,
    queuedAt: '2026-06-01T00:00:00.000Z',
    launchedAt: null,
    completedAt: null,
    updatedAt: '2026-06-01T00:00:00.000Z',
    ...overrides,
  };
}

const summary = {
  prUrl: null,
  prNumber: null,
  prDraft: null,
  failureCode: null,
  blockedReason: null,
};

const finding = {} as SecurityFinding;

describe('getVerifiedRemediationPrUrl', () => {
  it('accepts canonical GitHub pull request URLs only for pr_opened outcomes', () => {
    expect(getVerifiedRemediationPrUrl('pr_opened', validPrUrl)).toBe(validPrUrl);
    expect(
      getVerifiedRemediationPrUrl('pr_opened', 'https://github.com/acme/new.repo-name/pull/42')
    ).toBe('https://github.com/acme/new.repo-name/pull/42');

    for (const status of [
      'blocked',
      'failed',
      'no_changes_needed',
      'cancelled',
      'queued',
      'launching',
      'running',
      null,
      undefined,
    ]) {
      expect(getVerifiedRemediationPrUrl(status, validPrUrl)).toBeNull();
    }
  });

  it('rejects dangerous schemes, untrusted origins, and malformed URLs', () => {
    for (const url of [
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
      'file:///etc/passwd',
      'http://github.com/acme/repo/pull/1',
      'https://github.com.evil.example/acme/repo/pull/1',
      'https://evilgithub.com/acme/repo/pull/1',
      'https://' + 'user' + ':pass' + '@github.com/acme/repo/pull/1',
      'https://github.com:8443/acme/repo/pull/1',
      'https://github.com/acme/repo/pull/1?foo=bar',
      'https://github.com/acme/repo/pull/1#fragment',
      'https://github.com/acme/repo/pull/0',
      'https://github.com/acme/repo/pull/01',
      'https://github.com/acme/repo/pull/abc',
      'https://github.com/acme/repo/pull/1/',
      'https://github.com/../repo/pull/1',
      'https://github.com/acme/../pull/1',
      'https://github.com/acme/repo/pull/1 trailing',
      'not a url',
    ]) {
      expect(getVerifiedRemediationPrUrl('pr_opened', url)).toBeNull();
    }
  });
});

describe('getEffectiveRemediationPrUrl', () => {
  it('requires the effective status to be pr_opened before exposing a URL', () => {
    expect(
      getEffectiveRemediationPrUrl(
        { status: 'pr_opened', prUrl: validPrUrl },
        { status: 'pr_opened', prUrl: validPrUrl }
      )
    ).toBe(validPrUrl);
    expect(
      getEffectiveRemediationPrUrl(
        { status: 'blocked', prUrl: validPrUrl },
        { status: 'blocked', prUrl: validPrUrl }
      )
    ).toBeNull();
    expect(
      getEffectiveRemediationPrUrl(
        { status: 'pr_opened', prUrl: validPrUrl },
        { status: 'failed', prUrl: validPrUrl }
      )
    ).toBeNull();
    expect(
      getEffectiveRemediationPrUrl({ status: 'pr_opened', prUrl: 'javascript:alert(1)' }, null)
    ).toBeNull();
  });
});

describe('AttemptRecord', () => {
  it('renders a safe external link for a verified pr_opened attempt', () => {
    const html = renderToStaticMarkup(React.createElement(AttemptRecord, { attempt: attempt() }));

    expect(html).toContain('href="https://github.com/acme/repo/pull/123"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
  });

  it('renders shared status, origin, and validation evidence labels', () => {
    const html = renderToStaticMarkup(
      React.createElement(AttemptRecord, {
        attempt: attempt({
          status: 'running',
          origin: 'auto_policy',
          validationEvidence: [{}],
        }),
      })
    );

    expect(html).toContain('In progress');
    expect(html).toContain('Automatic policy');
    expect(html).toContain('Validation check 1');
  });

  it('never renders an anchor for unverified or non-pr_opened prUrl values', () => {
    for (const current of [
      attempt({ status: 'blocked' }),
      attempt({ status: 'failed' }),
      attempt({ status: 'no_changes_needed' }),
      attempt({ status: 'cancelled' }),
      attempt({ status: 'running' }),
      attempt({ status: 'pr_opened', prUrl: 'javascript:alert(1)' }),
      attempt({ status: 'pr_opened', prUrl: 'https://github.com.evil.example/acme/repo/pull/1' }),
    ]) {
      const html = renderToStaticMarkup(React.createElement(AttemptRecord, { attempt: current }));

      expect(html).not.toContain('<a ');
      expect(html).not.toContain('javascript:');
      expect(html).not.toContain('github.com.evil.example');
    }
  });
});

describe('getAnalysisPresentation unavailable actions', () => {
  const closedFinding = {
    id: 'finding-1',
    status: 'fixed',
    severity: 'high',
    package_name: 'lodash',
    remediationSummary: null,
  } as unknown as SecurityFindingWithRemediation;
  const openFindingWithRemediationPr = {
    id: 'finding-1',
    status: 'open',
    severity: 'high',
    package_name: 'lodash',
    remediationSummary: { status: 'pr_opened', prUrl: validPrUrl },
  } as unknown as SecurityFindingWithRemediation;

  it('replaces retry copy when a closed finding failed analysis', () => {
    const presentation = getAnalysisPresentation({
      finding: closedFinding,
      analysis: null,
      analysisStatus: 'failed',
      analysisError: 'Analysis failed',
      isAwaitingAnalysisAdmission: false,
      canStartRemediation: false,
    });

    expect(presentation.action).toMatchObject({
      kind: 'none',
      label: 'Current status',
      title: 'Analysis cannot be retried',
    });
    expect(presentation.action.description).not.toContain('Retry');
  });

  it('routes failed analysis with an open remediation PR to the remediation tab', () => {
    const presentation = getAnalysisPresentation({
      finding: openFindingWithRemediationPr,
      analysis: null,
      analysisStatus: 'failed',
      analysisError: 'Analysis failed',
      isAwaitingAnalysisAdmission: false,
      canStartRemediation: false,
    });

    expect(presentation.action).toMatchObject({
      kind: 'view-remediation',
      buttonLabel: 'View remediation',
      title: 'Review the open remediation pull request',
    });
  });

  it('replaces analyze copy when a closed finding has no triage or analysis', () => {
    const presentation = getAnalysisPresentation({
      finding: closedFinding,
      analysis: null,
      analysisStatus: null,
      analysisError: null,
      isAwaitingAnalysisAdmission: false,
      canStartRemediation: false,
    });

    expect(presentation.action).toMatchObject({
      kind: 'none',
      label: 'Current status',
      title: 'Analysis is unavailable',
    });
    expect(JSON.stringify(presentation)).not.toContain('Analyze repository');
  });

  it('replaces analyze copy when triage exists but the finding is closed', () => {
    const presentation = getAnalysisPresentation({
      finding: closedFinding,
      analysis: {
        triage: {
          suggestedAction: 'manual_review',
          confidence: 'medium',
          needsSandboxReasoning: 'Needs repository evidence.',
        },
      } as unknown as NonNullable<SecurityFindingWithRemediation['analysis']>,
      analysisStatus: 'completed',
      analysisError: null,
      isAwaitingAnalysisAdmission: false,
      canStartRemediation: false,
    });

    expect(presentation.action).toMatchObject({
      kind: 'none',
      label: 'Current status',
      title: 'Analysis is unavailable',
    });
    expect(JSON.stringify(presentation)).not.toContain('Analyze repository');
  });
});

describe('getRemediationPresentation', () => {
  it('does not show existing-PR copy for a non-pr_opened status with a prUrl', () => {
    const presentation = getRemediationPresentation({
      status: 'blocked',
      finding,
      latestAttempt: attempt({ status: 'blocked', prUrl: validPrUrl }),
      summary: { ...summary, prUrl: validPrUrl },
      canStart: false,
      unavailableReason: null,
      unavailableCopy: null,
      isAwaitingStart: false,
    });
    const text = JSON.stringify(presentation);

    expect(text).not.toContain('Related pull request recorded');
    expect(text).not.toContain('Review the existing remediation');
  });
});
