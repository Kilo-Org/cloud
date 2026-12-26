/* eslint-disable max-lines -- the placeholder suites share the sections' mock harness and card readers in this file */
// The dashboard sections describe what this scope has recorded. A scope that
// has recorded nothing measured nothing, so the priority card must not report
// the empty result as a clean codebase: the green check and the all-clear line
// gave an unmeasured organization a verified look. The card explains what it
// will hold instead, and opens nothing.

import { type ComponentProps } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { describe, expect, it, vi } from 'vitest';

import { Section } from '@/components/ui/section';
import { SectionHeaderSkeleton } from '@/components/ui/section-header-skeleton';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { ROW_TARGET_CLASS } from '@/lib/a11y/tap-target';
import {
  DashboardSections,
  DashboardSectionsSkeleton,
  type SectionAction,
} from './dashboard-sections';

// The counted bucket helper is spied on: a line that names three counts can
// only agree them if each bucket is handed to its own plural family with its
// own count, so what the row passes here is the thing worth pinning.
const { severityCountPhrase } = vi.hoisted(() => ({
  severityCountPhrase: vi.fn((bucket: string, count: number) => `${bucket}:${count}`),
}));
vi.mock('@/components/security-agent/severity-count-phrase', () => ({ severityCountPhrase }));

vi.mock('react-native', () => ({
  Pressable: 'Pressable',
  View: 'View',
  Text: 'Text',
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/i18n', () => ({
  i18n: { language: 'en', t: (key: string) => key },
}));
vi.mock('@/components/ui/text', () => ({ Text: 'Text', EYEBROW_LINE_HEIGHT_DP: 22 }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/kv-row', () => ({ KvRow: 'KvRow' }));
vi.mock('@/components/empty-state', () => ({
  EmptyState: 'EmptyState',
  StateAction: 'StateAction',
}));
vi.mock('@/lib/haptics', () => ({ selectionHaptic: () => undefined }));
vi.mock('@/components/ui/icons', () => ({
  Clock: 'Clock',
  FolderGit2: 'FolderGit2',
  ShieldCheck: 'ShieldCheck',
  Settings: 'Settings',
}));
vi.mock('@/components/ui/directional-icons', () => ({
  DirectionalArrowRight: 'DirectionalArrowRight',
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ good: '#0a0', mutedForeground: '#666', muted: '#999' }),
}));
const { pushRoute } = vi.hoisted(() => ({ pushRoute: vi.fn() }));
vi.mock('@/lib/hooks/use-single-push-route', () => ({
  useSinglePushRoute: () => pushRoute,
}));
vi.mock('@/lib/security-agent', () => ({
  getSecurityAgentPath: (scope: string, section: string) => `/security/${scope}/${section}`,
}));
vi.mock('@/lib/format', () => ({
  formatNumber: String,
  formatPercent: (value: number) => `${value}%`,
  UNMEASURED_VALUE: '—',
}));
vi.mock('@/lib/utils', () => ({
  cn: (...classes: (string | undefined)[]) => classes.filter(Boolean).join(' '),
}));

type DashboardData = ComponentProps<typeof DashboardSections>['data'];

function dashboardData(overrides: Partial<DashboardData> = {}): DashboardData {
  const data: DashboardData = {
    analysis: {
      total: 0,
      analyzed: 0,
      exploitable: 0,
      notExploitable: 0,
      triageComplete: 0,
      safeToDismiss: 0,
      needsReview: 0,
      analyzing: 0,
      notAnalyzed: 0,
      failed: 0,
    },
    severity: { critical: 0, high: 0, medium: 0, low: 0 },
    status: { open: 0, fixed: 0, ignored: 0 },
    sla: {
      overall: { total: 0, withinSla: 0, overdue: 0 },
      bySeverity: {
        critical: { total: 0, withinSla: 0, overdue: 0 },
        high: { total: 0, withinSla: 0, overdue: 0 },
        medium: { total: 0, withinSla: 0, overdue: 0 },
        low: { total: 0, withinSla: 0, overdue: 0 },
      },
      dueSoon: { total: 0, exploitable: 0 },
      untrackedCount: 0,
    },
    mttr: {
      bySeverity: {
        critical: { avgDays: null, medianDays: null, count: 0, slaDays: 15 },
        high: { avgDays: null, medianDays: null, count: 0, slaDays: 30 },
        medium: { avgDays: null, medianDays: null, count: 0, slaDays: 45 },
        low: { avgDays: null, medianDays: null, count: 0, slaDays: 90 },
      },
    },
    overdue: [],
    priorityFinding: null,
    repoHealth: [],
    repositoryCount: 0,
  };
  return Object.assign(data, overrides);
}

