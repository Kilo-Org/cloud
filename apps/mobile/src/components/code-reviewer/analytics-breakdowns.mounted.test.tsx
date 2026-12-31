/* eslint-disable max-lines -- one mounted suite for the breakdown cards' states */
import { createElement, type ReactNode } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';

import '@/i18n';
import { type AnalyticsBreakdownData } from './analytics-breakdown-model';
import { AnalyticsBreakdowns } from './analytics-breakdowns';

const layoutDirection = vi.hoisted(() => ({ isRTL: false }));

vi.mock('react-native', () => ({
  I18nManager: layoutDirection,
  View: 'View',
}));

vi.mock('react-native-svg', () => ({
  default: 'Svg',
  Rect: 'Rect',
  Circle: 'Circle',
}));

vi.mock('@/components/ui/card', () => ({
  Card: (props: { children?: ReactNode }) => createElement('Card', null, props.children),
}));

vi.mock('@/components/ui/section', () => ({
  Section: (props: { label?: string; children?: ReactNode }) =>
    createElement(
      'Section',
      null,
      props.label ? createElement('Text', { key: 'label' }, props.label) : null,
      props.children
    ),
}));

vi.mock('@/components/ui/text', () => ({
  Text: (props: { children?: ReactNode }) => createElement('Text', null, props.children),
}));

const THEME = {
  good: '#00aa00',
  warn: '#aa8800',
  destructive: '#aa0000',
  info: '#0000aa',
  mutedForeground: '#666666',
  ringTrack: '#cccccc',
} as const;

vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => THEME,
}));

const HAPPY: AnalyticsBreakdownData = {
  impactBreakdown: {
    impact: { low: 2, medium: 5, high: 3, unclassified: 1 },
    complexity: [
      { value: 'low', count: 4, lowConfidenceCount: 1 },
      { value: 'medium', count: 6, lowConfidenceCount: 0 },
    ],
    changeTypes: [
      { value: 'bug_fix', count: 5, lowConfidenceCount: 0 },
      { value: 'feature', count: 8, lowConfidenceCount: 1 },
      { value: 'documentation', count: 2, lowConfidenceCount: 0 },
      { value: 'refactor', count: 3, lowConfidenceCount: 0 },
    ],
  },
  modelBreakdown: [
    {
      model: 'anthropic/claude-sonnet-4',
      trackedReviews: 8,
      totalFindings: 12,
      criticalFindings: 3,
      warningFindings: 5,
      suggestionFindings: 4,
    },
    {
      model: 'openai/gpt-5',
      trackedReviews: 1,
      totalFindings: 2,
      criticalFindings: 0,
      warningFindings: 1,
      suggestionFindings: 1,
    },
  ],
  findingBreakdown: [
    { value: 'security', total: 6, critical: 2, warning: 2, suggestion: 2 },
    { value: 'performance', total: 4, critical: 0, warning: 1, suggestion: 3 },
  ],
  securityBreakdown: [
    { value: 'auth_access', total: 4, critical: 1, warning: 2, suggestion: 1 },
    { value: 'data_protection', total: 2, critical: 1, warning: 0, suggestion: 1 },
  ],
};

const renderers: TestRenderer.ReactTestRenderer[] = [];

function mount(data: AnalyticsBreakdownData): TestRenderer.ReactTestRenderer {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    ref.current = TestRenderer.create(createElement(AnalyticsBreakdowns, data));
  });
  if (!ref.current) {
    throw new Error('analytics breakdowns did not render');
  }
  renderers.push(ref.current);
  return ref.current;
}

function collectText(node: unknown): string[] {
  if (node === null || node === undefined) {
    return [];
  }
  if (typeof node === 'string' || typeof node === 'number') {
    return [String(node)];
  }
  if (Array.isArray(node)) {
    return node.flatMap(child => collectText(child));
  }
  if (typeof node === 'object' && 'children' in node) {
    return collectText(node.children);
  }
  return [];
}

function texts(renderer: TestRenderer.ReactTestRenderer): string[] {
  return collectText(renderer.toJSON());
}

function rects(renderer: TestRenderer.ReactTestRenderer) {
  return renderer.root.findAll(node => String(node.type) === 'Rect');
}

function rectByFill(
  renderer: TestRenderer.ReactTestRenderer,
  fill: string,
  width?: number
): TestRenderer.ReactTestInstance | undefined {
  return rects(renderer).find(
    node => node.props.fill === fill && (width === undefined || Number(node.props.width) === width)
  );
}

afterEach(() => {
  act(() => {
    for (const renderer of renderers.splice(0)) {
      renderer.unmount();
    }
  });
  layoutDirection.isRTL = false;
});

describe('AnalyticsBreakdowns populated data', () => {
  it('renders every breakdown section and sorts change types by count then value', () => {
    const renderer = mount(HAPPY);
    const text = texts(renderer);

    expect(text).toContain('Change characteristics');
    expect(text).toContain('AI-estimated impact');
    expect(text).toContain('Complexity');
    expect(text).toContain('Change type');
    expect(text).toContain('Findings by model');
    expect(text).toContain('Code Reviewer models');
    expect(text).toContain('Finding taxonomy');
    expect(text).toContain('Categories');
    expect(text).toContain('Security concern classes');
    expect(text).toContain('Authentication and access');
    expect(text).toContain('Data protection');
    expect(text).toContain('claude-sonnet-4');
    expect(text).not.toContain('anthropic/claude-sonnet-4');
    expect(text).toContain('Reviews: 8');
    expect(text).toContain('Reviews: 1');
    expect(text).toContain('Low confidence: 1');

    expect(text.indexOf('Feature')).toBeLessThan(text.indexOf('Bug fix'));
    expect(text.indexOf('Bug fix')).toBeLessThan(text.indexOf('Refactor'));
    expect(text.indexOf('Refactor')).toBeLessThan(text.indexOf('Documentation'));
  });

  it('uses the theme tokens for distribution and severity bars', () => {
    const renderer = mount({
      ...HAPPY,
      modelBreakdown: [],
      findingBreakdown: [],
      securityBreakdown: [
        { value: 'auth_access', total: 3, critical: 1, warning: 1, suggestion: 1 },
      ],
    });
    const fills = new Set(rects(renderer).map(node => node.props.fill));

    expect(fills).toContain(THEME.ringTrack);
    expect(fills).toContain(THEME.info);
    expect(fills).toContain(THEME.warn);
    expect(fills).toContain(THEME.destructive);
    expect(fills).toContain(THEME.good);
    expect(fills).toContain(THEME.mutedForeground);
  });
});

