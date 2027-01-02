/* eslint-disable typescript-eslint/no-deprecated -- DOM-free mounted React Native layout regression tests. */
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Globe } from '@/components/ui/icons';
import { act, TestRenderer } from '@/test/renderer';

import { SystemFontScaleProvider } from '@/lib/font-scale/system-font-scale';

import { ConfigureRow } from './configure-row';

type WindowSnapshot = { width?: number; height: number; fontScale: number; scale: number };

const windowDims = vi.hoisted(() => {
  let raw: WindowSnapshot = { width: 390, height: 844, fontScale: 1, scale: 2 };
  let snapshot: WindowSnapshot = raw;
  const listeners = new Set<() => void>();
  const notify = () => {
    snapshot = { ...raw };
    for (const listener of listeners) {
      listener();
    }
  };
  return {
    get width() {
      return raw.width;
    },
    set width(next: number | undefined) {
      raw = { ...raw, width: next };
      notify();
    },
    get fontScale() {
      return raw.fontScale;
    },
    set fontScale(next: number) {
      raw = { ...raw, fontScale: next };
      notify();
    },
    get snapshot() {
      return snapshot;
    },
    set(patch: Partial<WindowSnapshot>) {
      raw = { ...raw, ...patch };
      notify();
    },
    reset() {
      raw = { width: 390, height: 844, fontScale: 1, scale: 2 };
      snapshot = raw;
      listeners.clear();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    listenerCount: () => listeners.size,
  };
});

const windowUsage = vi.hoisted(() => ({ useWindowDimensions: 0 }));

vi.mock('@/lib/haptics', () => ({ selectionHaptic: vi.fn() }));
vi.mock('@/lib/font-scale/native-font-scale', () => ({
  readLiveFontScale: () => null,
  subscribeToFontScale: () => null,
}));
vi.mock('react-native', async () => {
  const { useSyncExternalStore } = await import('react');
  return {
    AppState: { addEventListener: () => ({ remove: () => undefined }) },
    Pressable: 'Pressable',
    View: 'View',
    useWindowDimensions: () => {
      windowUsage.useWindowDimensions += 1;
      return useSyncExternalStore(
        listener => windowDims.subscribe(listener),
        () => windowDims.snapshot,
        () => windowDims.snapshot
      );
    },
  };
});
vi.mock('@/components/ui/icons', () => ({ Globe: 'Globe' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/directional-icons', () => ({
  DirectionalChevronRight: 'ChevronRight',
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({
    secondaryForeground: '#F2F0EB',
    mutedForeground: '#8A8680',
    destructive: '#F28B7A',
  }),
}));

/**
 * The account settings list (Language / Trusted hosts / Passkeys / Device
 * sessions) once hashed each row title into the agent hue ramp, so the list
 * showed three different accent tints (olive, blue, purple). Passkeys and
 * Device sessions collided on the same hue, so a test over three titles could
 * pass while a fourth row still rendered a hashed tint — every account row is
 * named here.
 */
const ACCOUNT_ROW_TITLES = ['Language', 'Trusted hosts', 'Passkeys', 'Device sessions'];

/** The Preferences hub rows all render through this same component. */
const PREFERENCES_HUB_ROW_TITLES = [
  'General',
  'Voice input',
  'Translate tool summaries',
  'Account',
  'Notifications',
];

let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;

function renderRow(
  props: {
    title?: string;
    /** The line under the title; `null` renders the row without one. */
    subtitle?: string | null;
    subtitleNumberOfLines?: number | 'all';
    tone?: 'good' | 'warn' | 'danger';
    disabled?: boolean;
    testID?: string;
    /** `false` renders the inert row a display-only row is: no Pressable at all. */
    pressable?: boolean;
  } = {}
) {
  act(() => {
    const element = createElement(ConfigureRow, {
      icon: Globe,
      title: props.title ?? 'General',
      ...(props.subtitle === null ? {} : { subtitle: props.subtitle ?? 'Transcribe' }),
      ...(props.subtitleNumberOfLines === undefined
        ? {}
        : { subtitleNumberOfLines: props.subtitleNumberOfLines }),
      ...(props.pressable === false ? {} : { onPress: () => undefined }),
      ...(props.tone === undefined ? {} : { tone: props.tone }),
      ...(props.disabled === undefined ? {} : { disabled: props.disabled }),
      ...(props.testID === undefined ? {} : { testID: props.testID }),
    });
    if (renderer) {
      renderer.update(element);
    } else {
      renderer = TestRenderer.create(element);
    }
  });
  if (!renderer) {
    throw new Error('Missing ConfigureRow renderer');
  }
  return renderer.root;
}

/** The classes of the row body: the one element that carries the row padding. */
function rowClasses(root: TestRenderer.ReactTestInstance): string[] {
  const body = root.find(
    node => typeof node.props.className === 'string' && node.props.className.includes('py-3')
  );
  return String(body.props.className).split(' ');
}

/** The shared icon tile and its stroke for the mounted row. */
function tileOf(root: TestRenderer.ReactTestInstance): {
  tileClassName: string;
  iconColor: string;
} {
  const tile = root.find(
    node =>
      typeof node.props.className === 'string' && node.props.className.includes('h-[30px] w-[30px]')
  );
  const icon = root.find(node => Object.is(node.type, 'Globe'));
  return {
    tileClassName: tile.props.className as string,
    iconColor: icon.props.color as string,
  };
}

let rowRenders = 0;

function CountingIcon() {
  rowRenders += 1;
  return createElement('Icon');
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  windowDims.reset();
  windowUsage.useWindowDimensions = 0;
  rowRenders = 0;
});
afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
  windowDims.reset();
});