type Instance = TestRenderer.ReactTestInstance;

function renderSections(props: {
  data?: DashboardData;
  slaEnabled?: boolean;
  nothingRecorded?: boolean;
  repoFullName?: string;
  emptyGrant?: boolean;
  emptyGrantAction?: SectionAction | null;
}): TestRenderer.ReactTestRenderer {
  // The renderer only exists inside the act pass, so the slot starts empty.
  const slot: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    slot.current = TestRenderer.create(
      <DashboardSections
        scope="personal"
        data={props.data ?? dashboardData()}
        slaEnabled={props.slaEnabled ?? true}
        repoFullName={props.repoFullName}
        nothingRecorded={props.nothingRecorded ?? false}
        emptyGrant={props.emptyGrant ?? false}
        emptyGrantAction={props.emptyGrantAction ?? null}
      />
    );
  });
  const renderer = slot.current;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  return renderer;
}

function copy(instance: Instance): unknown[] {
  return instance.findAllByType('Text').map(node => node.props.children);
}

/** The card that holds the priority section, found by its title line. */
function priorityCard(renderer: TestRenderer.ReactTestRenderer): Instance {
  const card = renderer.root
    .findAllByType('View')
    .find(node => copy(node).includes('securityAgent.dashboard.actFirst'));
  if (!card) {
    throw new Error('priority card not found');
  }
  return card;
}

/** The Codebase risk card, found by its title line. */
function coverageCard(renderer: TestRenderer.ReactTestRenderer): Instance {
  const card = renderer.root
    .findAllByType('View')
    .find(node => copy(node).includes('securityAgent.dashboard.codebaseRisk'));
  if (!card) {
    throw new Error('coverage card not found');
  }
  return card;
}

describe('DashboardSections priority card', () => {
  it('reports no measurement while the scope has recorded nothing', () => {
    const card = priorityCard(renderSections({ nothingRecorded: true }));

    // The card is a content section, so it explains what it will hold instead
    // of showing the lone dash a measurement row shows or repeating the status
    // the filter above states. The all-clear copy and its green check belong to
    // a measured report, and nothing here opens.
    expect(copy(card)).toContain('securityAgent.dashboard.actFirst');
    expect(copy(card)).toContain('securityAgent.dashboard.priorityFindingsPending');
    expect(copy(card)).not.toContain('securityAgent.dashboard.notYetSynced');
    expect(copy(card)).not.toContain('securityAgent.dashboard.noOpenFindings');
    expect(card.findAllByType('ShieldCheck')).toHaveLength(0);
    expect(card.findAllByType('Pressable')).toHaveLength(0);
  });

  it('keeps the all-clear row for a measured scope with no open findings', () => {
    const card = priorityCard(renderSections({ nothingRecorded: false }));

    expect(copy(card)).toContain('securityAgent.dashboard.noOpenFindings');
    expect(card.findAllByType('ShieldCheck')).toHaveLength(1);
    // The all-clear row opens the findings list; the next test pins its floor.
    expect(card.findAllByType('Pressable')).toHaveLength(1);
  });

  // Regression: the all-clear row was sized by its one text line plus `py-3`,
  // which renders under the design target, so only that band was tappable. The
  // floor has to sit on the row's own class — `hitSlop` would not move the rect
  // a control-size audit measures.
  it('carries the shared row floor on the card it opens', () => {
    const card = priorityCard(renderSections({ nothingRecorded: false }));

    for (const pressable of card.findAllByType('Pressable')) {
      expect(String(pressable.props.className).split(' ')).toContain(ROW_TARGET_CLASS);
      expect(pressable.props.hitSlop).toBeUndefined();
    }
  });

  it('carries the shared row floor on the priority finding it opens', () => {
    const card = priorityCard(
      renderSections({
        nothingRecorded: false,
        data: dashboardData({
          priorityFinding: {
            id: 'finding-1',
            severity: 'critical',
            title: 'Unescaped shell argument',
            repoFullName: 'drain-e2e-labs/notes',
            analysisStatus: 'complete',
            isExploitable: true,
            suggestedAction: 'Escape the argument',
            slaDueAt: null,
            daysOverdue: null,
          },
        }),
      })
    );

    const pressables = card.findAllByType('Pressable');
    expect(pressables).toHaveLength(1);
    expect(String(pressables[0]?.props.className).split(' ')).toContain(ROW_TARGET_CLASS);
  });
});

