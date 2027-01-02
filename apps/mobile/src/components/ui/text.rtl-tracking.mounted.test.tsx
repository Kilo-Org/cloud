import { createElement } from 'react';
import { type ReactTestInstance } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Eyebrow } from '@/components/ui/eyebrow';
import { Text } from '@/components/ui/text';
import {
  hostText,
  mountTextTree,
  unmountTextTree,
} from '@/components/ui/text.mounted.test-helpers';
import { NATURAL_LETTER_SPACING, RTL_WRITING_DIRECTION } from '@/lib/rtl-text';

const i18nManager = vi.hoisted(() => ({ isRTL: false }));
vi.mock('react-native', async () => {
  // A `vi.mock` factory runs before this file's imports are initialised, so the
  // shared flatten comes in dynamically. The primitive reads a caller's own base
  // direction through `StyleSheet.flatten` (`pinsTextDirection`).
  const { flattenStyle: flatten } = await import('@/test/style-sheet-mock');
  return {
    I18nManager: i18nManager,
    StyleSheet: { create: (styles: unknown) => styles, flatten },
    Text: 'Text',
  };
});
vi.mock('@rn-primitives/slot', () => ({ Text: 'Slot.Text' }));

function hostStyle(root: ReactTestInstance): Record<string, unknown>[] {
  const style = (hostText(root).props.style ?? []) as (Record<string, unknown> | undefined)[];
  return style.filter(entry => entry !== undefined);
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  i18nManager.isRTL = false;
});
afterEach(() => {
  unmountTextTree();
});

// The tracked classes a caller puts on a label: the bottom tab labels and any
// other `className`-supplied `tracking-*`. They stay on the element and the
// reset below zeroes their spacing wherever the script asks for it — a joined
// script in either direction, and any RTL script inside an RTL interface. The
// eyebrow variant and the section-header action own their Latin display
// treatment and drop it for RTL-script copy instead (see `Text`'s eyebrow
// variant).
const TRACKED_CLASSES = ['tracking-[1.5px]', 'tracking-[0.2px]'] as const;

// The Hebrew eyebrow copy from `he.json` (`home.agentSessions`). Hebrew is a
// shipped RTL locale and not Arabic script, so an RTL interface resets it while
// an LTR interface keeps its tracking (`containsJoinedScript` reads the joined
// scripts alone; `hasRtlScript` reads Hebrew too, for the mono family).
const HEBREW = 'פעילים עכשיו';
const MARK = '\u200F';
const MIXED = 'Bitbucket غير متصل. يمكن لمالكي المؤسسة ربطه.';