function allRowClasses(root: TestRenderer.ReactTestInstance): string[][] {
  return root
    .findAll(
      node => typeof node.props.className === 'string' && node.props.className.includes('py-3')
    )
    .map(node => String(node.props.className).split(' '));
}

function renderRowsInProvider(titles: string[]): TestRenderer.ReactTestRenderer {
  const created: { current?: TestRenderer.ReactTestRenderer } = {};
  act(() => {
    created.current = TestRenderer.create(
      createElement(
        SystemFontScaleProvider,
        undefined,
        titles.map(title =>
          createElement(ConfigureRow, {
            key: title,
            icon: CountingIcon,
            title,
            subtitle: 'Transcribe',
            onPress: () => undefined,
          })
        )
      )
    );
  });
  if (!created.current) {
    throw new Error('Missing ConfigureRow provider renderer');
  }
  return created.current;
}

describe('ConfigureRow shared narrow layout', () => {
  it('shares one window subscription and skips same-bucket width updates', () => {
    const rows = renderRowsInProvider(['Language', 'General', 'Account']);
    expect(windowUsage.useWindowDimensions).toBe(1);
    expect(windowDims.listenerCount()).toBe(1);
    expect(rowRenders).toBe(3);
    expect(allRowClasses(rows.root).every(classes => classes.includes('flex-row'))).toBe(true);

    act(() => {
      windowDims.set({ width: 500 });
    });
    act(() => {
      windowDims.set({ width: 241 });
    });
    expect(rowRenders).toBe(3);
    expect(windowDims.listenerCount()).toBe(1);

    act(() => {
      windowDims.set({ width: 239 });
    });
    expect(rowRenders).toBe(6);
    expect(allRowClasses(rows.root).every(classes => !classes.includes('flex-row'))).toBe(true);

    act(() => {
      windowDims.set({ width: 160 });
    });
    expect(rowRenders).toBe(6);

    act(() => {
      windowDims.set({ width: 240 });
    });
    expect(rowRenders).toBe(9);
    expect(allRowClasses(rows.root).every(classes => classes.includes('flex-row'))).toBe(true);

    act(() => {
      windowDims.set({ width: 900 });
    });
    expect(rowRenders).toBe(9);

    act(() => {
      rows.unmount();
    });
    expect(windowDims.listenerCount()).toBe(0);
  });

  it('keeps the standard layout for an unknown width and stacks below the threshold', () => {
    windowDims.set({ width: undefined });
    const rows = renderRowsInProvider(['Language', 'General']);
    expect(allRowClasses(rows.root).every(classes => classes.includes('flex-row'))).toBe(true);

    act(() => {
      windowDims.set({ width: 239 });
    });
    expect(allRowClasses(rows.root).every(classes => !classes.includes('flex-row'))).toBe(true);

    act(() => {
      rows.unmount();
    });
  });

  it('stays reactive to window width outside the root provider', () => {
    expect(rowClasses(renderRow({ title: 'Language' }))).toContain('flex-row');

    act(() => {
      windowDims.set({ width: 160 });
    });
    expect(rowClasses(renderRow({ title: 'Language' }))).not.toContain('flex-row');

    act(() => {
      windowDims.set({ width: 240 });
    });
    expect(rowClasses(renderRow({ title: 'Language' }))).toContain('flex-row');
  });
});