describe('DashboardSections stat rows', () => {
  // The counts below the priority card describe findings the scope recorded;
  // a scope with none had zeros here, and two of them carried a success dot. A
  // dash and a neutral dot state that nothing was measured.
  it('reports every stat row as unmeasured while the scope has recorded nothing', () => {
    const rows = renderSections({ nothingRecorded: true }).root.findAllByType('KvRow');

    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every(row => row.props.value === '—')).toBe(true);
    expect(
      rows.every(row => row.props.dotTone === 'muted' || row.props.dotTone === undefined)
    ).toBe(true);
  });

  it('keeps the measured counts for a scope that has recorded findings', () => {
    const rows = renderSections({ nothingRecorded: false }).root.findAllByType('KvRow');

    // The SLA figures live on the metric tiles above these rows, so every row
    // here is a measured coverage count: a number, never the unmeasured dash.
    expect(rows.map(row => row.props.value)).not.toContain('—');
    expect(rows.map(row => row.props.value)).toContain('0');
    // The scope recorded findings, so the counts are real numbers rather than
    // dashes — and with nothing counted in any of them the dots stay neutral,
    // because a zero is a satisfied row rather than a severity.
    expect(
      rows.every(row => row.props.dotTone === 'muted' || row.props.dotTone === undefined)
    ).toBe(true);
  });
});

describe('DashboardSections repository row', () => {
  // One line names three counts, so a single `count` on the line cannot agree
  // any of them: each bucket has to reach its own plural family with its own
  // count. A formatted number passed instead would render the plural form for
  // every count — "1 críticas" — which is the defect this pins.
  it('names each bucket through its own counted phrase', () => {
    severityCountPhrase.mockClear();
    renderSections({
      nothingRecorded: false,
      data: dashboardData({
        repoHealth: [
          {
            repoFullName: 'drain-e2e-labs/notes',
            open: 3,
            critical: 1,
            high: 1,
            medium: 1,
            low: 0,
            overdue: 2,
            exploitable: 1,
            needsAction: 3,
            slaCompliancePercent: 33.3,
            slaComplianceMeasured: true,
          },
        ],
      }),
    });

    expect(severityCountPhrase.mock.calls).toEqual([
      ['repoOpen', 3],
      ['repoCritical', 1],
      ['repoHigh', 1],
    ]);
  });

  // Regression: the row was sized by its content alone, so a row that painted
  // its name line without a summary measured under the design target. The floor
  // sits on the row's own class because a control-size audit reads that node's
  // rect, and `hitSlop` would not move it.
  it('carries the shared row floor on every repository row', () => {
    const repoHealth: DashboardData['repoHealth'] = ['one', 'two', 'three'].map((slug, index) => ({
      repoFullName: `drain-e2e-labs/${slug}`,
      open: 3,
      critical: 1,
      high: 1,
      medium: 1,
      low: 0,
      overdue: 2,
      exploitable: 1,
      needsAction: 3,
      slaCompliancePercent: index * 10,
      slaComplianceMeasured: true,
    }));
    const rows = renderSections({
      nothingRecorded: false,
      data: dashboardData({ repoHealth }),
    })
      .root.findAllByType('Pressable')
      .filter(pressable =>
        copy(pressable).some(text => String(text).startsWith('drain-e2e-labs/'))
      );

    expect(rows).toHaveLength(repoHealth.length);
    for (const row of rows) {
      expect(String(row.props.className).split(' ')).toContain(ROW_TARGET_CLASS);
      expect(row.props.hitSlop).toBeUndefined();
    }
  });
});