describe('Text tracked labels', () => {
  it.each(TRACKED_CLASSES)(
    'draws %s with no letter spacing while a tracked class stays on the element',
    trackedClass => {
      i18nManager.isRTL = true;
      const root = mountTextTree(createElement(Text, { className: trackedClass }, 'استكشف'));

      expect(hostText(root).props.className as string).toContain(trackedClass);
      expect(root.findAll(node => Object.is(node.type, 'Text'))).toHaveLength(1);
      expect(hostStyle(root)).toContainEqual(RTL_WRITING_DIRECTION);
      expect(hostStyle(root)).toContainEqual(NATURAL_LETTER_SPACING);
    }
  );

  it('resets a caller-tracked Hebrew label, not only Arabic', () => {
    i18nManager.isRTL = true;
    const root = mountTextTree(createElement(Text, { className: 'tracking-[0.2px]' }, HEBREW));

    expect(hostText(root).props.className as string).toContain('tracking-[0.2px]');
    expect(hostStyle(root)).toContainEqual(NATURAL_LETTER_SPACING);
  });

  it('drops the eyebrow Latin display treatment from Hebrew copy', () => {
    i18nManager.isRTL = true;
    const root = mountTextTree(createElement(Text, { variant: 'eyebrow' }, HEBREW));

    const className = hostText(root).props.className as string;
    expect(className.split(' ')).not.toContain('uppercase');
    expect(className).not.toContain('tracking');
    expect(hostStyle(root)).toContainEqual(NATURAL_LETTER_SPACING);
  });

  it('leaves no non-zero letter spacing on a tracked label in any class order', () => {
    i18nManager.isRTL = true;
    const root = mountTextTree(
      createElement(
        Text,
        { variant: 'eyebrow', className: 'grow tracking-[1.5px] text-primary' },
        'استكشف'
      )
    );

    expect(
      hostStyle(root)
        .map(entry => entry.letterSpacing)
        .filter(spacing => spacing !== undefined)
    ).toEqual([0]);
  });

  it('keeps the caller style after the RTL defaults', () => {
    i18nManager.isRTL = true;
    const callerStyle = { color: '#ff0000' };
    // RTL-script copy, the copy the merged rule resets (text.rtl-labels:
    // Latin labels keep their tracking); the caller style still lands last.
    const root = mountTextTree(
      createElement(Text, { className: 'tracking-[1.5px]', style: callerStyle }, 'استكشف')
    );

    expect(hostStyle(root)).toContainEqual(callerStyle);
    expect(hostStyle(root)).toContainEqual(NATURAL_LETTER_SPACING);
  });

  it('does not touch a tracked Latin label in an LTR interface', () => {
    i18nManager.isRTL = false;
    const root = mountTextTree(createElement(Text, { className: 'tracking-[1.5px]' }, 'Explore'));

    expect(hostText(root).props.className as string).toContain('tracking-[1.5px]');
    expect(hostText(root).props.style).toBeUndefined();
  });

  it('resets a joined script in an LTR interface too', () => {
    i18nManager.isRTL = false;
    const root = mountTextTree(createElement(Text, { className: 'tracking-[1.5px]' }, 'استكشف'));

    expect(hostText(root).props.className as string).toContain('tracking-[1.5px]');
    expect(hostStyle(root)).not.toContainEqual(RTL_WRITING_DIRECTION);
    expect(hostStyle(root)).toContainEqual(NATURAL_LETTER_SPACING);
  });

  it('keeps the tracking of a Hebrew label in an LTR interface, whose script does not join', () => {
    i18nManager.isRTL = false;
    const root = mountTextTree(createElement(Text, { className: 'tracking-[0.2px]' }, HEBREW));

    expect(hostText(root).props.className as string).toContain('tracking-[0.2px]');
    expect(hostText(root).props.style).toBeUndefined();
  });

  it('applies the same reset to the shared Eyebrow label, whose own display class is dropped for right-to-left script copy', () => {
    i18nManager.isRTL = true;
    const root = mountTextTree(createElement(Eyebrow, null, 'استكشف'));

    // Arabic-script copy drops the tracked class and the mono family in an RTL
    // interface (`withoutMonoFamily`): a zero letter spacing alone does not
    // keep a cursive script's joins (text.rtl-labels, text.mounted).
    // The eyebrow's Latin display treatment (uppercase + tracking) follows the
    // copy's script (see `Text`'s eyebrow variant and `SectionHeader`): the
    // variant owns its display classes, so this Arabic label drops them — it
    // carries no tracked class of its own (the rule `text.mounted.test.tsx`
    // pins) — rather than carrying a class the script cannot wear
    // (`section-header.mounted.test.tsx`). No uppercase or tracked class is
    // left for the shared RTL reset to neutralize on this label — the reset
    // style is its whole treatment — and the zero letter-spacing reset still
    // lands.
    const className = hostText(root).props.className as string;
    const classes = className.split(' ');
    expect(classes).not.toContain('uppercase');
    expect(classes.some(name => name.startsWith('tracking'))).toBe(false);
    // The mono family goes with them: JetBrains Mono ships no Arabic glyphs, so
    // the RTL eyebrow drops `font-mono-medium` as well (`withoutMonoFamily`),
    // matching the display treatment it just lost.
    expect(classes.some(name => name.startsWith('font-mono'))).toBe(false);
    expect(hostStyle(root)).toContainEqual(NATURAL_LETTER_SPACING);
  });

  it('neutralizes a caller-supplied tracked class on the shared Eyebrow label', () => {
    i18nManager.isRTL = true;
    // The eyebrow variant owns its Latin display classes, so this Arabic copy
    // drops them (the rule `text.mounted.test.tsx` pins) rather than keeping
    // them like a caller-supplied tracked class; a caller-supplied tracked
    // class stays on the element and the zero letter-spacing reset neutralizes
    // it (see rtl-text.ts).
    const root = mountTextTree(createElement(Eyebrow, { className: 'tracking-[1.5px]' }, 'استكشف'));

    const classes = (hostText(root).props.className as string).split(' ');
    expect(classes).not.toContain('uppercase');
    expect(classes).toContain('tracking-[1.5px]');
    // The variant's own letter-spaced class is dropped, so the caller's is the
    // only tracking class the label carries.
    expect(classes.filter(name => name.startsWith('tracking'))).toHaveLength(1);
    expect(hostStyle(root)).toContainEqual(NATURAL_LETTER_SPACING);
  });
});

