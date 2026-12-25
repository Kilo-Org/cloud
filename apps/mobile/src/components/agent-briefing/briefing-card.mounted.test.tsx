import { type ElementType } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { BRIEFING_PREVIEW_MAX_GRAPHEMES } from '@/lib/agent-briefing-format';
import { formatNumber } from '@/lib/format';
import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';

import { AdaptiveHomeCardFrame } from '@/components/home/adaptive-home-card-frame';

import { BriefingCard, BriefingScorecard } from './briefing-card';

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
  useBriefings: () => ({ reports: [] }),
  useBriefingDismissals: () => ({
    isSuccess: true,
    data: [],
    save: { isPending: false },
    dismiss: vi.fn<() => void>(),
  }),
}));
vi.mock('@/lib/hooks/use-now-ticker', () => ({ useNowTicker: () => Date.now() }));
vi.mock('@/lib/hooks/use-offline-banner-state', () => ({ useOfflineBannerState: () => false }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({ useThemeColors: () => ({}) }));
vi.mock('@/lib/organization-context', () => ({
  useOrganization: () => ({ organizationId: null, isLoaded: true }),
}));
vi.mock('@/lib/utils', () => ({
  cn: (...classes: (string | undefined)[]) => classes.filter(Boolean).join(' '),
  parseTimestamp: (value: string) => new Date(value),
}));

type Scorecard = Parameters<typeof BriefingScorecard>[0]['report']['scorecard'];

function renderScorecard(scorecard: Scorecard): ReactTestRenderer {
  const ref: { current: ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    ref.current = TestRenderer.create(
      <BriefingScorecard
        report={{ scorecard } as unknown as Parameters<typeof BriefingScorecard>[0]['report']}
      />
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

// Only the fields BriefingCard reads: the summary line and the scorecard counts.
const briefingReport = {
  id: 'report-1',
  localDate: '2026-11-02',
  summary: { status: 'ready', text: 'Overnight work' },
  scorecard: { sessions: 2, pullRequests: 1, blockers: 1 },
} as unknown as Parameters<typeof BriefingCard>[0]['report'];

function renderCardInFrame(layer: 'drawn' | 'reserved'): ReactTestRenderer {
  const card = <BriefingCard report={briefingReport} />;
  const ref: { current: ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    ref.current = TestRenderer.create(
      layer === 'drawn' ? (
        <AdaptiveHomeCardFrame live={card} showBriefing={false} />
      ) : (
        <AdaptiveHomeCardFrame live={null} briefing={card} showBriefing={false} />
      )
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
    const label = pressablesIn(renderCardInFrame('drawn'))[0]?.props.accessibilityLabel;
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

  it('keeps every control pressable in the layer the frame draws', () => {
    const pressables = pressablesIn(renderCardInFrame('drawn'));
    expect(pressables).toHaveLength(3);
    for (const pressable of pressables) {
      expect(typeof pressable.props.onPress).toBe('function');
    }
  });

  it('renders no pressable at all in the layer that only reserves height', () => {
    expect(pressablesIn(renderCardInFrame('reserved'))).toHaveLength(0);
  });

  it('names the summary control with a bounded excerpt of a long summary', () => {
    const summary = 'Word '.repeat(80).trim();
    expect(summary.length).toBe(399);
    const longReport = {
      ...briefingReport,
      summary: { status: 'ready', text: summary },
    } as unknown as Parameters<typeof BriefingCard>[0]['report'];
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
