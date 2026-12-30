// Audit-report evidence contract: an expanded finding shows the reason and the
// confidence its events recorded, and every summary figure is one accessible
// element whose label reads the count with what it counts.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  findByType,
  type I,
  makeAuditEvent,
  makeAuditFinding,
  makeFindingEventsPage,
  makeReport,
  renderScreen,
  resetQueryMocks,
  setEventsState,
  setQueryState,
  unmountScreens,
} from './audit-report-screen.test-helpers';
import { act } from '@/test/renderer';

const FINDING_EVENTS = [
  makeAuditEvent(),
  makeAuditEvent({
    id: 'e2',
    action: 'security.finding.analysis_completed',
    label: 'Analysis completed',
    afterState: { analysis_status: 'completed', confidence: 'medium' },
  }),
  makeAuditEvent({
    id: 'e3',
    action: 'security.finding.auto_dismissed',
    label: 'Auto dismissed',
    afterState: { status: 'ignored', reason_code: 'not_used' },
    metadata: { reason_code: 'not_used', confidence: 'high' },
  }),
  makeAuditEvent({
    id: 'e4',
    action: 'security.finding.status_change',
    label: 'Status changed',
    beforeState: { status: 'open' },
    afterState: { status: 'fixed' },
  }),
  makeAuditEvent({
    id: 'e5',
    action: 'security.finding.severity_changed',
    label: 'Severity changed',
    beforeState: { severity: 'critical' },
    afterState: { severity: 'high' },
  }),
];

const FINDING = makeAuditFinding({
  title: 'Prototype pollution in minimist',
  severity: 'critical',
  status: 'ignored',
  packageName: 'minimist',
});

const EVIDENCE_SUMMARY = {
  findingCount: 1,
  activityCount: 26,
  bySeverity: { critical: 2, high: 4, medium: 4, low: 2 },
  byAction: {},
};

function evidenceReport(overrides: Record<string, unknown> = {}) {
  return makeReport({ summary: EVIDENCE_SUMMARY, findings: [FINDING], ...overrides });
}

function textStrings(root: I): string[] {
  return findByType(root, 'Text')
    .map(node => node.props.children)
    .filter((child): child is string => typeof child === 'string');
}

function summaryLabels(root: I): (string | undefined)[] {
  return findByType(root, 'View')
    .filter(node => node.props.accessible === true)
    .map(node => node.props.accessibilityLabel);
}

function expandFinding(root: I, title: string): void {
  const section = findByType(root, 'CollapsibleSection').find(node => node.props.title === title);
  const toggle = section?.props.onToggle as (() => void) | undefined;
  if (!toggle) {
    throw new Error(`no finding section titled ${title}`);
  }
  act(() => {
    toggle();
  });
}

beforeEach(() => {
  resetQueryMocks();
  setQueryState({ data: { status: 'ok', summary: evidenceReport() } });
  setEventsState({ pages: [makeFindingEventsPage(FINDING_EVENTS)] });
});

afterEach(unmountScreens);

describe('AuditReportScreen evidence', () => {
  it('shows the reason and the confidence an auto-dismissal recorded', () => {
    const root = renderScreen('personal');
    expandFinding(root.root, FINDING.title);
    const strings = textStrings(root.root);

    expect(strings).toContain('Reason: Vulnerable code is not used');
    expect(strings).toContain('Confidence: High');
  });

  it('shows the confidence a finished analysis recorded', () => {
    const root = renderScreen('personal');
    expandFinding(root.root, FINDING.title);

    expect(textStrings(root.root)).toContain('Confidence: Medium');
  });

  it('shows the previous and new value of a status and a severity change', () => {
    const root = renderScreen('personal');
    expandFinding(root.root, FINDING.title);
    const strings = textStrings(root.root);

    expect(strings).toContain('Status: Open → Fixed');
    expect(strings).toContain('Severity: Critical → High');
  });

  it('reads each summary figure as one element with its count and label', () => {
    const root = renderScreen('personal');

    expect(summaryLabels(root.root)).toEqual([
      '1 finding',
      '26 events',
      '2 Critical',
      '4 High',
      '4 Medium',
      '2 Low',
    ]);
  });

  it('uses the plural form for a count above one', () => {
    setQueryState({
      data: {
        status: 'ok',
        summary: evidenceReport({
          summary: {
            findingCount: 12,
            activityCount: 1,
            bySeverity: { critical: 0, high: 0, medium: 0, low: 0 },
            byAction: {},
          },
        }),
      },
    });
    const root = renderScreen('personal');

    expect(summaryLabels(root.root).slice(0, 2)).toEqual(['12 findings', '1 event']);
  });
});
