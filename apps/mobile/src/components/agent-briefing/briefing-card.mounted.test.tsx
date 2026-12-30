import { type ElementType } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { type BriefingReport } from '@/lib/agent-briefing';
import { BRIEFING_PREVIEW_MAX_GRAPHEMES } from '@/lib/agent-briefing-format';
import { formatNumber } from '@/lib/format';
import { resetNowTickersForTests } from '@/lib/hooks/now-ticker-store';
import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';

import { AdaptiveHomeCardFrame } from '@/components/home/adaptive-home-card-frame';
import { Text } from '@/components/ui/text';

import { BriefingCard, BriefingScorecard, useHomeBriefing } from './briefing-card';

const briefingMock = vi.hoisted(() => ({
  reports: [] as BriefingReport[],
  organizationId: null as string | null,
  isLoaded: true,
  dismissals: [] as { reportId: string }[],
  dismissalsLoaded: true,
}));

vi.mock('react-native', () => ({
  Pressable: 'Pressable',
  View: 'View',
  Platform: { OS: 'android' },
  I18nManager: { isRTL: false, getConstants: () => ({ isRTL: false }) },
}));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/card', () => ({ Card: 'Card' }));
vi.mock('@/components/ui/icons', () => ({ X: 'X' }));
vi.mock('@/components/ui/row-chevron', () => ({ RowChevron: 'RowChevron' }));
vi.mock('@/lib/a11y/tap-target', () => ({
  DENSE_ROW_FRAME_CLASS: 'dense-row',
  ICON_TARGET_BOX_CLASS: 'icon-box',
  ROW_TARGET_CLASS: 'row-target',
}));
vi.mock('expo-router', () => ({ useRouter: () => ({ push: vi.fn<() => void>() }) }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) =>
      values === undefined ? key : `${key}:${JSON.stringify(values)}`,
    i18n: { language: 'en' },
  }),
}));
vi.mock('@/lib/agent-briefing', () => ({
  BRIEFING_PATH: '/(app)/agent-briefing',
  useBriefings: () => ({ reports: briefingMock.reports }),
  useBriefingDismissals: () => ({
    isSuccess: briefingMock.dismissalsLoaded,
    data: briefingMock.dismissals,
    save: { isPending: false },
    dismiss: vi.fn<() => void>(),
  }),
}));
vi.mock('@/lib/hooks/use-offline-banner-state', () => ({ useOfflineBannerState: () => false }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({ useThemeColors: () => ({}) }));
vi.mock('@/lib/organization-context', () => ({
  useOrganization: () => ({
    organizationId: briefingMock.organizationId,
    isLoaded: briefingMock.isLoaded,
  }),
}));
vi.mock('@/lib/utils', () => ({
  cn: (...classes: (string | undefined)[]) => classes.filter(Boolean).join(' '),
}));

type Scorecard = BriefingReport['scorecard'];

const briefingReport: BriefingReport = {
  id: 'report-1',
  createdAt: '2026-11-02T06:00:00.000Z',
  capturedAt: '2026-11-02T06:00:00.000Z',
  truncated: false,
  timezone: 'UTC',
  context: { id: 'context-1', organizationId: null, name: 'Personal' },
  localDate: '2026-11-02',
  nightStartAt: '2026-11-01T22:00:00.000Z',
  cutoffAt: '2026-11-02T06:00:00.000Z',
  morningEndAt: '2026-11-02T08:00:00.000Z',
  publishedAt: '2026-11-02T06:00:00.000Z',
  updatedAt: '2026-11-02T06:00:00.000Z',
  readAt: null,
  dismissedAt: null,
  scorecard: { sessions: 2, pullRequests: 1, blockers: 1 },
  coverage: { activity: 'partial', blockers: 'partial', pullRequests: 'partial' },
  sessions: [],
  sources: [],
  summary: {
    status: 'ready',
    text: 'Overnight work',
    model: null,
    costMicrodollars: 0,
    chargeStatus: 'settled',
    estimatedCostMicrodollars: null,
    startedAt: null,
    finishedAt: null,
    error: null,
  },
  expiresAt: '2026-11-09T06:00:00.000Z',
};

afterEach(() => {
  vi.useRealTimers();
  resetNowTickersForTests();
  briefingMock.reports = [];
  briefingMock.organizationId = null;
  briefingMock.isLoaded = true;
  briefingMock.dismissals = [];
  briefingMock.dismissalsLoaded = true;
});

function renderScorecard(scorecard: Scorecard): ReactTestRenderer {
  const ref: { current: ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    ref.current = TestRenderer.create(
      <BriefingScorecard report={{ ...briefingReport, scorecard }} />
    );
  });
  if (!ref.current) {
    throw new Error('BriefingScorecard did not mount');
  }
  return ref.current;
}

