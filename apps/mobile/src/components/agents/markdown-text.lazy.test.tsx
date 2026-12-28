import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { describe, expect, it, vi } from 'vitest';

import { MarkdownText } from './markdown-text';

// Counts module evaluation so an eager import fails before the first render.
const mermaidModule = vi.hoisted(() => ({ initializations: 0 }));

vi.mock('./markdown-mermaid', () => {
  mermaidModule.initializations += 1;
  return {
    MarkdownMermaid: (props: { source: string }) => createElement('MarkdownMermaid', props),
  };
});

const rnStub = vi.hoisted(() => ({
  View: 'View',
  Text: 'Text',
  Pressable: 'Pressable',
  Alert: { alert: vi.fn() },
  Platform: { OS: 'ios', select: (values: { ios?: unknown }) => values.ios },
  useWindowDimensions: () => ({ width: 320, height: 640 }),
  StyleSheet: {
    create: <T,>(styles: T) => styles,
    flatten: (style: unknown) => style,
    hairlineWidth: 1,
  },
  I18nManager: { isRTL: false },
}));

vi.mock('react-native', () => rnStub);
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/i18n', () => ({ i18n: { language: 'en', t: (key: string) => key } }));
vi.mock('@/components/ui/icons', () => ({
  ChevronDown: 'ChevronDown',
  ChevronUp: 'ChevronUp',
  Clipboard: 'Clipboard',
  AlertCircle: 'AlertCircle',
  RotateCcw: 'RotateCcw',
}));
vi.mock('@/lib/hooks/use-theme-colors', () => {
  const colors = {
    background: '#f4f4f4',
    foreground: '#111111',
    mutedForeground: '#666666',
    muted: '#eeeeee',
    border: '#cccccc',
    card: '#ffffff',
    primaryForeground: '#ffffff',
    primary: '#111111',
    accentSoftForeground: '#111111',
    accentSoft: '#eeeeee',
  };
  return { useThemeColors: () => colors };
});
vi.mock('@native-html/render', () => ({
  default: 'RenderHTML',
  defaultHTMLElementModels: {
    details: { extend: () => ({}) },
    summary: { extend: () => ({}) },
  },
  HTMLContentModel: { block: 'block' },
  TChildrenRenderer: 'TChildrenRenderer',
  TNodeChildrenRenderer: 'TNodeChildrenRenderer',
}));
vi.mock('./markdown-enriched', () => ({ MarkdownEnriched: 'MarkdownEnriched' }));
vi.mock('./markdown-code-fence', () => ({ MarkdownCodeFence: 'MarkdownCodeFence' }));
vi.mock('./markdown-html-details', () => ({ HtmlDetails: 'HtmlDetails' }));
vi.mock('./markdown-image', () => ({ MarkdownImage: 'MarkdownImage' }));
vi.mock('./markdown-image-confirm', () => ({
  isMarkdownImageLoadAllowed: () => false,
  requestMarkdownImageTrust: vi.fn(),
  subscribeMarkdownImageLoadAllowed: () => () => undefined,
}));
vi.mock('./markdown-link', () => ({
  getLinkAccessibilityActions: () => undefined,
  resolveLinkAccessibilityLabel: (_children: unknown, _href: string, title?: string) =>
    title ?? 'link',
}));
vi.mock('./markdown-link-confirm', () => ({ confirmAndOpenMarkdownLink: vi.fn() }));

const EnrichedType = 'MarkdownEnriched' as never;
const CodeFenceType = 'MarkdownCodeFence' as never;
const MermaidType = 'MarkdownMermaid' as never;
const ViewType = 'View' as never;

const CLOSED_FENCE = 'Before\n\n```mermaid\ngraph TD\n  A --> B\n```\n\nAfter';
const OPEN_FENCE = 'Before\n\n```mermaid\ngraph TD\n  A --> B';

type EnrichedProps = { value: string };
type CodeFenceProps = { code: string; language: string | null };
type MermaidProps = { source: string };
type PlaceholderProps = {
  className?: string;
  style?: { height?: number; backgroundColor?: string };
};

function placeholderNodes(renderer: TestRenderer.ReactTestRenderer) {
  return renderer.root
    .findAllByType(ViewType)
    .filter(node => (node.props as PlaceholderProps).style?.height === 48);
}

function codeFenceProps(renderer: TestRenderer.ReactTestRenderer): CodeFenceProps[] {
  return renderer.root.findAllByType(CodeFenceType).map(({ props }) => {
    const { code, language } = props as CodeFenceProps;
    return { code, language };
  });
}

async function mount(element: ReturnType<typeof createElement>) {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  await act(async () => {
    await Promise.resolve();
    ref.current = TestRenderer.create(element);
  });
  if (!ref.current) {
    throw new Error('renderer was not created');
  }
  return ref.current;
}

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });
  });
}

describe('MarkdownText diagram module loading', () => {
  it('leaves the diagram module uninitialized for ordinary markdown', async () => {
    const renderer = await mount(createElement(MarkdownText, { value: 'Plain **markdown**' }));

    expect(mermaidModule.initializations).toBe(0);
    expect(renderer.root.findAllByType(EnrichedType).length).toBe(1);
    expect(renderer.root.findAllByType(MermaidType)).toHaveLength(0);
    act(() => {
      renderer.unmount();
    });
  });

  it('leaves the diagram module uninitialized while a mermaid fence is streaming', async () => {
    const renderer = await mount(createElement(MarkdownText, { value: OPEN_FENCE }));

    expect(mermaidModule.initializations).toBe(0);
    expect(codeFenceProps(renderer)).toEqual([
      { code: 'graph TD\n  A --> B', language: 'mermaid' },
    ]);
    expect(renderer.root.findAllByType(MermaidType)).toHaveLength(0);
    act(() => {
      renderer.unmount();
    });
  });

  it('keeps the transcript mounted under a diagram placeholder until a closed fence loads', async () => {
    const renderer = await mount(createElement(MarkdownText, { value: OPEN_FENCE }));

    act(() => {
      renderer.update(createElement(MarkdownText, { value: CLOSED_FENCE }));
    });

    expect(placeholderNodes(renderer)).toHaveLength(1);
    expect(placeholderNodes(renderer)[0]?.props).toMatchObject({
      className: 'my-1 overflow-hidden rounded-lg',
      style: { height: 48, backgroundColor: '#f4f4f4' },
    });
    expect(
      renderer.root.findAllByType(EnrichedType).map(node => (node.props as EnrichedProps).value)
    ).toEqual(['Before\n\n', '\nAfter']);
    expect(renderer.root.findAllByType(MermaidType)).toHaveLength(0);

    await flush();

    expect(mermaidModule.initializations).toBe(1);
    expect(placeholderNodes(renderer)).toHaveLength(0);
    expect(
      renderer.root.findAllByType(MermaidType).map(node => (node.props as MermaidProps).source)
    ).toEqual(['graph TD\n  A --> B']);
    expect(codeFenceProps(renderer)).toHaveLength(0);
    expect(
      renderer.root.findAllByType(EnrichedType).map(node => (node.props as EnrichedProps).value)
    ).toEqual(['Before\n\n', '\nAfter']);
    act(() => {
      renderer.unmount();
    });
  });
});
