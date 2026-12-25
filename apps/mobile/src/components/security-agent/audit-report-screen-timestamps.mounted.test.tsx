// The report's period is labelled UTC, so every timestamp it carries names its
// zone and clock; a system or masked actor is labelled in the app language,
// while a named user keeps the name the server recorded.

import { createElement, Fragment, type ReactNode } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as SecurityAgentModule from '@kilocode/app-shared/security-agent';
import { i18n } from '@/i18n';
import { AuditReportScreen } from './audit-report-screen';

const personalQueryOptions = vi.hoisted(() => vi.fn());
const orgQueryOptions = vi.hoisted(() => vi.fn());
const useQuery = vi.hoisted(() => vi.fn());
const formatDate = vi.hoisted(() => vi.fn(String));

const flashListMock = vi.hoisted(
  () =>
    (props: {
      data: readonly unknown[];
      renderItem?: (info: { item: unknown; index: number }) => ReactNode;
      keyExtractor?: (item: unknown, index: number) => string;
      ListHeaderComponent?: ReactNode;
      ListFooterComponent?: ReactNode;
    }) => {
      const rows = props.data.map((item, index) =>
        createElement(
          Fragment,
          { key: props.keyExtractor ? props.keyExtractor(item, index) : String(index) },
          props.renderItem ? props.renderItem({ item, index }) : null
        )
      );
      return createElement(
        'FlashList',
        props,
        props.ListHeaderComponent,
        ...rows,
        props.ListFooterComponent
      );
    }
);

vi.mock('react-native', () => ({
  View: 'View',
  ScrollView: 'ScrollView',
}));
vi.mock('@/components/ui/icons', () => ({
  FileText: 'FileText',
  ShieldOff: 'ShieldOff',
}));
vi.mock('@shopify/flash-list', () => ({ FlashList: flashListMock }));
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    securityAgent: { getAuditReport: { queryOptions: personalQueryOptions } },
    organizations: { securityAgent: { getAuditReport: { queryOptions: orgQueryOptions } } },
  }),
}));
vi.mock('@tanstack/react-query', () => ({
  useQuery,
}));
vi.mock('@kilocode/app-shared/security-agent', async importOriginal => {
  const actual = await importOriginal<typeof SecurityAgentModule>();
  return {
    ...actual,
    isPersonalSecurityScope: (scope: string) => scope === 'personal',
  };
});
vi.mock('@/lib/format', () => ({
  formatCalendarDate: String,
  formatDate,
  formatNumber: String,
}));
vi.mock('@/lib/utils', () => ({
  capitalize: (value: string) => value,
  cn: (...values: unknown[]) => values.filter(Boolean).join(' '),
  parseTimestamp: (value: unknown) => value,
}));
vi.mock('@/components/screen-header', () => ({
  ScreenHeader: ({ subtitle }: { subtitle?: string }) =>
    createElement(
      'ScreenHeader',
      null,
      subtitle ? createElement('Text', { key: 'subtitle' }, subtitle) : null
    ),
}));
// The real state renders the title, then its description node (string or node),
// below it; the mock renders both, so the empty report's whole copy is in the
// tree and a heading assertion means what it says.
vi.mock('@/components/empty-state', () => ({
  StateAction: 'StateAction',
  EmptyState: (props: { title?: string; description?: ReactNode }) =>
    createElement(
      'EmptyState',
      null,
      createElement('Text', { key: 'title' }, props.title),
      props.description
    ),
}));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/security-agent/collapsible-section', () => ({
  // The real section resolves a function child inside its expanded branch; this
  // suite renders the body unconditionally so it can read the expanded rows.
  CollapsibleSection: ({ children }: { children: ReactNode | (() => ReactNode) }) =>
    typeof children === 'function' ? children() : children,
}));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/tab-screen', () => ({
  TabScreenScrollView: 'TabScreenScrollView',
  useTabBarBottomPadding: () => 0,
}));

type R = TestRenderer.ReactTestRenderer;
type I = TestRenderer.ReactTestInstance;

const EVENT = {
  id: 'e1',
  action: 'security.finding.created',
  label: 'Imported',
  occurredAt: '2026-01-01T00:00:00.000Z',
  sourceOccurredAt: null,
  recordedAt: '2026-01-01T00:00:00.000Z',
  actor: { type: 'system', displayName: 'Kilo system', masked: false },
  beforeState: null,
  afterState: null,
  metadata: null,
  legacySupplemental: false,
};

const FINDING = {
  findingId: 'f1',
  source: 'dependabot',
  sourceId: null,
  repository: 'org/repo',
  title: 'Prototype pollution in lodash',
  severity: 'high',
  status: 'open',
  packageName: 'lodash',
  packageEcosystem: 'npm',
  manifestPath: 'package.json',
  patchedVersion: null,
  ghsaId: null,
  cveId: null,
  cweIds: [],
  cvssScore: null,
  dependabotUrl: null,
  firstDetectedAt: '2026-01-01T00:00:00.000Z',
  canonicalFindingId: null,
  deleted: false,
  sla: { status: 'unknown', deadline: null, reason: 'missing_recorded_deadline' },
  hasLegacySupplementalActivity: false,
  events: [EVENT],
};

const PERSONAL_OWNER = { type: 'user', id: 'u1', displayName: 'Personal owner' } as const;
const ORGANIZATION_OWNER = {
  type: 'organization',
  id: 'o1',
  displayName: 'Acme Operations',
} as const;