describe('ConfigureRow mounted layout', () => {
  it('stacks the icon above the title in a narrow window', () => {
    windowDims.width = 160;
    const classes = rowClasses(renderRow());
    expect(classes).toEqual(expect.arrayContaining(['gap-2', 'py-3']));
    expect(classes).not.toContain('flex-row');
  });

  it('keeps the side-by-side row at phone widths', () => {
    const classes = rowClasses(renderRow());
    expect(classes).toEqual(expect.arrayContaining(['flex-row', 'items-center', 'gap-3']));
    expect(classes).not.toContain('gap-2');
  });

  it('takes the contract row anatomy', () => {
    const classes = rowClasses(renderRow());
    expect(classes).toEqual(expect.arrayContaining(['min-h-[48px]', 'px-4', 'py-3']));
    expect(classes.some(name => name.startsWith('border-'))).toBe(false);
  });

  it('still stacks at the large-font-scale threshold', () => {
    windowDims.fontScale = 1.8;
    expect(rowClasses(renderRow())).not.toContain('flex-row');
  });
});

describe('ConfigureRow icon tile', () => {
  it.each(ACCOUNT_ROW_TITLES)('gives the %s account row the shared neutral tile', title => {
    const row = tileOf(renderRow({ title }));

    expect(row.tileClassName).toContain('bg-hair-soft');
    expect(row.tileClassName).toContain('border-border');
    expect(row.tileClassName).not.toContain('agent-');
    expect(row.iconColor).toBe('#F2F0EB');
  });

  it('gives the account and Preferences hub rows one identical tile', () => {
    const tiles = [...ACCOUNT_ROW_TITLES, ...PREFERENCES_HUB_ROW_TITLES].map(
      title => tileOf(renderRow({ title })).tileClassName
    );

    expect(new Set(tiles).size).toBe(1);
  });

  it('still lets a semantic tone override the neutral tile', () => {
    const neutral = tileOf(renderRow({ title: 'Language' }));
    const danger = tileOf(renderRow({ title: 'Language', tone: 'danger' }));

    expect(danger.tileClassName).toContain('bg-danger-tile-bg');
    expect(danger.iconColor).toBe('#F28B7A');
    expect(danger.iconColor).not.toBe(neutral.iconColor);
  });
});

/** The mounted subtitle node: the single text node painted with `content`. */
function subtitleNodeOf(
  root: TestRenderer.ReactTestInstance,
  content: string
): TestRenderer.ReactTestInstance {
  return root.find(
    candidate => Object.is(candidate.type, 'Text') && Object.is(candidate.props.children, content)
  );
}

describe('ConfigureRow subtitle line cap', () => {
  // The subtitle is one line of `text-xs`. Uncapped, a single unbreakable token
  // (an email, a host name) cannot wrap on Android and is hard-clipped at the
  // row edge with no ellipsis, while a long sentence grows the row past its
  // neighbours, so the cap is the row's own default and a caller whose subtitle
  // is prose opts into the second line.
  it('caps a subtitle the caller does not size', () => {
    expect(subtitleNodeOf(renderRow(), 'Transcribe').props.numberOfLines).toBe(1);
  });

  it('gives a caller-sized subtitle the second line it asks for', () => {
    const node = subtitleNodeOf(renderRow({ subtitleNumberOfLines: 2 }), 'Transcribe');

    expect(node.props.numberOfLines).toBe(2);
  });

  it('leaves the subtitle uncapped when the caller asks for every line', () => {
    const node = subtitleNodeOf(renderRow({ subtitleNumberOfLines: 'all' }), 'Transcribe');

    expect(node.props.numberOfLines).toBeUndefined();
  });

  it('renders no subtitle line at all when the row has no subtitle', () => {
    const texts = renderRow({ subtitle: null }).findAll(node => Object.is(node.type, 'Text'));

    expect(texts.map(node => node.props.children)).toEqual(['General']);
  });
});

