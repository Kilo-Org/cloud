/* eslint-disable typescript-eslint/no-deprecated -- DOM-free mounted React Native regression tests. */
import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as SessionIngestContracts from '@kilocode/session-ingest-contracts';

import '@/i18n';
import { KiloCommandRowView } from '@/components/profiles/kilo-command-row';
import { SWITCH_HOST_CLASS } from '@/lib/a11y/tap-target';
import { act, TestRenderer } from '@/test/renderer';

const sessionLive = vi.hoisted(() => ({
  inputLengths: [] as number[],
  actual: null as null | ((raw: unknown, limit: number) => string | null),
}));

vi.mock('@kilocode/session-ingest-contracts', async importOriginal => {
  const actual = await importOriginal<typeof SessionIngestContracts>();
  sessionLive.actual = actual.sessionLiveText;
  return {
    ...actual,
    sessionLiveText: (raw: unknown, limit: number) => {
      if (typeof raw === 'string') {
        sessionLive.inputLengths.push(raw.length);
      }
      return actual.sessionLiveText(raw, limit);
    },
  };
});
vi.mock('react-native', () => ({
  I18nManager: { isRTL: false },
  Platform: { OS: 'android' },
  Pressable: 'Pressable',
  Switch: 'Switch',
  Text: 'Text',
  View: 'View',
  useColorScheme: () => 'light',
}));
vi.mock('@rn-primitives/slot', () => ({ Text: 'Slot.Text' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({
    foreground: '#111111',
    mutedForeground: '#666666',
    mutedSoft: '#eeeeee',
    primary: '#000000',
    primaryForeground: '#ffffff',
  }),
}));
vi.mock('@/components/ui/icons', () => ({
  ChevronDown: 'ChevronDown',
  ChevronUp: 'ChevronUp',
  Pencil: 'Pencil',
  Terminal: 'Terminal',
  Trash2: 'Trash2',
}));

type RowProps = Parameters<typeof KiloCommandRowView>[0];

const PROPS: RowProps = {
  name: 'review',
  description: '',
  template: 'Review the diff',
  subtask: false,
  agent: '',
  model: '',
  enabled: true,
  isFirst: false,
  isLast: false,
  onToggle: () => undefined,
  onMoveUp: () => undefined,
  onMoveDown: () => undefined,
  onEdit: () => undefined,
  onDelete: () => undefined,
};

/**
 * A stored template as the row can receive it: a first line that opens with a
 * right-to-left override, then thousands of characters on later lines. The
 * server accepts up to 100,000 characters, so the row must not let one through.
 */
const FIRST_LINE = '\u202Efix the failing login test then explain the root cause in the summary';
const BODY = Array.from(
  { length: 340 },
  (_, index) => `body line ${index}: details the row never shows`
);
const LONG_TEMPLATE = [FIRST_LINE, ...BODY].join('\n');

/** The preview as the app's shared display helper bounds it: 40 characters with the ellipsis inside. */
const EXPECTED_PREVIEW = 'fix the failing login test then explain…';

let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;

function renderRow(overrides: Partial<RowProps> = {}) {
  act(() => {
    const element = createElement(KiloCommandRowView, { ...PROPS, ...overrides });
    if (renderer) {
      renderer.update(element);
    } else {
      renderer = TestRenderer.create(element);
    }
  });
  if (!renderer) {
    throw new Error('Missing KiloCommandRowView renderer');
  }
  return renderer.root;
}

/** Every text the mounted tree holds, in tree order: exactly what a screen reader walks. */
function accessibleTexts(root: TestRenderer.ReactTestInstance): string[] {
  return root
    .findAll(node => Object.is(node.type, 'Text'))
    .flatMap(node => node.children.filter((child): child is string => typeof child === 'string'));
}

/** The template preview node: the mono `text-xs` line under the command name. */
function previewNodes(root: TestRenderer.ReactTestInstance) {
  return root.findAll(node => {
    if (!Object.is(node.type, 'Text')) {
      return false;
    }
    const className = node.props.className;
    return (
      typeof className === 'string' &&
      className.includes('font-mono-medium') &&
      className.includes('text-xs')
    );
  });
}

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
  sessionLive.inputLengths.length = 0;
});