describe('AnalyticsBreakdowns reviewer model states', () => {
  it('renders a single formatted model name line for one model', () => {
    const renderer = mount({ ...HAPPY, modelBreakdown: HAPPY.modelBreakdown.slice(0, 1) });
    const text = texts(renderer);

    expect(text).toContain('Code Reviewer model: claude-sonnet-4');
    expect(text).not.toContain('Findings by model');
    expect(text).not.toContain('Code Reviewer models');
  });

  it('falls back to the unavailable copy for one unnamed model', () => {
    const row = HAPPY.modelBreakdown[0];
    if (!row) {
      throw new Error('missing model fixture');
    }
    const renderer = mount({
      ...HAPPY,
      modelBreakdown: [{ ...row, model: null }],
    });

    expect(texts(renderer)).toContain('Code Reviewer model: Model metadata unavailable');
  });

  it('renders nothing for the reviewer-model section when there are no models', () => {
    const renderer = mount({ ...HAPPY, modelBreakdown: [] });
    const text = texts(renderer);

    expect(text).not.toContain('Findings by model');
    expect(text).not.toContain('Code Reviewer models');
    expect(text.some(entry => entry.startsWith('Code Reviewer model:'))).toBe(false);
  });
});

describe('AnalyticsBreakdowns empty states', () => {
  it('shows localized empty copy in change type and finding categories cards', () => {
    const renderer = mount({
      ...HAPPY,
      impactBreakdown: { ...HAPPY.impactBreakdown, changeTypes: [] },
      findingBreakdown: [],
      securityBreakdown: [],
    });
    const text = texts(renderer);

    expect(text).toContain('No change types in this selection.');
    expect(text).toContain(
      'No Code Review Findings were raised in captured results for this selection.'
    );
    expect(text).not.toContain('Security concern classes');
  });
});

describe('AnalyticsBreakdowns severity accessibility', () => {
  it('summarizes all severities while showing only non-zero segments', () => {
    const renderer = mount({
      ...HAPPY,
      modelBreakdown: [],
      findingBreakdown: [{ value: 'security', total: 3, critical: 1, warning: 0, suggestion: 2 }],
      securityBreakdown: [],
    });

    const row = renderer.root.findAll(
      node =>
        String(node.type) === 'View' &&
        typeof node.props.accessibilityLabel === 'string' &&
        node.props.accessibilityLabel.startsWith('Security, Findings: 3, Critical 1')
    )[0];
    expect(row?.props.accessible).toBe(true);
    expect(row?.props.accessibilityLabel).toBe(
      'Security, Findings: 3, Critical 1, Warning 0, Suggestion 2'
    );
    expect(texts(renderer)).toContain('Critical 1 / Suggestion 2');
    expect(texts(renderer)).not.toContain('Critical 1 / Warning 0 / Suggestion 2');

    const svgs = renderer.root.findAll(node => String(node.type) === 'Svg');
    expect(svgs.length).toBeGreaterThan(0);
    for (const svg of svgs) {
      expect(svg.props.accessibilityElementsHidden).toBe(true);
      expect(svg.props.importantForAccessibility).toBe('no');
    }

    const rowRects = row?.findAll(node => String(node.type) === 'Rect') ?? [];
    expect(rowRects.map(node => node.props.fill)).toEqual([
      THEME.ringTrack,
      THEME.destructive,
      THEME.good,
    ]);
  });
});

describe('AnalyticsBreakdowns right-to-left geometry', () => {
  const RTL_DATA: AnalyticsBreakdownData = {
    impactBreakdown: {
      impact: { low: 2, medium: 4, high: 0, unclassified: 0 },
      complexity: [],
      changeTypes: [],
    },
    modelBreakdown: [],
    findingBreakdown: [],
    securityBreakdown: [{ value: 'auth_access', total: 2, critical: 1, warning: 0, suggestion: 1 }],
  };

  it('places the distribution bar fill at the mirrored edge in right-to-left', () => {
    layoutDirection.isRTL = false;
    const ltr = mount(RTL_DATA);
    expect(rectByFill(ltr, THEME.info, 50)?.props.x).toBe(0);

    layoutDirection.isRTL = true;
    const rtl = mount(RTL_DATA);
    expect(rectByFill(rtl, THEME.info, 50)?.props.x).toBe(50);
  });

  it('places stacked severity segments on the mirrored axis in right-to-left', () => {
    layoutDirection.isRTL = false;
    const ltr = mount(RTL_DATA);
    expect(rectByFill(ltr, THEME.destructive, 50)?.props.x).toBe(0);
    expect(rectByFill(ltr, THEME.good, 50)?.props.x).toBe(50);

    layoutDirection.isRTL = true;
    const rtl = mount(RTL_DATA);
    expect(rectByFill(rtl, THEME.destructive, 50)?.props.x).toBe(50);
    expect(rectByFill(rtl, THEME.good, 50)?.props.x).toBe(0);
  });
});
