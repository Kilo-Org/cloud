/* eslint-disable max-lines, typescript-eslint/no-deprecated -- DOM-free mounted React Native layout regression tests: one mock harness mounts every row shape, its trailing variants and its note line. */
import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { type LucideIcon } from '@/components/ui/icons';
import { formatList } from '@/lib/format';
import { darkColors, lightColors } from '@/lib/hooks/theme-colors.generated';
import { act, TestRenderer } from '@/test/renderer';
import { contrastRatio } from '@/test/wcag-contrast.test-helpers';

import { PreferenceRow } from './preference-row';

const schemeState = vi.hoisted(() => ({ current: 'light' as 'light' | 'dark' }));
// The shared switch paints its own muted pair on Android only: iOS fades a
// disabled `UISwitch` itself, so the row's light override yields on both.
const platformState = vi.hoisted(() => ({ os: 'ios' as 'ios' | 'android' }));

vi.mock('react-native', () => ({
  Platform: {
    get OS() {
      return platformState.os;
    },
  },
  ActivityIndicator: 'ActivityIndicator',
  I18nManager: { isRTL: false },
  Pressable: 'Pressable',
  Switch: 'Switch',
  Text: 'Text',
  View: 'View',
  useColorScheme: () => schemeState.current,
}));
vi.mock('@rn-primitives/slot', () => ({ Text: 'Slot.Text' }));
vi.mock('@/components/ui/activity-indicator', () => ({
  ActivityIndicator: 'ActivityIndicator',
}));
// A switch row renders no chevron or check mark; the frame imports the marks
// for its other trailing variants, so this suite stubs them out of its graph.
vi.mock('@/components/ui/row-check', () => ({ RowCheck: 'RowCheck' }));
vi.mock('@/components/ui/row-chevron', () => ({ RowChevron: 'RowChevron' }));
// A flip ticks the selection haptic; the native module is out of this graph.
const haptics = vi.hoisted(() => ({ selectionHaptic: vi.fn() }));
vi.mock('@/lib/haptics', () => haptics);
// The real palettes, so the switch-colour assertions below hold the token pairs
// the screen actually renders rather than values invented for the test. The
// import has to be dynamic: `vi.mock` factories are hoisted above this file's
// static imports, so a top-level `import` of the palette would not be
// initialized when the factory runs.
vi.mock('@/lib/hooks/use-theme-colors', async () => {
  const palette = await import('@/lib/hooks/theme-colors.generated');
  return {
    useThemeColors: () =>
      schemeState.current === 'dark' ? palette.darkColors : palette.lightColors,
  };
});

/** The row's icon prop takes a Lucide component; this stub renders nothing, and
 * the tile assertions read the element's own size and colour. */
const Icon = (() => null) as unknown as LucideIcon;

let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;

function renderRow(props: {
  value: boolean;
  disabled?: boolean;
  busy?: boolean;
  onValueChange: (next: boolean) => void;
  resolveValue?: () => boolean;
  title?: string;
  subtitle?: string;
  subtitleNumberOfLines?: number | 'all';
  note?: string;
  accessibilityLabel?: string;
  inactiveSubtitle?: string;
  testID?: string;
  icon?: LucideIcon;
}) {
  act(() => {
    const element = createElement(PreferenceRow, {
      icon: Icon,
      title: 'Let Kilo change app settings',
      subtitle: 'Applies to theme, language, notifications, models and the rest of Preferences.',
      disabled: false,
      ...props,
    });
    if (renderer) {
      renderer.update(element);
    } else {
      renderer = TestRenderer.create(element);
    }
  });
  if (!renderer) {
    throw new Error('Missing PreferenceRow renderer');
  }
  return renderer.root;
}

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
  schemeState.current = 'light';
  platformState.os = 'ios';
});