describe('KiloCommandRowView template preview', () => {
  it('draws and exposes only the bounded first line of a multi-KB template', () => {
    const root = renderRow({ template: LONG_TEMPLATE });

    expect(LONG_TEMPLATE.length).toBeGreaterThan(3000);

    const previews = previewNodes(root);
    expect(previews).toHaveLength(1);
    const [preview] = previews;
    expect(preview?.children).toEqual([EXPECTED_PREVIEW]);
    expect(preview?.props.numberOfLines).toBe(1);
    // Android reads a text view without this prop from the string it holds, so
    // the bounded preview is the whole accessible label.
    expect(preview?.props.accessibilityLabel).toBeUndefined();

    // Nothing else carries the body: the template never reaches the native text view whole.
    const texts = accessibleTexts(root);
    expect(texts.filter(text => text.includes('body line'))).toEqual([]);
    expect(texts.every(text => text.length <= 40)).toBe(true);
  });

  it('never passes a long single-line template to normalization whole', () => {
    const template = 'Review the diff and explain every failing test '
      .repeat(2500)
      .slice(0, 100_000);
    const root = renderRow({ template });

    expect(template).toHaveLength(100_000);
    expect(previewNodes(root)[0]?.children).toEqual([sessionLive.actual?.(template, 40)]);
    expect(sessionLive.inputLengths.length).toBeGreaterThan(0);
    expect(Math.max(...sessionLive.inputLengths)).toBeLessThanOrEqual(256);
  });

  it('stops widening once a prefix normalizes past the preview limit', () => {
    const template = `${'a'.repeat(41)}${'\u200B'.repeat(50_000)}`;
    const root = renderRow({ template });

    expect(previewNodes(root)[0]?.children).toEqual([`${'a'.repeat(39)}…`]);
    expect(sessionLive.inputLengths.length).toBeGreaterThan(0);
    expect(Math.max(...sessionLive.inputLengths)).toBeLessThanOrEqual(256);
  });

  it('widens the prefix past leading whitespace and format controls', () => {
    const visible = 'Review the diff then explain the failing login test';
    const template = `${' '.repeat(200)}\u202E${'\u200B'.repeat(200)}${visible}`;
    const root = renderRow({ template });

    expect(previewNodes(root)[0]?.children).toEqual([sessionLive.actual?.(template, 40)]);
    expect(sessionLive.inputLengths.every(length => length <= template.length)).toBe(true);
  });

  it('renders no preview for a joiner-only first line but shows text after leading joiners', () => {
    const joinersOnly = renderRow({ template: '\u200D'.repeat(300) });
    expect(previewNodes(joinersOnly)).toEqual([]);

    const withText = `${'\u200D'.repeat(10)}Review the diff`;
    const root = renderRow({ template: withText });
    expect(previewNodes(root)[0]?.children).toEqual([sessionLive.actual?.(withText, 40)]);
  });

  it('cuts an emoji or combining sequence at the preview edge without splitting it', () => {
    for (const cluster of ['\u{1F600}', 'e\u0301']) {
      const template = `${'\u200B'.repeat(100)}${'a'.repeat(38)}${cluster} tail`;
      const root = renderRow({ template });
      expect(previewNodes(root)[0]?.children).toEqual([sessionLive.actual?.(template, 40)]);
    }
  });

  it('keeps a short one-line template whole', () => {
    const root = renderRow({ template: 'Review the diff' });

    expect(previewNodes(root)[0]?.children).toEqual(['Review the diff']);
    expect(accessibleTexts(root).every(text => text.length <= 40)).toBe(true);
  });

  it('renders no preview for an empty or blank-only template', () => {
    for (const template of ['', '   ', '\n\n']) {
      const root = renderRow({ template });
      expect(previewNodes(root)).toEqual([]);
    }
  });

  it('keeps the switch and the row controls after the bounded preview', () => {
    const root = renderRow({ template: LONG_TEMPLATE });

    const [preview] = previewNodes(root);
    const [toggle] = root.findAll(node => Object.is(node.type, 'Switch'));
    const presses = root.findAll(node => Object.is(node.type, 'Pressable'));

    expect(toggle?.props.accessibilityLabel).toBe('/review');
    expect(presses.map(node => node.props.accessibilityLabel)).toEqual([
      'Move slash command review up',
      'Move slash command review down',
      'Edit slash command review',
      'Delete slash command review',
    ]);

    // Tree order is the reading order: the preview is bounded before the
    // controls that follow it are reached.
    const order = root.findAll(() => true);
    const positions = [preview, toggle, presses[0]].map(node =>
      node === undefined ? -1 : order.indexOf(node)
    );
    expect(positions.every(position => position >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((left, right) => left - right));
  });

  it('paints the slash name and leaves the switch as the row stop that speaks it', () => {
    const root = renderRow();

    const nameLines = root.findAll(
      node => Object.is(node.type, 'Text') && node.children.includes('/review')
    );
    expect(nameLines).toHaveLength(1);
    expect(nameLines[0]?.props).toMatchObject({
      accessible: false,
      importantForAccessibility: 'no',
    });

    const [toggle] = root.findAll(node => Object.is(node.type, 'Switch'));
    // The announced name is the label on screen, slash included.
    expect(toggle?.props.accessibilityLabel).toBe('/review');
  });

  it('holds the switch node inside a host at least as tall as its target', () => {
    const root = renderRow();

    // The switch renders the 44dp target on its own node and cancels the
    // overhang in layout. A host that took only that cancelled height would be
    // the parent a touch must land in, and Android delivers a touch only inside
    // the parent view, so the control would receive 27dp of its target. The
    // host is a plain `View`, so it is found by its class rather than as the
    // control's nearest element parent, which is the switch primitive.
    const hosts = root.findAll(node => node.props.className === SWITCH_HOST_CLASS);
    expect(hosts).toHaveLength(1);
    expect(hosts[0]?.findAll(node => Object.is(node.type, 'Switch'))).toHaveLength(1);
  });
});