/** The mounted text node carrying `content`. */
function textOf(root: TestRenderer.ReactTestInstance, content: string): string[] {
  const node = root.find(
    candidate => Object.is(candidate.type, 'Text') && Object.is(candidate.props.children, content)
  );
  return String(node.props.className).split(' ');
}

describe('ConfigureRow disabled cue', () => {
  it('dims a disabled row by token, never by row opacity', () => {
    expect(rowClasses(renderRow({ disabled: true }))).not.toContain('opacity-50');
    expect(rowClasses(renderRow())).not.toContain('opacity-50');
  });

  it('puts a disabled title on the muted ink and an enabled one on the foreground', () => {
    const disabled = textOf(renderRow({ disabled: true }), 'General');
    const enabled = textOf(renderRow(), 'General');

    expect(disabled).toContain('text-muted-foreground');
    expect(disabled).not.toContain('text-foreground');
    expect(enabled).toContain('text-foreground');
    expect(textOf(renderRow({ disabled: true }), 'Transcribe')).toContain('text-muted-foreground');
  });

  it('strokes a disabled icon with the muted ink and keeps the enabled one on its hue', () => {
    const disabled = tileOf(renderRow({ disabled: true }));
    const enabled = tileOf(renderRow());

    expect(disabled.iconColor).toBe('#8A8680');
    expect(enabled.iconColor).toBe('#F2F0EB');
    // The tile chrome is the row's own low-alpha tint in both states, so the
    // disabled row does not change size or band.
    expect(disabled.tileClassName).toBe(enabled.tileClassName);
  });

  it('keeps a disabled row non-tappable: no chevron and the disabled state', () => {
    const root = renderRow({ disabled: true });

    expect(root.findAllByType('ChevronRight' as never)).toHaveLength(0);
    expect(
      root.find(
        node => Object.is(node.type, 'Pressable') && node.props.accessibilityRole === 'button'
      ).props.accessibilityState
    ).toEqual({ disabled: true });
    expect(renderRow().findAllByType('ChevronRight' as never)).toHaveLength(1);
  });

  // The state belongs to the element that owns the accessible role. The inner
  // layout View has no role and is never a stop a reader reaches, so a state on
  // it announces disablement nowhere while making a second copy that can drift
  // from the Pressable's.
  it('declares the disabled state once, on the Pressable that owns the role', () => {
    const root = renderRow({ disabled: true });
    const withState = root.findAll(node => node.props.accessibilityState !== undefined);

    expect(withState).toHaveLength(1);
    expect(withState[0]?.type).toBe('Pressable');
    expect(withState[0]?.props.accessibilityRole).toBe('button');
  });

  it('declares no interactive state on an inert row', () => {
    const root = renderRow({ disabled: true, pressable: false });

    // No onPress means no Pressable: the row is one plain View, and it carries
    // no state of its own to announce from a node a reader never reaches.
    expect(root.findAllByType('Pressable' as never)).toHaveLength(0);
    expect(root.findAll(node => node.props.accessibilityState !== undefined)).toHaveLength(0);
  });
});

describe('ConfigureRow test handle', () => {
  it("puts the caller's testID on the tappable row", () => {
    const control = renderRow({ testID: 'configure-1' }).find(node =>
      Object.is(node.type, 'Pressable')
    );

    expect(control.props.testID).toBe('configure-1');
  });

  it('puts it on the inert row, which has no Pressable', () => {
    const root = renderRow({ testID: 'configure-2', pressable: false });
    const row = root.find(
      node => typeof node.type === 'string' && node.props.testID === 'configure-2'
    );

    expect(row.type).toBe('View');
  });
});