function makeReport(
  findings: unknown[] = [FINDING],
  owner: typeof PERSONAL_OWNER | typeof ORGANIZATION_OWNER = PERSONAL_OWNER
) {
  return {
    reportVersion: 1,
    owner,
    period: {
      start: '2026-01-01T00:00:00.000Z',
      endExclusive: '2026-01-02T00:00:00.000Z',
      displayEnd: '2026-01-01',
      timeZone: 'UTC',
    },
    generatedAt: '2026-01-02T00:00:00.000Z',
    dataThrough: '2026-01-02T00:00:00.000Z',
    reliableCoverageStart: '2025-01-01T00:00:00.000Z',
    evidenceBasis: 'recorded_by_kilo',
    hasLegacySupplementalActivity: false,
    summary: {
      findingCount: findings.length,
      activityCount: 1,
      bySeverity: { critical: 0, high: 1, medium: 0, low: 0 },
      byAction: {},
    },
    findings,
  };
}

let mounted: R | undefined = undefined;

function renderReport(
  findings: unknown[] = [FINDING],
  owner: typeof PERSONAL_OWNER | typeof ORGANIZATION_OWNER = PERSONAL_OWNER
): I {
  useQuery.mockReturnValue({
    isLoading: false,
    isError: false,
    isPending: false,
    isPaused: false,
    error: null,
    refetch: vi.fn(),
    data: { status: 'ok', report: makeReport(findings, owner) },
  });
  act(() => {
    mounted = TestRenderer.create(createElement(AuditReportScreen, { scope: 'personal' }));
  });
  if (!mounted) {
    throw new Error('renderer was not created');
  }
  return mounted.root;
}

function renderedText(root: I): string[] {
  const texts = root.findAll(
    node => typeof node.type === 'string' && (node.type as string) === 'Text'
  );
  return texts
    .map(node => {
      const children: unknown[] = Array.isArray(node.props.children)
        ? node.props.children
        : [node.props.children];
      return children.filter((child): child is string => typeof child === 'string').join('');
    })
    .filter(value => value.length > 0);
}

function eventWithActor(id: string, actor: Record<string, unknown>) {
  return { ...EVENT, id, actor };
}

describe('AuditReportScreen timestamps and actor labels', () => {
  beforeEach(() => {
    personalQueryOptions.mockClear();
    orgQueryOptions.mockClear();
    useQuery.mockReset();
    formatDate.mockClear();
  });

  afterEach(async () => {
    act(() => mounted?.unmount());
    mounted = undefined;
    await i18n.changeLanguage('en');
  });

  it('shows the generation clock and an explicit UTC marker', () => {
    const root = renderReport();

    expect(formatDate).toHaveBeenCalledWith('2026-01-02T00:00:00.000Z', expect.any(String), {
      timeZone: 'UTC',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
    expect(renderedText(root)).toContain(
      i18n.t('securityAgent.auditReport.generated', {
        generatedAt: '2026-01-02T00:00:00.000Z UTC',
      })
    );
  });

  it('labels the empty report period as UTC under the owner it belongs to', () => {
    const root = renderReport([], ORGANIZATION_OWNER);
    const period = { start: '2026-01-01T00:00:00.000Z', end: '2026-01-01' };
    const lines = renderedText(root);

    // The owner is the header's subtitle, so an empty report still says whose
    // window it covers; the heading carries the "no activity" statement, so the
    // period line states the window once and nothing repeats it in prose.
    expect(lines).toEqual([
      ORGANIZATION_OWNER.displayName,
      i18n.t('securityAgent.auditReport.noActivity'),
      i18n.t('securityAgent.auditReport.periodUtc', period),
    ]);
    expect(lines.at(-1)).toMatch(/ · UTC$/);
  });

  it.each(['en', 'de', 'ar'])('keeps the zone marker on the empty period in %s', async language => {
    await i18n.changeLanguage(language);
    const root = renderReport([]);

    expect(renderedText(root).at(-1)).toMatch(/ · UTC$/);
  });

  it('labels the event actor in the app language and keeps a named user verbatim', async () => {
    await i18n.changeLanguage('de');
    const root = renderReport([
      {
        ...FINDING,
        events: [
          eventWithActor('system', {
            type: 'system',
            displayName: 'Kilo system',
            masked: false,
          }),
          eventWithActor('admin', {
            type: 'user',
            id: '00000000-0000-0000-0000-000000000000',
            displayName: 'Kilo Admin',
            masked: true,
            maskedKind: 'kilo_admin',
          }),
          // A response that predates `maskedKind` still gets a localized label.
          eventWithActor('masked', {
            type: 'user',
            id: '00000000-0000-0000-0000-000000000000',
            displayName: 'Masked user',
            masked: true,
          }),
          eventWithActor('named', {
            type: 'user',
            id: 'customer-user',
            displayName: 'Ada Lovelace',
            masked: false,
          }),
        ],
      },
    ]);

    const prefix = '2026-01-01T00:00:00.000Z UTC · ';
    expect(renderedText(root).filter(line => line.startsWith(prefix))).toEqual([
      `${prefix}${i18n.t('securityAgent.auditReport.actorSystem')}`,
      `${prefix}${i18n.t('securityAgent.auditReport.actorMaskedKiloAdmin')}`,
      `${prefix}${i18n.t('securityAgent.auditReport.actorMaskedUser')}`,
      `${prefix}Ada Lovelace`,
    ]);
  });
});
