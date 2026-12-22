import { describe, expect, it, jest } from '@jest/globals';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  SecurityFindingWithRemediation,
  SecurityRemediationCapability,
} from '@/lib/security-agent/db/security-remediation';
import {
  getAnalysisPresentation,
  getDeadlinePresentation,
  getFindingAnalysisState,
} from './security-finding-list-presentation';
import { SecurityFindingRow } from './SecurityFindingRow';

Object.assign(globalThis, { React });

jest.mock(
  'lucide-react',
  () =>
    new Proxy(
      {},
      {
        get: () => (props: Record<string, unknown>) => {
          const ReactActual = jest.requireActual('react') as typeof React;
          return ReactActual.createElement('span', { 'data-lucide-icon': 'true', ...props });
        },
      }
    )
);

jest.mock('@/components/ui/badge', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    Badge: ({ children, ...props }: { children?: React.ReactNode }) =>
      ReactActual.createElement('span', props, children),
  };
});

jest.mock('@/components/ui/button', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    Button: ({ children, asChild, ...props }: { children?: React.ReactNode; asChild?: boolean }) =>
      asChild
        ? ReactActual.createElement(ReactActual.Fragment, null, children)
        : ReactActual.createElement('button', props, children),
  };
});

const baseRemediationCapability: SecurityRemediationCapability = {
  canStart: false,
  startReason: 'analysis_required',
  canRetry: false,
  retryReason: 'retry_not_allowed',
  canCancel: false,
  cancelAttemptId: null,
};

const baseFinding = {
  id: 'finding-1',
  status: 'open',
  severity: 'high',
  title: 'Command Injection in lodash',
  analysis_status: null,
  analysis: null,
  analysis_error: null,
  fixed_at: null,
  ignored_reason: null,
  sla_due_at: null,
  updated_at: '2026-06-17T12:00:00.000Z',
  remediationSummary: null,
  remediationCapability: baseRemediationCapability,
} as SecurityFindingWithRemediation;

function findingWith(
  overrides: Partial<SecurityFindingWithRemediation>
): SecurityFindingWithRemediation {
  return { ...baseFinding, ...overrides };
}

describe('Security Finding list presentation', () => {
  it('preserves analysis outcome for a closed finding', () => {
    const finding = findingWith({
      status: 'fixed',
      analysis_status: 'completed',
      analysis: {
        sandboxAnalysis: {
          isExploitable: true,
          summary: 'Reachable vulnerable path found.',
        },
      } as SecurityFindingWithRemediation['analysis'],
    });

    expect(getAnalysisPresentation(finding)).toMatchObject({
      label: 'Exploitable',
      tone: 'destructive',
    });
  });

  it('uses a terse label when analysis finds no reachable path', () => {
    const finding = findingWith({
      analysis_status: 'completed',
      analysis: {
        sandboxAnalysis: {
          isExploitable: false,
          summary: 'No reachable vulnerable path found.',
        },
      } as SecurityFindingWithRemediation['analysis'],
    });

    expect(getAnalysisPresentation(finding)).toMatchObject({
      label: 'Unreachable',
      tone: 'success',
    });
  });

  it('uses shared review states for failed extraction and unknown exploitability', () => {
    const extractionFailed = findingWith({
      analysis_status: 'completed',
      analysis: {
        sandboxAnalysis: {
          extractionStatus: 'failed',
          isExploitable: false,
        },
      } as SecurityFindingWithRemediation['analysis'],
    });
    const unknownExploitability = findingWith({
      analysis_status: 'completed',
      analysis: {
        sandboxAnalysis: {
          extractionStatus: 'succeeded',
          isExploitable: 'unknown',
        },
      } as SecurityFindingWithRemediation['analysis'],
    });

    expect(
      getFindingAnalysisState(extractionFailed.analysis_status, extractionFailed.analysis)
    ).toBe('extraction-failed');
    expect(getAnalysisPresentation(extractionFailed)).toMatchObject({
      label: 'Needs review',
      tone: 'warning',
    });
    expect(
      getFindingAnalysisState(unknownExploitability.analysis_status, unknownExploitability.analysis)
    ).toBe('unknown');
    expect(getAnalysisPresentation(unknownExploitability)).toMatchObject({
      label: 'Needs review',
      tone: 'warning',
    });
  });

  it('formats open SLA deadlines with urgency labels', () => {
    const now = new Date('2026-06-17T12:00:00.000Z');

    expect(
      getDeadlinePresentation(findingWith({ sla_due_at: '2026-06-16T12:00:00.000Z' }), now)
    ).toMatchObject({
      label: '1 day overdue',
      detail: 'Due Jun 16, 2026',
      tone: 'destructive',
    });
    expect(
      getDeadlinePresentation(findingWith({ sla_due_at: '2026-06-17T10:00:00.000Z' }), now)
    ).toMatchObject({
      label: 'Overdue',
      detail: 'Due Jun 17, 2026',
      tone: 'destructive',
    });
    expect(
      getDeadlinePresentation(findingWith({ sla_due_at: '2026-06-18T12:00:00.000Z' }), now)
    ).toMatchObject({
      label: 'Due tomorrow',
      detail: 'Due Jun 18, 2026',
      tone: 'warning',
    });
  });

  it('shows whether a fixed finding met its recorded deadline', () => {
    const presentation = getDeadlinePresentation(
      findingWith({
        status: 'fixed',
        sla_due_at: '2026-06-18T12:00:00.000Z',
        fixed_at: '2026-06-17T12:00:00.000Z',
      })
    );

    expect(presentation).toMatchObject({
      label: 'Fixed before deadline',
      detail: 'Fixed Jun 17, 2026',
      tone: 'success',
    });
  });
});

describe('SecurityFindingRow remediation PR link', () => {
  const rowFinding = (overrides: Partial<SecurityFindingWithRemediation>) =>
    findingWith({
      remediationSummary: {
        id: 'remediation-1',
        status: 'pr_opened',
        latestAttemptId: 'attempt-1',
        prUrl: 'https://github.com/kilo/repo/pull/1',
        prNumber: 1,
        prDraft: false,
        prHeadBranch: 'fix/security',
        prBaseBranch: 'main',
        failureCode: null,
        blockedReason: null,
        outcomeSummary: 'PR opened',
        completedAt: '2026-01-01T00:01:00.000Z',
        updatedAt: '2026-01-01T00:01:00.000Z',
        latestAttempt: null,
      },
      ...overrides,
    });

  it('renders a safe GitHub pull request URL', () => {
    const html = renderToStaticMarkup(
      React.createElement(SecurityFindingRow, { finding: rowFinding({}), onClick: () => {} })
    );

    expect(html).toContain('href="https://github.com/kilo/repo/pull/1"');
  });

  it.each([
    ['javascript URL', 'javascript:alert(1)', 'pr_opened'],
    ['http URL', 'http://github.com/kilo/repo/pull/1', 'pr_opened'],
    ['foreign origin', 'https://evil.example/kilo/repo/pull/1', 'pr_opened'],
    ['non-pr_opened status', 'https://github.com/kilo/repo/pull/1', 'failed'],
  ])('does not render a PR link for %s', (_label, prUrl, status) => {
    const finding = rowFinding({
      remediationSummary: {
        ...rowFinding({}).remediationSummary!,
        status,
        prUrl,
      },
    });
    const html = renderToStaticMarkup(
      React.createElement(SecurityFindingRow, { finding, onClick: () => {} })
    );

    expect(html).not.toContain('View PR');
    expect(html).not.toContain(String(prUrl));
  });
});
