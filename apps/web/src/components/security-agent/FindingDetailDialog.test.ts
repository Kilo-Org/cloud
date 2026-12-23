import { beforeAll, describe, expect, it, jest } from '@jest/globals';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  AttemptRecord as AttemptRecordType,
  getRemediationPresentation as getRemediationPresentationType,
  getRemediationSummaryPresentation as getRemediationSummaryPresentationType,
} from './FindingDetailDialog';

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

function mockMakePassthroughModule(names: string[]) {
  const ReactActual = jest.requireActual('react') as typeof React;
  const passthrough = ({ children }: { children?: React.ReactNode }) =>
    ReactActual.createElement(ReactActual.Fragment, null, children);
  return Object.fromEntries(names.map(name => [name, passthrough]));
}

jest.mock('@/components/ui/accordion', () =>
  mockMakePassthroughModule(['Accordion', 'AccordionContent', 'AccordionItem', 'AccordionTrigger'])
);
jest.mock('@/components/ui/alert-dialog', () =>
  mockMakePassthroughModule([
    'AlertDialog',
    'AlertDialogAction',
    'AlertDialogCancel',
    'AlertDialogContent',
    'AlertDialogDescription',
    'AlertDialogFooter',
    'AlertDialogHeader',
    'AlertDialogTitle',
    'AlertDialogTrigger',
  ])
);
jest.mock('@/components/ui/dialog', () =>
  mockMakePassthroughModule([
    'Dialog',
    'DialogContent',
    'DialogClose',
    'DialogDescription',
    'DialogTitle',
  ])
);
jest.mock('@/components/ui/tabs', () =>
  mockMakePassthroughModule(['Tabs', 'TabsContent', 'TabsList', 'TabsTrigger'])
);
jest.mock('next/link', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    __esModule: true,
    default: ({ children, ...props }: { children?: React.ReactNode }) =>
      ReactActual.createElement('a', props, children),
  };
});
jest.mock('@tanstack/react-query', () => ({
  useQuery: () => ({ data: undefined }),
}));
jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({}),
}));
jest.mock('./MarkdownProse', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    MarkdownProse: ({ children }: { children?: React.ReactNode }) =>
      ReactActual.createElement('div', null, children),
  };
});
jest.mock('./SecurityAgentContext', () => ({
  useSecurityAgent: () => ({
    handleStartAnalysis: jest.fn(),
    handleStartRemediation: jest.fn(),
    handleRetryRemediation: jest.fn(),
    handleCancelRemediation: jest.fn(),
    trackUiInteraction: jest.fn(),
    startingAnalysisIds: new Set(),
    startingRemediationIds: new Set(),
    cancellingRemediationAttemptIds: new Set(),
  }),
}));

let AttemptRecord: typeof AttemptRecordType;
let getRemediationPresentation: typeof getRemediationPresentationType;
let getRemediationSummaryPresentation: typeof getRemediationSummaryPresentationType;

beforeAll(async () => {
  ({ AttemptRecord, getRemediationPresentation, getRemediationSummaryPresentation } =
    await import('./FindingDetailDialog'));
});

function makeAttempt(overrides: Record<string, unknown> = {}) {
  return {
    id: 'attempt-1',
    status: 'pr_opened',
    origin: 'auto_policy',
    attemptNumber: 1,
    requestedByUserId: null,
    remediationModelSlug: 'model-1',
    branchName: 'security-remediation/test-1',
    prUrl: 'https://github.com/kilo/repo/pull/123',
    prNumber: 123,
    prDraft: false,
    failureCode: null,
    blockedReason: null,
    lastErrorRedacted: null,
    validationEvidence: null,
    riskNotes: null,
    draftReason: null,
    cancellationRequestedAt: null,
    queuedAt: '2026-01-01T00:00:00.000Z',
    launchedAt: '2026-01-01T00:01:00.000Z',
    completedAt: '2026-01-01T00:02:00.000Z',
    updatedAt: '2026-01-01T00:02:00.000Z',
    ...overrides,
  };
}

function renderAttempt(overrides: Record<string, unknown>) {
  return renderToStaticMarkup(
    React.createElement(AttemptRecord, { attempt: makeAttempt(overrides) as never })
  );
}