function renderedScorecard(renderer: ReactTestRenderer): { values: string[]; labels: string[] } {
  const texts = renderer.root
    .findAllByType('Text' as ElementType)
    .map(node => String(node.props.children));
  return {
    values: texts.filter((_, index) => index % 2 === 0),
    labels: texts.filter((_, index) => index % 2 === 1),
  };
}

describe('BriefingScorecard', () => {
  it('shows the selected snapshot counts, including zero', () => {
    const rendered = renderedScorecard(
      renderScorecard({ sessions: 0, pullRequests: 0, blockers: 0 })
    );
    expect(rendered.values).toEqual(['0', '0', '0']);
    expect(rendered.labels).toEqual([
      'agentBriefing.selectedSessions',
      'agentBriefing.snapshotPullRequests',
      'agentBriefing.snapshotBlockers',
    ]);
  });

  it('renders selected counts without historical-total or spend claims', () => {
    expect(
      renderedScorecard(renderScorecard({ sessions: 3, pullRequests: 1, blockers: 0 })).values
    ).toEqual(['3', '1', '0']);
  });
});

function renderCardInFrame(active: 'live' | 'briefing'): ReactTestRenderer {
  const card = <BriefingCard report={briefingReport} />;
  const live = <Text>live-card</Text>;
  const ref: { current: ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    ref.current = TestRenderer.create(
      <AdaptiveHomeCardFrame live={live} briefing={card} showBriefing={active === 'briefing'} />
    );
  });
  if (!ref.current) {
    throw new Error('BriefingCard did not mount in the frame');
  }
  return ref.current;
}

function pressablesIn(renderer: ReactTestRenderer) {
  return renderer.root.findAllByType('Pressable' as ElementType);
}

function graphemeCount(value: string): number {
  return [...new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(value)].length;
}

describe('BriefingCard in the Home card frame', () => {
  it('names the scorecard control after its action with the three counts', () => {
    const label = pressablesIn(renderCardInFrame('briefing'))[0]?.props.accessibilityLabel;
    // The name carries the three counts, each formatted the way the scorecard
    // rows format it (same `formatNumber` call, same locale).
    const { sessions, pullRequests, blockers } = briefingReport.scorecard;
    expect(label).toBe(
      `agentBriefing.scorecardLabel:${JSON.stringify({
        sessions: formatNumber(sessions, 'en'),
        pullRequests: formatNumber(pullRequests, 'en'),
        blockers: formatNumber(blockers, 'en'),
      })}`
    );
  });

  it('keeps every control pressable in the active briefing layer', () => {
    const pressables = pressablesIn(renderCardInFrame('briefing'));
    expect(pressables).toHaveLength(3);
    for (const pressable of pressables) {
      expect(typeof pressable.props.onPress).toBe('function');
    }
  });

  it('mounts no live subtree while the briefing is drawn', () => {
    const renderer = renderCardInFrame('briefing');
    const texts = renderer.root
      .findAllByType('Text' as ElementType)
      .map(node => String(node.props.children));
    expect(texts).not.toContain('live-card');
    expect(pressablesIn(renderer)).toHaveLength(3);
  });

  it('names the summary control with a bounded excerpt of a long summary', () => {
    const summary = 'Word '.repeat(80).trim();
    expect(summary.length).toBe(399);
    const longReport: BriefingReport = {
      ...briefingReport,
      summary: { ...briefingReport.summary, status: 'ready', text: summary },
    };
    const ref: { current: ReactTestRenderer | undefined } = { current: undefined };
    act(() => {
      ref.current = TestRenderer.create(<BriefingCard report={longReport} />);
    });
    const renderer = ref.current;
    if (!renderer) {
      throw new Error('BriefingCard did not mount');
    }
    const summaryControl = pressablesIn(renderer)[1];
    const label = String(summaryControl?.props.accessibilityLabel);
    const wrapper = 'agentBriefing.viewWithPreview:';
    expect(label.startsWith(wrapper)).toBe(true);
    const { preview } = JSON.parse(label.slice(wrapper.length)) as { preview: string };
    expect(preview.endsWith('…')).toBe(true);
    expect(graphemeCount(preview)).toBeLessThanOrEqual(BRIEFING_PREVIEW_MAX_GRAPHEMES);
    // The visible line still carries the whole summary, wrapped to two lines.
    const visible = renderer.root
      .findAllByType('Text' as ElementType)
      .find(node => node.props.children === summary);
    expect(visible?.props.numberOfLines).toBe(2);
  });
});

/**
 * The frame keeps the taller card's height, so the shorter one has slack to place.
 * Only the device can measure where it lands, so these pin the layout ownership the
 * measurement depends on: the embedded card fills its layer, its counts keep their
 * own padding above the divider, and the summary row absorbs the reserved height
 * with its content centered.
 */
