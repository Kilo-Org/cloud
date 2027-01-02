import { createElement } from 'react';
import { expect, it, vi } from 'vitest';

import { act, TestRenderer } from '@/test/renderer';
import { type BriefingReport } from '@/lib/agent-briefing';

import { BriefingSummary } from './briefing-summary';

// One report field matters here: the model the summary was written with. The
// rest satisfy the `BriefingReport` shape the card reads.
const report = {
  context: { organizationId: null },
  summary: {
    status: 'ready',
    text: 'Overnight work',
    model: 'model-a',
    costMicrodollars: 0,
    chargeStatus: 'settled',
    startedAt: null,
  },
} as unknown as Parameters<typeof BriefingSummary>[0]['report'];

const accessibilityMock = vi.hoisted(() => ({
  announceForAccessibility: vi.fn(),
}));

const platformMock = vi.hoisted((): { OS: 'android' | 'ios' } => ({ OS: 'android' }));

vi.mock('react-native', () => ({
  AccessibilityInfo: accessibilityMock,
  Platform: platformMock,
  View: 'View',
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: { model?: string; cost?: string }) =>
      values ? `${key}:${JSON.stringify(values)}` : key,
    i18n: { language: 'en' },
  }),
  // The shared `cn` helper reaches `@/i18n`, which installs this plugin at
  // module load. Partially mocked callers keep the real export instead.
  initReactI18next: { type: '3rdParty', init: () => undefined },
}));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/agent-briefing-format', () => ({ briefingMoney: () => '$0' }));
vi.mock('@/lib/agent-briefing-state', () => ({
  briefingSummaryBodyKey: (status: string) => `agentBriefing.${status}Body`,
  briefingSummaryStatusKey: () => 'agentBriefing.summary',
}));
vi.mock('@/lib/hooks/use-available-models', () => ({
  useAvailableModels: () => ({ models: [] }),
}));
vi.mock('@/lib/model-display-name', () => ({
  resolveCatalogModelName: (model: string) => `Named ${model}`,
}));

function isTextNode(node: TestRenderer.ReactTestInstance): boolean {
  return String(node.type) === 'Text';
}

function textsIn(renderer: TestRenderer.ReactTestRenderer): string[] {
  return renderer.root.findAll(isTextNode).map(node => String(node.props.children));
}

it('names the summary model with one interpolation, not two text parts', () => {
  const holder: { renderer?: TestRenderer.ReactTestRenderer } = {};
  act(() => {
    holder.renderer = TestRenderer.create(createElement(BriefingSummary, { report }));
  });
  const renderer = holder.renderer;
  if (!renderer) {
    throw new Error('Summary did not mount');
  }
  const texts = textsIn(renderer);
  expect(texts).toContain('agentBriefing.summaryModel:{"model":"Named model-a"}');
  expect(texts).not.toContain('common.model');
  act(() => {
    renderer.unmount();
  });
});

function reportWithStatus(
  status: BriefingReport['summary']['status']
): Parameters<typeof BriefingSummary>[0]['report'] {
  const next: Parameters<typeof BriefingSummary>[0]['report'] = {
    ...report,
    summary: { ...report.summary, status },
  };
  return next;
}

function statusNodesIn(renderer: TestRenderer.ReactTestRenderer): TestRenderer.ReactTestInstance[] {
  return renderer.root.findAll(
    node =>
      isTextNode(node) &&
      typeof node.props.children === 'string' &&
      node.props.children.startsWith('agentBriefing.') &&
      node.props.children.endsWith('Body')
  );
}

it('announces non-ready summary status through an Android polite live region', () => {
  platformMock.OS = 'android';
  accessibilityMock.announceForAccessibility.mockClear();
  const holder: { renderer?: TestRenderer.ReactTestRenderer } = {};
  act(() => {
    holder.renderer = TestRenderer.create(
      createElement(BriefingSummary, { report: reportWithStatus('pending') })
    );
  });
  const renderer = holder.renderer;
  if (!renderer) {
    throw new Error('Summary did not mount');
  }
  const statusNodes = statusNodesIn(renderer);
  expect(statusNodes).toHaveLength(1);
  expect(statusNodes[0]?.props.accessibilityLiveRegion).toBe('polite');
  expect(statusNodes[0]?.props.className).toContain('text-muted-foreground');
  expect(statusNodes[0]?.props.className).toContain('text-sm');
  expect(accessibilityMock.announceForAccessibility).not.toHaveBeenCalled();
  act(() => {
    renderer.unmount();
  });
});

it('announces non-ready summary status changes on iOS and stays silent for repeats and clearing', () => {
  platformMock.OS = 'ios';
  accessibilityMock.announceForAccessibility.mockClear();
  const holder: { renderer?: TestRenderer.ReactTestRenderer } = {};
  const mountReport = (status: BriefingReport['summary']['status']) =>
    act(() => {
      const element = createElement(BriefingSummary, { report: reportWithStatus(status) });
      if (!holder.renderer) {
        holder.renderer = TestRenderer.create(element);
      } else {
        holder.renderer.update(element);
      }
    });
  mountReport('pending');
  const renderer = holder.renderer;
  if (!renderer) {
    throw new Error('Summary did not mount');
  }
  expect(statusNodesIn(renderer)[0]?.props.accessibilityLiveRegion).toBeUndefined();
  expect(accessibilityMock.announceForAccessibility).toHaveBeenCalledTimes(1);
  expect(accessibilityMock.announceForAccessibility).toHaveBeenLastCalledWith(
    'agentBriefing.pendingBody'
  );

  mountReport('pending');
  expect(accessibilityMock.announceForAccessibility).toHaveBeenCalledTimes(1);

  mountReport('failed');
  expect(accessibilityMock.announceForAccessibility).toHaveBeenCalledTimes(2);
  expect(accessibilityMock.announceForAccessibility).toHaveBeenLastCalledWith(
    'agentBriefing.failedBody'
  );

  mountReport('ready');
  expect(accessibilityMock.announceForAccessibility).toHaveBeenCalledTimes(2);
  expect(statusNodesIn(renderer)).toHaveLength(0);
  act(() => {
    renderer.unmount();
  });
});