describe('AttemptRecord remediation PR link', () => {
  it('renders a GitHub pull request URL for pr_opened attempts', () => {
    const html = renderAttempt({});

    expect(html).toContain('href="https://github.com/kilo/repo/pull/123"');
  });

  it('renders the pull request number and draft copy for a valid URL', () => {
    const html = renderAttempt({ prNumber: 456, prDraft: true });

    expect(html).toContain('href="https://github.com/kilo/repo/pull/123"');
    expect(html).toContain('Open draft pull request #456');
  });

  it.each([
    ['javascript URL', 'javascript:alert(1)', 'pr_opened'],
    ['data URL', 'data:text/html,<script>alert(1)</script>', 'pr_opened'],
    ['http URL', 'http://github.com/kilo/repo/pull/123', 'pr_opened'],
    ['different host', 'https://example.test/kilo/repo/pull/123', 'pr_opened'],
    ['non-PR path', 'https://github.com/kilo/repo/issues/123', 'pr_opened'],
    ['query string', 'https://github.com/kilo/repo/pull/123?x=1', 'pr_opened'],
    ['fragment', 'https://github.com/kilo/repo/pull/123#frag', 'pr_opened'],
    ['percent-encoded segment', 'https://github.com/a%2Fb/c/pull/1', 'pr_opened'],
    ['failed status with PR URL', 'https://github.com/kilo/repo/pull/123', 'failed'],
    ['blocked status with PR URL', 'https://github.com/kilo/repo/pull/123', 'blocked'],
    [
      'no_changes_needed status with PR URL',
      'https://github.com/kilo/repo/pull/123',
      'no_changes_needed',
    ],
    ['cancelled status with PR URL', 'https://github.com/kilo/repo/pull/123', 'cancelled'],
  ])('does not render a pull request anchor for %s', (_label, prUrl, status) => {
    const html = renderAttempt({ status, prUrl });

    expect(html).not.toContain('<a ');
    expect(html).not.toContain('href=');
    expect(html).not.toContain(String(prUrl));
  });

  it('does not render pull request number or draft copy for a rejected URL', () => {
    const html = renderAttempt({
      prUrl: 'https://github.com/kilo/repo/pull/123?x=1',
      prNumber: 123,
      prDraft: true,
    });

    expect(html).not.toContain('href=');
    expect(html).not.toContain('#123');
    expect(html).not.toContain('draft pull request');
  });
});

describe('getRemediationSummaryPresentation', () => {
  it('omits pull request metadata when the URL is rejected', () => {
    expect(
      getRemediationSummaryPresentation({
        status: 'pr_opened',
        summary: {
          prUrl: 'https://github.com/kilo/repo/pull/123?x=1',
          prNumber: 123,
          prDraft: true,
          failureCode: 'failed',
          blockedReason: null,
        },
      })
    ).toEqual({
      prUrl: null,
      prNumber: null,
      prDraft: null,
      failureCode: 'failed',
      blockedReason: null,
    });
  });

  it('keeps pull request metadata for a valid URL', () => {
    expect(
      getRemediationSummaryPresentation({
        status: 'pr_opened',
        summary: {
          prUrl: 'https://github.com/kilo/repo/pull/123/',
          prNumber: 123,
          prDraft: true,
          failureCode: null,
          blockedReason: 'manual review',
        },
      })
    ).toEqual({
      prUrl: 'https://github.com/kilo/repo/pull/123',
      prNumber: 123,
      prDraft: true,
      failureCode: null,
      blockedReason: 'manual review',
    });
  });
});

function presentationText(presentation: ReturnType<typeof getRemediationPresentation>): string {
  return [
    presentation.hero.title,
    presentation.hero.description,
    presentation.action.title,
    presentation.action.description,
    ...presentation.summary.map(item => `${item.label} ${item.value} ${item.detail}`),
    ...presentation.steps.map(step => `${step.title} ${step.detail}`),
  ].join('\n');
}

describe('getRemediationPresentation for rejected PR URLs', () => {
  const summary = {
    prUrl: 'https://github.com/kilo/repo/pull/123?x=1',
    prNumber: 123,
    prDraft: true,
    failureCode: null,
    blockedReason: null,
  };

  it('omits pull request number, draft copy, and recorded URL claims', () => {
    const text = presentationText(
      getRemediationPresentation({
        status: 'pr_opened',
        finding: { package_name: 'lodash' } as never,
        latestAttempt: null,
        summary,
        canStart: false,
        unavailableReason: null,
        unavailableCopy: null,
        isAwaitingStart: false,
      })
    );

    expect(text).not.toContain('#123');
    expect(text).not.toContain('Draft');
    expect(text).not.toContain('A pull request URL is recorded');
  });

  it('keeps pull request number and draft copy when the URL is valid', () => {
    const text = presentationText(
      getRemediationPresentation({
        status: 'pr_opened',
        finding: { package_name: 'lodash' } as never,
        latestAttempt: null,
        summary: { ...summary, prUrl: 'https://github.com/kilo/repo/pull/123' },
        canStart: false,
        unavailableReason: null,
        unavailableCopy: null,
        isAwaitingStart: false,
      })
    );

    expect(text).toContain('#123');
    expect(text).toContain('Draft');
  });
});