describe('Text app copy base mark', () => {
  it('marks a label that opens on a Latin product name but holds Arabic copy', () => {
    i18nManager.isRTL = true;
    const root = mountTextTree(createElement(Text, null, MIXED));

    expect((hostText(root).children[0] as string).startsWith(MARK)).toBe(true);
  });

  it('leaves a label that already opens right to left unmarked', () => {
    i18nManager.isRTL = true;
    const root = mountTextTree(createElement(Text, null, 'استكشف'));

    expect(hostText(root).children).toEqual(['استكشف']);
  });

  it('leaves Latin-only copy unmarked, so its full stop stays on the word', () => {
    i18nManager.isRTL = true;
    const root = mountTextTree(createElement(Text, null, 'Sentry.'));

    expect(hostText(root).children).toEqual(['Sentry.']);
  });

  it('adds no mark in a left-to-right interface', () => {
    i18nManager.isRTL = false;
    const root = mountTextTree(createElement(Text, null, MIXED));

    expect(hostText(root).children).toEqual([MIXED]);
  });

  // Content names its own first letter's direction, so an English sentence in
  // an Arabic interface keeps its left edge and takes no mark.
  it('adds no mark to content, which names its own direction', () => {
    i18nManager.isRTL = true;
    const root = mountTextTree(
      createElement(Text, { direction: 'auto' }, 'Send the report to your team.')
    );

    expect(hostText(root).children).toEqual(['Send the report to your team.']);
  });

  // A caller that names a base direction has said what the paragraph's direction
  // is: the value is a path, a command or an identifier pinned with
  // `LTR_TEXT_DIRECTION`, and a mark would lay it out in an order its reader did
  // not ask for (`pinsTextDirection`).
  it('adds no mark when the caller pins its own base direction', () => {
    i18nManager.isRTL = true;
    const root = mountTextTree(createElement(Text, { style: { direction: 'ltr' } }, MIXED));

    expect(hostText(root).children).toEqual([MIXED]);
  });

  it('adds no mark through a caller pin inside a style array', () => {
    i18nManager.isRTL = true;
    const root = mountTextTree(
      createElement(Text, { style: [{ letterSpacing: 0 }, { writingDirection: 'ltr' }] }, MIXED)
    );

    expect(hostText(root).children).toEqual([MIXED]);
  });

  // `Slot.Text` takes one element child and passes the props to it, so the
  // primitive must not add a sibling in front of that child.
  it('adds no mark with asChild, which takes one element child', () => {
    i18nManager.isRTL = true;
    const root = mountTextTree(
      createElement(Text, { asChild: true }, createElement('Text', null, MIXED))
    );
    const [slot] = root.findAll(node => Object.is(node.type, 'Slot.Text'));
    const inner = slot?.children ?? [];

    expect(inner).toHaveLength(1);
    expect(hostText(root).children).toEqual([MIXED]);
  });
});