describe('PreferenceRow', () => {
  it('takes the contract row anatomy without owning a card', () => {
    const root = renderRow({ value: false, onValueChange: () => undefined });
    const outer = root.findAll(node => Object.is(node.type, 'View'))[0];
    const classes = String(outer?.props.className).split(' ');

    expect(classes).toEqual(expect.arrayContaining(['min-h-[48px]', 'px-4', 'py-3']));
    expect(classes.some(name => name.startsWith('rounded-') || name.startsWith('bg-'))).toBe(false);
  });

  it('moves the switch when the title is pressed, so a tap on the label is a tap on the control', () => {
    const seen: boolean[] = [];
    const root = renderRow({
      value: true,
      onValueChange: next => {
        seen.push(next);
      },
    });
    const label = root.find(node => Object.is(node.type, 'Pressable'));

    act(() => {
      (label.props.onPress as () => void)();
    });

    expect(seen).toEqual([false]);
  });

  it('moves the switch when the thumb is toggled, exactly once', () => {
    const seen: boolean[] = [];
    const root = renderRow({
      value: true,
      onValueChange: next => {
        seen.push(next);
      },
    });
    const toggle = root.find(node => Object.is(node.type, 'Switch'));

    act(() => {
      (toggle.props.onValueChange as (next: boolean) => void)(false);
    });

    expect(seen).toEqual([false]);
  });

  it('ticks the selection haptic once per flip on either control, never per store update', () => {
    haptics.selectionHaptic.mockClear();
    const root = renderRow({ value: false, onValueChange: () => undefined });

    const toggle = root.find(node => Object.is(node.type, 'Switch'));
    act(() => {
      (toggle.props.onValueChange as (next: boolean) => void)(true);
    });
    expect(haptics.selectionHaptic).toHaveBeenCalledTimes(1);

    // The switch's own flip ticks inside the row frame; tapping the title is
    // the same flip and answers the same way.
    const label = root.find(node => Object.is(node.type, 'Pressable'));
    act(() => {
      (label.props.onPress as () => void)();
    });
    expect(haptics.selectionHaptic).toHaveBeenCalledTimes(2);

    // A store write re-renders the row with a new value; it is not a flip.
    renderRow({ value: true, onValueChange: () => undefined });
    expect(haptics.selectionHaptic).toHaveBeenCalledTimes(2);
  });

  it('exposes the row as one switch carrying the title, subtitle and state', () => {
    const root = renderRow({
      value: true,
      onValueChange: () => undefined,
    });

    const switches = root.findAll(
      node =>
        typeof node.type === 'string' &&
        (node.type as string) === 'Switch' &&
        node.props.accessibilityLabel === 'Let Kilo change app settings'
    );

    const allSwitches = root.findAll(
      node => typeof node.type === 'string' && (node.type as string) === 'Switch'
    );
    expect(allSwitches).toHaveLength(1);

    expect(switches).toHaveLength(1);
    expect(switches[0]?.props.accessibilityHint).toBe(
      'Applies to theme, language, notifications, models and the rest of Preferences.'
    );
    expect(switches[0]?.props.accessibilityState).toEqual({
      disabled: false,
      busy: false,
      checked: true,
    });

    const pressable = root.find(node => Object.is(node.type, 'Pressable'));
    expect(pressable.props.accessible).toBe(false);
    expect(pressable.props.importantForAccessibility).toBe('no-hide-descendants');
  });

  it('flips the newest requested value, not the rendered one, on either control', () => {
    // The rendered value lags a store write. Three presses in a row must each
    // flip what the last one asked for, whichever control receives them.
    let requested = false;
    const seen: boolean[] = [];
    const root = renderRow({
      value: false,
      resolveValue: () => requested,
      onValueChange: next => {
        seen.push(next);
        requested = next;
      },
    });
    const label = root.find(node => Object.is(node.type, 'Pressable'));
    const toggle = root.find(node => Object.is(node.type, 'Switch'));

    act(() => {
      (label.props.onPress as () => void)();
      (toggle.props.onValueChange as (next: boolean) => void)(false);
      (label.props.onPress as () => void)();
    });

    expect(seen).toEqual([true, false, true]);
  });

  it('paints only the visible subtitle while reserving the other one invisibly', () => {
    const root = renderRow({
      value: false,
      subtitle: 'Applies now',
      inactiveSubtitle: 'Has no effect right now',
      onValueChange: () => undefined,
    });
    const textOf = (container: typeof root) =>
      container.findAll(node => Object.is(node.type, 'Text')).map(node => node.props.children);

    // The reservation holds both strings so the row can be as tall as either.
    const reservation = root.find(
      node => Object.is(node.type, 'View') && node.props.className === 'flex-row opacity-0'
    );
    expect(reservation.props.importantForAccessibility).toBe('no-hide-descendants');
    expect(reservation.props.accessibilityElementsHidden).toBe(true);
    expect(reservation.props.pointerEvents).toBe('none');
    expect(textOf(reservation)).toEqual(['Applies now', 'Has no effect right now']);

    // Only the visible copy is painted.
    const overlay = root.find(
      node => Object.is(node.type, 'View') && node.props.className === 'absolute inset-x-0 top-0'
    );
    expect(textOf(overlay)).toEqual(['Applies now']);

    const toggle = root.find(node => Object.is(node.type, 'Switch'));
    expect(toggle.props.accessibilityHint).toBe('Applies now');
  });

  it('stacks the two reserved copies so the taller one sets the row height', () => {
    const root = renderRow({
      value: false,
      subtitle: 'Short copy',
      inactiveSubtitle: 'A noticeably longer inactive subtitle that wraps further',
      onValueChange: () => undefined,
    });
    const copies = root
      .find(node => Object.is(node.type, 'View') && node.props.className === 'flex-row opacity-0')
      .findAll(node => Object.is(node.type, 'Text'));

    expect(copies.map(node => node.props.children)).toEqual([
      'Short copy',
      'A noticeably longer inactive subtitle that wraps further',
    ]);
    // Both are full width in one row; the second is pulled back over the first,
    // so the row is as tall as the taller copy instead of the sum.
    expect(copies[0]?.props.className).toContain('w-full');
    expect(copies[1]?.props.className).toContain('-ms-[100%]');
  });

  it('pins one line cap on every subtitle copy, capped or uncapped', () => {
    // The reserved pair and the visible overlay must carry the same cap: a
    // mismatched pair changes the row's height the moment the state flips.
    const subtitleCaps = (props: { subtitleNumberOfLines?: number | 'all' }) => {
      const root = renderRow({
        value: false,
        subtitle: 'Applies now',
        inactiveSubtitle: 'Has no effect right now',
        onValueChange: () => undefined,
        ...props,
      });
      // The title is `text-sm`; the subtitle copies are the `text-xs` ones.
      const subtitles = root.findAll(
        node => Object.is(node.type, 'Text') && String(node.props.className).includes('text-xs')
      );

      // Three subtitle copies plus the title, so a dropped branch fails here.
      expect(root.findAll(node => Object.is(node.type, 'Text'))).toHaveLength(4);
      expect(subtitles).toHaveLength(3);
      return subtitles.map(node => node.props.numberOfLines);
    };

    // An omitted cap paints every line.
    expect(subtitleCaps({})).toEqual([undefined, undefined, undefined]);

    // A number clamps the reserved and the visible copy alike.
    expect(subtitleCaps({ subtitleNumberOfLines: 2 })).toEqual([2, 2, 2]);

    // `'all'` states the same uncapped intent as the omitted prop.
    expect(subtitleCaps({ subtitleNumberOfLines: 'all' })).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
  });

  it('paints the note as a third, smaller muted line under the subtitle', () => {
    // A retiring model's date belongs to the model id, not to the subtitle's
    // sentence: it reads model, what the switch controls, then when it goes, and
    // takes the smaller muted face so it never competes with the title.
    const root = renderRow({
      value: true,
      title: 'openrouter',
      subtitle: 'Anthropic',
      note: 'Retires Nov 22',
      onValueChange: () => undefined,
    });
    const lines = root.findAll(node => Object.is(node.type, 'Text'));

    expect(lines.map(node => node.props.children)).toEqual([
      'openrouter',
      'Anthropic',
      'Retires Nov 22',
    ]);
    expect(String(lines[2]?.props.className)).toContain('text-muted-foreground');
    expect(String(lines[2]?.props.className)).toContain('text-xs');
    expect(String(lines[0]?.props.className)).not.toContain('text-xs');
  });

  it('gives the switch one spoken name, the title joined with the note', () => {
    // A reader who cannot see the third line would hear only the model id; the
    // retirement date joins it through the shared list formatter instead.
    const root = renderRow({
      value: true,
      title: 'openrouter',
      note: 'Retires Nov 22',
      onValueChange: () => undefined,
    });
    const toggle = root.find(node => Object.is(node.type, 'Switch'));

    expect(toggle.props.accessibilityLabel).toBe(
      formatList(['openrouter', 'Retires Nov 22'], 'en')
    );
  });

  it("joins the note to the caller's spoken override, never to the title", () => {
    const root = renderRow({
      value: true,
      title: 'openrouter',
      accessibilityLabel: 'Spend alerts for Acme',
      note: 'Retires Nov 22',
      onValueChange: () => undefined,
    });
    const toggle = root.find(node => Object.is(node.type, 'Switch'));
    const label = toggle.props.accessibilityLabel as string;

    expect(label).toBe(formatList(['Spend alerts for Acme', 'Retires Nov 22'], 'en'));
    expect(label).not.toContain('openrouter');
  });

  it('keeps a row without a note to its own lines and its unjoined name', () => {
    // The control case: the extra line exists only when a caller asks for it,
    // and the spoken name is exactly the title the row already showed.
    const root = renderRow({
      value: true,
      title: 'openrouter',
      subtitle: 'Anthropic',
      onValueChange: () => undefined,
    });
    const lines = root.findAll(node => Object.is(node.type, 'Text'));

    expect(lines.map(node => node.props.children)).toEqual(['openrouter', 'Anthropic']);
    expect(root.find(node => Object.is(node.type, 'Switch')).props.accessibilityLabel).toBe(
      'openrouter'
    );

    // An override is the whole name when there is no note to join.
    const overridden = renderRow({
      value: true,
      title: 'openrouter',
      subtitle: undefined,
      accessibilityLabel: 'Spend alerts for Acme',
      onValueChange: () => undefined,
    });
    expect(
      overridden.findAll(node => Object.is(node.type, 'Text')).map(node => node.props.children)
    ).toEqual(['openrouter']);
    expect(overridden.find(node => Object.is(node.type, 'Switch')).props.accessibilityLabel).toBe(
      'Spend alerts for Acme'
    );
  });

  it('draws its icon in the shared neutral tile, the column the neighbouring destination rows use', () => {
    // A switch row standing above a `ConfigureRow` in one list (Voice input:
    // gateway transcription over transcription model and language) must start
    // its title at the same x as those rows, which render `IconTile`. A bare
    // 18 px icon here left the first title 12 dp left of the others.
    const root = renderRow({ value: false, onValueChange: () => undefined });
    const tiles = root.findAll(
      node => typeof node.type === 'string' && String(node.props.className).includes('h-[30px]')
    );

    expect(tiles).toHaveLength(1);
    expect(tiles[0]?.props.className).toContain('w-[30px]');
    expect(tiles[0]?.props.className).toContain('bg-hair-soft');
    expect(tiles[0]?.props.className).toContain('border-border');

    const icon = tiles[0]?.find(node => Object.is(node.type, Icon));
    expect(icon?.props.size).toBe(16);
    expect(icon?.props.color).toBe(lightColors.secondaryForeground);
  });

  it('keeps the tile in place while the row is busy, so the title never moves', () => {
    const root = renderRow({ value: false, busy: true, onValueChange: () => undefined });
    const tiles = root.findAll(
      node => typeof node.type === 'string' && String(node.props.className).includes('h-[30px]')
    );

    expect(tiles).toHaveLength(1);
    expect(tiles[0]?.findAll(node => Object.is(node.type, 'ActivityIndicator'))).toHaveLength(1);
    expect(tiles[0]?.findAll(node => Object.is(node.type, Icon))).toHaveLength(0);
  });

  it('keeps an iconless busy row aligned by placing the spinner beside its switch', () => {
    const root = renderRow({
      value: true,
      busy: true,
      disabled: true,
      icon: undefined,
      onValueChange: () => undefined,
    });
    const tiles = root.findAll(
      node => typeof node.type === 'string' && String(node.props.className).includes('h-[30px]')
    );

    expect(tiles).toHaveLength(0);
    const spinners = root.findAll(node => Object.is(node.type, 'ActivityIndicator'));
    expect(spinners).toHaveLength(1);
    expect(spinners[0]?.props.accessible).toBe(false);
    const toggle = root.find(node => Object.is(node.type, 'Switch'));
    expect(toggle.props.disabled).toBe(true);
    expect(toggle.props.accessibilityState).toMatchObject({ busy: true, checked: true });
  });

  it('reserves the iconless spinner slot in both states so the title column never shifts', () => {
    const slotFor = (root: ReturnType<typeof renderRow>) =>
      root.findAll(
        node => Object.is(node.type, 'View') && String(node.props.className).includes('h-5 w-5')
      );

    const idle = renderRow({ value: true, icon: undefined, onValueChange: () => undefined });
    expect(slotFor(idle)).toHaveLength(1);
    expect(idle.findAll(node => Object.is(node.type, 'ActivityIndicator'))).toHaveLength(0);

    const busy = renderRow({
      value: true,
      busy: true,
      icon: undefined,
      onValueChange: () => undefined,
    });
    expect(slotFor(busy)).toHaveLength(1);
    expect(busy.findAll(node => Object.is(node.type, 'ActivityIndicator'))).toHaveLength(1);
  });

  it('keeps the light off switch at 3:1 against the row it sits on', () => {
    schemeState.current = 'light';
    const root = renderRow({ value: false, onValueChange: () => undefined });
    const toggle = root.find(node => Object.is(node.type, 'Switch'));
    const trackColor = toggle.props.trackColor as { false: string; true: string };
    const thumbColor = toggle.props.thumbColor as string;

    expect(trackColor.false).toBe(lightColors.mutedForeground);
    expect(trackColor.true).toBe(lightColors.primary);
    expect(contrastRatio(trackColor.false, lightColors.secondary)).toBeGreaterThanOrEqual(3);
    expect(contrastRatio(thumbColor, trackColor.false)).toBeGreaterThanOrEqual(3);
  });

  it('leaves the dark switch to the shared component, whose off grip is light', () => {
    // The dark pair belongs to the shared `Switch`: a `foreground` grip on the
    // muted ink. Passing the light scheme's pair here would paint a near-black
    // grip on the off track and lose the knob in the dark row.
    schemeState.current = 'dark';
    const root = renderRow({ value: false, onValueChange: () => undefined });
    const toggle = root.find(node => Object.is(node.type, 'Switch'));
    const trackColor = toggle.props.trackColor as { false: string; true: string };

    expect(toggle.props.thumbColor).toBe(darkColors.foreground);
    expect(trackColor.false).toBe(darkColors.mutedForeground);
    // The shared switch fills the dark on track with the muted olive, not the
    // brand yellow its accent token carries.
    expect(trackColor.true).toBe(darkColors.selection);
    expect(
      contrastRatio(toggle.props.thumbColor as string, trackColor.false)
    ).toBeGreaterThanOrEqual(3);
    expect(contrastRatio(trackColor.false, darkColors.secondary)).toBeGreaterThanOrEqual(3);
  });

  it('paints an unavailable row with the quiet pair instead of the accent', () => {
    // A dimmed title beside a full-strength accent track reads as both
    // unavailable and on, and Android folds the colours into the switch
    // drawables with no unavailable appearance of its own. The row therefore
    // yields the light override and lets the shared switch paint its quiet pair.
    schemeState.current = 'light';
    platformState.os = 'android';
    const root = renderRow({ value: true, disabled: true, onValueChange: () => undefined });
    const toggle = root.find(node => Object.is(node.type, 'Switch'));
    const trackColor = toggle.props.trackColor as { false: string; true: string };

    expect(trackColor.false).toBe(lightColors.ringTrack);
    expect(trackColor.true).toBe(lightColors.ringTrack);
    expect(toggle.props.thumbColor).toBe(lightColors.muted);
  });
});

describe('PreferenceRow test handle', () => {
  it("puts the caller's testID on the row container", () => {
    const row = renderRow({ value: true, onValueChange: () => undefined, testID: 'pref-1' }).find(
      node => typeof node.type === 'string' && node.props.testID === 'pref-1'
    );

    expect(row.type).toBe('View');
  });
});