describe('DashboardSections repository card with an empty grant', () => {
  // A grant that holds nothing cannot deliver the findings this card promises:
  // nothing is in the sync scope, so no scan runs. The copy names the grant
  // instead, and the card carries the step out of it.
  function repositoryCard(renderer: TestRenderer.ReactTestRenderer): Instance {
    const card = renderer.root
      .findAllByType('View')
      .find(node => copy(node).includes('securityAgent.dashboard.repositoryActionPlan'));
    if (!card) {
      throw new Error('repository card not found');
    }
    return card;
  }

  function emptyState(renderer: TestRenderer.ReactTestRenderer) {
    const state = repositoryCard(renderer).findAllByType('EmptyState')[0];
    if (!state) {
      throw new Error('repository empty state not found');
    }
    return state;
  }

  type ActionNode = {
    props: {
      label: string;
      loading?: boolean;
      onPress: () => void;
    };
  };

  /** The element the card hands `EmptyState`, which the string mock leaves unrendered. */
  function actionOf(state: Instance): ActionNode {
    const action = state.props.action as ActionNode | undefined;
    if (!action) {
      throw new Error('repository card offered no action');
    }
    return action;
  }

  it('names the grant instead of promising findings it cannot deliver', () => {
    const state = emptyState(renderSections({ emptyGrant: true }));

    expect(state.props.description).toBe('securityAgent.repositories.noRepositoriesDescription');
    expect(state.props.description).not.toBe('securityAgent.dashboard.noRepositoryDataDescription');
  });

  it("offers the manager's repository settings as the step out", () => {
    const handlePress = vi.fn<() => void>();
    const state = emptyState(
      renderSections({
        emptyGrant: true,
        emptyGrantAction: {
          label: 'securityAgent.dashboard.manageRepositories',
          pending: false,
          handlePress,
        },
      })
    );
    const action = actionOf(state);

    // The state's one action is a `StateAction`, which owns its own style.
    expect(action.props.label).toBe('securityAgent.dashboard.manageRepositories');
    act(() => {
      action.props.onPress();
    });
    expect(handlePress).toHaveBeenCalledTimes(1);
  });

  // A member cannot change the policy on the repository settings screen, so
  // their step is the GitHub App page where the grant is widened. The label the
  // dashboard hands down is what distinguishes the two readings.
  it('renders whichever step the dashboard hands down for the reader', () => {
    const manageAccess: SectionAction = {
      label: 'securityAgent.repositories.manageAccess',
      pending: true,
      handlePress: vi.fn<() => void>(),
    };
    const state = emptyState(renderSections({ emptyGrant: true, emptyGrantAction: manageAccess }));
    const action = actionOf(state);

    expect(action.props.label).toBe('securityAgent.repositories.manageAccess');
    expect(action.props.loading).toBe(true);
  });

  // A scope whose grant holds repositories but has recorded nothing has not
  // found nothing: priorities are still to come, and there is no grant to fix.
  it('keeps the pending copy and no action while the grant holds repositories', () => {
    const state = emptyState(renderSections({ nothingRecorded: true, emptyGrant: false }));

    expect(state.props.description).toBe('securityAgent.dashboard.noRepositoryDataDescription');
    expect(state.props.action).toBeUndefined();
  });
});

describe('DashboardSections SLA posture', () => {
  // The compliance and deadline tiles above these sections already state the
  // within-deadline ratio and the per-severity overdue counts. The posture card
  // repeated them, so it is gone while SLA tracking is on; the analysis posture
  // it still shows is the part the tiles leave out.
  it('leaves the SLA figures to the tiles while SLA tracking is on', () => {
    const labels = renderSections({ nothingRecorded: false, slaEnabled: true })
      .root.findAllByType('KvRow')
      .map(row => row.props.label);

    expect(labels).not.toContain('securityAgent.dashboard.withinDeadline');
    expect(labels).not.toContain('securityAgent.dashboard.criticalOverdue');
    expect(labels).not.toContain('securityAgent.dashboard.highOverdue');
    expect(labels).not.toContain('securityAgent.dashboard.mediumLowOverdue');
  });

  it('keeps the analysis posture for a scope without SLA tracking', () => {
    const labels = renderSections({ nothingRecorded: false, slaEnabled: false })
      .root.findAllByType('KvRow')
      .map(row => row.props.label);

    expect(labels).toContain('securityAgent.dashboard.confirmedExploitable');
    expect(labels).toContain('securityAgent.dashboard.noImmediateAction');
  });
});