describe('BriefingCard layout ownership', () => {
  function renderCard(embedded: boolean): ReactTestRenderer {
    const ref: { current: ReactTestRenderer | undefined } = { current: undefined };
    act(() => {
      ref.current = TestRenderer.create(
        <BriefingCard report={briefingReport} embedded={embedded} />
      );
    });
    if (!ref.current) {
      throw new Error('BriefingCard did not mount');
    }
    return ref.current;
  }

  function classNames(renderer: ReactTestRenderer): string[] {
    return renderer.root
      .findAllByType('View' as ElementType)
      .map(view => String(view.props.className));
  }

  function summaryRowClasses(classes: string[]): string[] {
    return classes.filter(name => name.startsWith('flex-row items-center gap-2'));
  }

  it('fills the layer it is drawn in and lets the summary row hold its height', () => {
    const renderer = renderCard(true);
    const classes = classNames(renderer);
    expect(classes[0]).toContain('grow');
    expect(summaryRowClasses(classes)).toContain('flex-row items-center gap-2 flex-1');
    // The embedded card borrows the frame's surface instead of painting one.
    expect(renderer.root.findAllByType('Card' as ElementType)).toHaveLength(0);
  });

  it('keeps its intrinsic height outside the frame', () => {
    const renderer = renderCard(false);
    const classes = classNames(renderer);
    expect(classes[0]).not.toContain('grow');
    expect(summaryRowClasses(classes)).not.toContain('flex-row items-center gap-2 flex-1');
    expect(renderer.root.findAllByType('Card' as ElementType)).toHaveLength(1);
  });
});

describe('useHomeBriefing boundary clock', () => {
  function renderProbe() {
    const probe = { renders: 0 };
    function HomeBriefingProbe() {
      probe.renders += 1;
      const { briefing } = useHomeBriefing();
      return <Text>{briefing?.id ?? 'hidden'}</Text>;
    }
    const ref: { current: ReactTestRenderer | undefined } = { current: undefined };
    act(() => {
      ref.current = TestRenderer.create(<HomeBriefingProbe />);
    });
    if (!ref.current) {
      throw new Error('useHomeBriefing probe did not mount');
    }
    const renderer = ref.current;
    return {
      probe,
      renderer,
      text: () => String(renderer.root.findByType('Text' as ElementType).props.children ?? ''),
    };
  }

  it('wakes only at visibility boundaries and stays idle between them', () => {
    vi.useFakeTimers();
    const start = Date.parse('2026-11-02T05:00:00.000Z');
    const publishedAt = Date.parse(briefingReport.publishedAt ?? '');
    const hideAt = Date.parse(briefingReport.morningEndAt);
    vi.setSystemTime(start);
    briefingMock.reports = [briefingReport];

    const { probe, renderer, text } = renderProbe();
    expect(probe.renders).toBe(1);
    expect(text()).toBe('hidden');
    expect(vi.getTimerCount()).toBe(1);

    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(probe.renders).toBe(1);
    expect(text()).toBe('hidden');
    expect(vi.getTimerCount()).toBe(1);

    act(() => {
      vi.advanceTimersByTime(publishedAt - start - 10_000);
    });
    expect(probe.renders).toBe(2);
    expect(text()).toBe('report-1');
    expect(vi.getTimerCount()).toBe(1);

    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(probe.renders).toBe(2);

    act(() => {
      vi.advanceTimersByTime(hideAt - publishedAt - 10_000);
    });
    expect(probe.renders).toBe(3);
    expect(text()).toBe('hidden');
    expect(vi.getTimerCount()).toBe(0);
    renderer.unmount();
  });

  it('clears its pending timeout on unmount', () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse('2026-11-02T05:00:00.000Z'));
    briefingMock.reports = [briefingReport];

    const { renderer } = renderProbe();
    expect(vi.getTimerCount()).toBe(1);
    renderer.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('clamps delays beyond the timer limit and arms the remaining wait', () => {
    vi.useFakeTimers();
    const start = Date.parse('2026-11-02T05:00:00.000Z');
    const maxDelay = 2_147_483_647;
    const publishedAt = start + maxDelay + 60_000;
    vi.setSystemTime(start);
    briefingMock.reports = [
      {
        ...briefingReport,
        publishedAt: new Date(publishedAt).toISOString(),
        morningEndAt: new Date(publishedAt + 4 * 60 * 60 * 1000).toISOString(),
        expiresAt: new Date(publishedAt + 24 * 60 * 60 * 1000).toISOString(),
      },
    ];

    const { probe, renderer, text } = renderProbe();
    expect(probe.renders).toBe(1);
    expect(vi.getTimerCount()).toBe(1);

    act(() => {
      vi.advanceTimersByTime(maxDelay);
    });
    expect(probe.renders).toBe(2);
    expect(text()).toBe('hidden');
    expect(vi.getTimerCount()).toBe(1);

    act(() => {
      vi.advanceTimersByTime(publishedAt - (start + maxDelay));
    });
    expect(probe.renders).toBe(3);
    expect(text()).toBe('report-1');
    renderer.unmount();
  });
});