describe('DashboardSectionsSkeleton', () => {
  // The dashboard paints these placeholders while it reads, so they stand in
  // for the cards the same owner renders: one per card, in the card's own
  // frame, holding the loaded line boxes. A hand-sized bar instead made the
  // loading state taller than the content that replaced it.
  function renderSkeleton(
    slaEnabled: boolean,
    nothingRecorded = false
  ): TestRenderer.ReactTestRenderer {
    const slot: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
    act(() => {
      slot.current = TestRenderer.create(
        <DashboardSectionsSkeleton slaEnabled={slaEnabled} nothingRecorded={nothingRecorded} />
      );
    });
    const renderer = slot.current;
    if (!renderer) {
      throw new Error('renderer was not created');
    }
    return renderer;
  }

  /**
   * One block per placeholder section: the `View` that holds the section's
   * reserved label line, found through the header twin itself.
   */
  function placeholderBlocks(instance: Instance): Instance[] {
    return instance
      .findAllByType(SectionHeaderSkeleton)
      .map(header => header.parent)
      .filter((parent): parent is Instance => parent !== null);
  }

  /** The placeholder's bars: the label's line, then each row's lines. */
  function reservedLines(block: Instance): number {
    return block.findAll(node => String(node.type) === 'Skeleton').length;
  }

  it.each([true, false])('draws one placeholder per loaded section (slaEnabled=%s)', slaEnabled => {
    const loaded = renderSections({ slaEnabled }).root.findAllByType(Section);
    const placeholders = renderSkeleton(slaEnabled).root.findAllByType(SectionHeaderSkeleton);

    // The posture section is the one SLA tracking hides, so the reserve follows
    // the loaded tree: three sections with the deadlines on, four without.
    expect(placeholders).toHaveLength(slaEnabled ? 3 : 4);
    expect(placeholders).toHaveLength(loaded.length);
  });

  it('names nothing it has not measured', () => {
    const renderer = renderSkeleton(true).root;
    const placeholders = placeholderBlocks(renderer);

    expect(renderer.findAllByType('Text')).toHaveLength(0);
    expect(placeholders.every(block => block.findAllByType(RowSkeleton).length > 0)).toBe(true);
  });

  it('draws the Act-first placeholder at the height of the card an unrecorded scope loads', () => {
    // A scope that has recorded nothing holds one line of pending copy in that
    // card instead of a title over its repository, so the placeholder that has
    // the reads' answer draws that single row and does not lose a second one
    // when the cards replace it.
    const placeholderLines = (nothingRecorded: boolean) => {
      const block = placeholderBlocks(renderSkeleton(true, nothingRecorded).root)[0];
      if (!block) {
        throw new Error('priority placeholder not found');
      }
      return reservedLines(block);
    };
    const loadedLines = (nothingRecorded: boolean) => {
      const card = renderSections({ slaEnabled: true, nothingRecorded }).root.findAllByType(
        Section
      )[0];
      if (!card) {
        throw new Error('priority card not found');
      }
      return copy(card).length;
    };

    expect(placeholderLines(true)).toBe(loadedLines(true));
    expect(placeholderLines(false)).toBe(placeholderLines(true) + 1);
  });

  it('draws the risk placeholder at the row count the loaded card shows', () => {
    // The skeleton section order mirrors the sections': priority, posture
    // (only without SLA tracking), risk, repositories. The risk card's rows are
    // the analysis outcomes, so they read the same with SLA tracking on and off
    // and the placeholder must not carry a row the loaded card has dropped.
    const loadedRows = (slaEnabled: boolean) => {
      const risk = renderSections({ slaEnabled })
        .root.findAllByType(Section)
        .find(section => copy(section).includes('securityAgent.dashboard.codebaseRisk'));
      if (!risk) {
        throw new Error('risk card not found');
      }
      return risk.findAllByType('KvRow').length;
    };
    const placeholderRows = (slaEnabled: boolean) => {
      const block = placeholderBlocks(renderSkeleton(slaEnabled).root)[slaEnabled ? 1 : 2];
      if (!block) {
        throw new Error('risk placeholder not found');
      }
      return block.findAllByType(RowSkeleton).length;
    };

    expect(placeholderRows(true)).toBe(loadedRows(true));
    expect(placeholderRows(false)).toBe(loadedRows(false));
    expect(placeholderRows(true)).toBe(placeholderRows(false));
  });
});

describe('DashboardSections Codebase risk card', () => {
  // The untracked count is already the "No deadline" tile above these cards, so
  // the risk card carried the same number a second time under its own label.
  // The rows here are the analysis outcomes, and they do not depend on SLA
  // tracking: the card reads the same with it on and off.
  it('keeps the same outcome rows with and without SLA tracking', () => {
    const labels = (slaEnabled: boolean) =>
      coverageCard(
        renderSections({
          nothingRecorded: false,
          slaEnabled,
          data: dashboardData({
            sla: {
              ...dashboardData().sla,
              untrackedCount: 5,
            },
          }),
        })
      )
        .findAllByType('KvRow')
        .map(row => row.props.label);

    expect(labels(true)).toHaveLength(4);
    expect(labels(true)).toEqual(labels(false));
  });

  // Drill-down links serialize through the shared finding filter contract, so
  // defaults the findings route already assumes (status=open, no repository)
  // stay out of the query string and outcome rows use the canonical parameter.
  it('omits default filters from the risk card drill-downs', () => {
    pushRoute.mockClear();
    const pressables = coverageCard(renderSections({ nothingRecorded: false })).findAllByType(
      'Pressable'
    );

    for (const pressable of pressables) {
      (pressable.props.onPress as () => void)();
    }

    expect(pushRoute.mock.calls).toEqual([
      ['/security/personal/findings?outcomeFilter=exploitable'],
      ['/security/personal/findings?outcomeFilter=not_exploitable'],
      ['/security/personal/findings?outcomeFilter=needs_review'],
      ['/security/personal/findings'],
    ]);
  });

  it('preserves the repository scope on scoped drill-downs', () => {
    pushRoute.mockClear();
    const renderer = renderSections({
      nothingRecorded: false,
      repoFullName: 'acme/widgets',
      data: dashboardData({
        repoHealth: [
          {
            repoFullName: 'acme/widgets',
            open: 1,
            critical: 1,
            high: 0,
            medium: 0,
            low: 0,
            overdue: 0,
            exploitable: 1,
            needsAction: 1,
            slaCompliancePercent: 100,
            slaComplianceMeasured: true,
          },
        ],
      }),
    });

    for (const pressable of coverageCard(renderer).findAllByType('Pressable')) {
      (pressable.props.onPress as () => void)();
    }
    for (const pressable of priorityCard(renderer).findAllByType('Pressable')) {
      (pressable.props.onPress as () => void)();
    }
    const repoRows = renderer.root
      .findAllByType('Pressable')
      .filter(pressable => copy(pressable).some(text => String(text) === 'acme/widgets'));
    expect(repoRows).toHaveLength(1);
    const repoRow = repoRows[0];
    if (!repoRow) {
      throw new Error('repository row not found');
    }
    (repoRow.props.onPress as () => void)();

    expect(pushRoute.mock.calls).toEqual([
      ['/security/personal/findings?outcomeFilter=exploitable&repoFullName=acme%2Fwidgets'],
      ['/security/personal/findings?outcomeFilter=not_exploitable&repoFullName=acme%2Fwidgets'],
      ['/security/personal/findings?outcomeFilter=needs_review&repoFullName=acme%2Fwidgets'],
      ['/security/personal/findings?repoFullName=acme%2Fwidgets'],
      ['/security/personal/findings'],
      ['/security/personal/findings?repoFullName=acme%2Fwidgets'],
    ]);
  });
});
