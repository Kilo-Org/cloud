import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { describe, expect, it, vi } from 'vitest';

import '@/i18n';
import { HunkSideBySideHeader, SideBySideRow } from './pr-diff-side-by-side-row';
import { DIFF_GUTTER_WIDTH } from './diff-font-metrics';
import { escapeBidiControls } from '@/lib/bidi';
import { MUTED_COLOR, tokenColorFor } from '@/lib/pr-review/diff/syntax-colors';
import { type ParsedDiffLine, type ParsedHunk } from '@/lib/pr-review/diff/parse-patch';
import { type SideBySideRow as SideBySideRowData } from '@/lib/pr-review/diff/side-by-side';

const { useColorSchemeMock } = vi.hoisted(() => ({
  useColorSchemeMock: vi.fn<() => 'dark' | 'light'>(() => 'light'),
}));

vi.mock('react-native', () => ({
  Text: 'RNText',
  View: 'View',
  useColorScheme: useColorSchemeMock,
}));
vi.mock('@/components/ui/text', async () => {
  const React = await import('react');
  return { Text: 'Text', TextClassContext: React.createContext<string | undefined>(undefined) };
});
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({
    background: '#FFFFFF',
    foreground: '#111111',
    mutedForeground: '#777777',
  }),
}));
vi.mock('@/components/ui/icons', () => ({}));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/centered-state', () => ({ CenteredState: 'CenteredState' }));

function line(overrides: Partial<ParsedDiffLine> = {}): ParsedDiffLine {
  return {
    type: 'context',
    oldLine: 7,
    newLine: 7,
    text: 'const value = computeSomething(x);',
    noNewlineAtEndOfFile: false,
    ...overrides,
  };
}

function row(overrides: Partial<ParsedDiffLine> = {}): SideBySideRowData {
  return { left: { line: line(overrides) }, right: { line: line(overrides) } };
}

function mountRow(
  data: SideBySideRowData,
  language: string | null = null
): TestRenderer.ReactTestRenderer {
  const ref: { current: TestRenderer.ReactTestRenderer | null } = { current: null };
  act(() => {
    ref.current = TestRenderer.create(
      createElement(SideBySideRow, { row: data, language, rowKeyId: 'row-7' })
    );
  });
  const created = ref.current;
  if (created === null) {
    throw new Error('the side-by-side row did not render');
  }
  return created;
}

/** The style.color of every painted run: gutter and code token runs. */
function paintedColors(root: TestRenderer.ReactTestInstance): string[] {
  return root
    .findAll(node => {
      const style = node.props.style as { color?: string } | undefined;
      return typeof style?.color === 'string';
    })
    .map(node => (node.props.style as { color: string }).color);
}

describe('SideBySideRow syntax palette follows the color scheme', () => {
  // Same defect class as the unified DiffLine: the palette must come from the
  // color scheme, never from comparing a theme token to a hex literal.
  it('paints the dark token and muted palette on a dark color scheme', () => {
    useColorSchemeMock.mockReturnValue('dark');
    const renderer = mountRow(row(), 'typescript');

    const colors = paintedColors(renderer.root);
    expect(colors).toContain(tokenColorFor('keyword', true));
    expect(colors).toContain(MUTED_COLOR.dark);
    expect(colors).not.toContain(tokenColorFor('keyword', false));
  });

  it('paints the light token and muted palette on a light color scheme', () => {
    useColorSchemeMock.mockReturnValue('light');
    const renderer = mountRow(row(), 'typescript');

    const colors = paintedColors(renderer.root);
    expect(colors).toContain(tokenColorFor('keyword', false));
    expect(colors).toContain(MUTED_COLOR.light);
    expect(colors).not.toContain(tokenColorFor('keyword', true));
  });
});

describe('SideBySideRow code direction', () => {
  // Same defect class as the unified DiffLine: code reads left to right in
  // every interface language, so both column code Texts name their own base
  // direction instead of inheriting the interface's RTL one.
  it('names the left-to-right base direction on both column code texts', () => {
    const renderer = mountRow(row());

    const codeTexts = renderer.root.findAll(
      node => node.type === ('RNText' as never) && node.props.selectable === true
    );
    expect(codeTexts).toHaveLength(2);
    for (const codeText of codeTexts) {
      const style = codeText.props.style as { direction?: string; writingDirection?: string };
      expect(style.direction).toBe('ltr');
      expect(style.writingDirection).toBe('ltr');
    }
  });
});

describe('SideBySideRow code end inset', () => {
  // Same edge as the unified DiffLine: the row mirrors under an RTL interface,
  // so a physical-only gutter inset leaves each LTR code Text flush against
  // the column's mirrored end. Every column's code container names a logical
  // end inset instead, and the empty column keeps the same shape.
  function codeContainers(renderer: TestRenderer.ReactTestRenderer) {
    const columns = renderer.root.findAll(
      node =>
        node.type === ('View' as never) &&
        typeof node.props.className === 'string' &&
        node.props.className.includes('flex-1 flex-row items-stretch')
    );
    expect(columns).toHaveLength(2);
    return columns.map(column => {
      const children = column.props.children as TestRenderer.ReactTestInstance[];
      const code = children[1];
      if (code === undefined) {
        throw new Error('the column rendered without a code container');
      }
      return code;
    });
  }

  function expectEndInset(code: TestRenderer.ReactTestInstance) {
    const style = code.props.style as {
      paddingEnd?: number;
      paddingLeft?: number;
      paddingRight?: number;
    };
    expect(style.paddingEnd).toBe(2);
    expect(style.paddingLeft).toBeUndefined();
    expect(style.paddingRight).toBeUndefined();
  }

  it('names a logical end inset on both column code containers', () => {
    for (const code of codeContainers(mountRow(row()))) {
      expectEndInset(code);
    }
  });

  it('names the same inset on the code container of an empty column', () => {
    const renderer = mountRow({ left: { line: line() }, right: null });
    for (const code of codeContainers(renderer)) {
      expectEndInset(code);
    }
  });
});

describe('SideBySideRow column numbers', () => {
  // Each column carries its own file's numbering — the left column the old
  // number, the right column the new one — and the row's spoken label names
  // the line text only, so no column draws a number the label contradicts.
  // This pins that split so a single-gutter refactor cannot reintroduce it.
  it('shows the old number on the left and the new number on the right', () => {
    const contextLine = line({ type: 'context', oldLine: 4, newLine: 6 });
    const renderer = mountRow({ left: { line: contextLine }, right: { line: contextLine } });

    const gutterTexts = renderer.root
      .findAll(
        node =>
          node.type === ('RNText' as never) &&
          typeof node.props.children === 'string' &&
          /^\d+$/.test(node.props.children)
      )
      .map(node => node.props.children as string);

    expect(gutterTexts).toEqual(['4', '6']);
  });
});

describe('SideBySideRow gutter alignment', () => {
  // Same defect class as the unified DiffLine gutter: a wrapped code line
  // makes the column several visual lines tall, and a centered number would
  // drift onto a later visual line instead of the column's start.
  it('top-aligns both column gutters with the code first line', () => {
    const renderer = mountRow(
      row({
        text: 'const wrappedValue = someVeryLongExpression(thatDoesNotFitOnOneLine, atPhoneWidth);',
      })
    );

    const columns = renderer.root.findAll(
      node =>
        node.type === ('View' as never) &&
        typeof node.props.className === 'string' &&
        node.props.className.includes('flex-1 flex-row items-stretch')
    );
    expect(columns).toHaveLength(2);

    for (const column of columns) {
      const children = column.props.children as TestRenderer.ReactTestInstance[];
      const gutter = children[0];
      if (gutter === undefined) {
        throw new Error('the column rendered without a gutter');
      }
      expect(gutter.props.className).toContain('justify-start');
      expect(gutter.props.className).not.toContain('justify-center');
      expect((gutter.props.style as { width: number }).width).toBe(DIFF_GUTTER_WIDTH);
      expect((gutter.props.style as { paddingTop: number }).paddingTop).toBe(2);
      const code = children[1];
      if (code === undefined) {
        throw new Error('the column rendered without a code container');
      }
      expect((code.props.style as { paddingVertical: number }).paddingVertical).toBe(2);
    }
  });
});

const BIDI_CHARS = '\u061C\u200E\u200F\u202A\u202B\u202C\u202D\u202E\u2066\u2067\u2068\u2069'.split(
  ''
);
const RAW_BIDI = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/;

function renderedStrings(node: unknown): string[] {
  if (typeof node === 'string') {
    return [node];
  }
  if (Array.isArray(node)) {
    return node.flatMap(child => renderedStrings(child));
  }
  return node !== null && typeof node === 'object' && 'props' in node
    ? renderedStrings((node as { props: { children?: unknown } }).props.children)
    : [];
}

function codeStrings(root: TestRenderer.ReactTestInstance): string[] {
  return root
    .findAll(node => node.type === ('RNText' as never) && node.props.selectable === true)
    .flatMap(node => renderedStrings(node.props.children));
}

function a11yLabels(root: TestRenderer.ReactTestInstance): string[] {
  return root
    .findAll(node => typeof node.props.accessibilityLabel === 'string')
    .map(node => node.props.accessibilityLabel as string);
}

describe('SideBySideRow bidi controls', () => {
  it('escapes every bidi control in plain code, single-sided rows, and accessibility labels', () => {
    const source = BIDI_CHARS.map((ch, i) => `a${ch}${i}`).join('');
    const expected = escapeBidiControls(source);
    const both = mountRow(row({ text: source }), null);
    expect(codeStrings(both.root)).toEqual([expected, expected]);
    expect(
      both.root
        .findAll(node => node.type === ('View' as never) && node.props.className === 'flex-1')
        .map(node => node.props.accessibilityLabel as string)
    ).toEqual([expected, expected]);

    const addOnly = mountRow(
      {
        left: null,
        right: { line: line({ type: 'add', text: source, oldLine: undefined, newLine: 1 }) },
      },
      null
    );
    const delOnly = mountRow(
      {
        left: { line: line({ type: 'del', text: source, oldLine: 1, newLine: undefined }) },
        right: null,
      },
      null
    );
    expect(codeStrings(addOnly.root)).toEqual([expected]);
    expect(codeStrings(delOnly.root)).toEqual([expected]);
    for (const label of [
      ...a11yLabels(both.root),
      ...a11yLabels(addOnly.root),
      ...a11yLabels(delOnly.root),
    ]) {
      expect(label).not.toMatch(RAW_BIDI);
    }
  });

  it('escapes bidi controls after syntax tokenization without losing token runs', () => {
    const renderer = mountRow(row({ text: 'const ok = 1; // \u202Ehidden\u202C' }), 'typescript');
    const runs = codeStrings(renderer.root);
    expect(runs.join('')).toContain('<U+202E>hidden<U+202C>');
    expect(runs.every(text => !RAW_BIDI.test(text))).toBe(true);
    const themedRuns = renderer.root.findAll(
      node =>
        node.type === ('RNText' as never) &&
        typeof (node.props.style as { color?: string } | undefined)?.color === 'string' &&
        node.props.selectable !== true
    );
    expect(themedRuns.length).toBeGreaterThan(0);
    expect(a11yLabels(renderer.root).every(label => !RAW_BIDI.test(label))).toBe(true);
  });

  it('leaves ordinary code and RTL script letters unchanged', () => {
    const sample = 'const greeting = "مرحبا"; // שלום';
    expect(codeStrings(mountRow(row({ text: sample }), null).root)).toEqual([sample, sample]);
  });
});

describe('HunkSideBySideHeader bidi controls', () => {
  function mountHunk(header: string): TestRenderer.ReactTestRenderer {
    const hunk: ParsedHunk = {
      header,
      oldStart: 1,
      oldLines: 1,
      newStart: 1,
      newLines: 1,
      lines: [],
    };
    const ref: { current: TestRenderer.ReactTestRenderer | null } = { current: null };
    act(() => {
      ref.current = TestRenderer.create(createElement(HunkSideBySideHeader, { hunk }));
    });
    if (ref.current === null) {
      throw new Error('the hunk header did not render');
    }
    return ref.current;
  }

  it('escapes bidi controls in the header text and accessibility label', () => {
    const renderer = mountHunk('@@ -1 +1 @@ \u202E// \u2066');
    const [content] = renderer.root.findAll(node => node.type === ('Text' as never));
    expect(content?.props.children).toBe('@@ -1 +1 @@ <U+202E>// <U+2066>');
    const [label] = a11yLabels(renderer.root);
    expect(label).toContain('<U+202E>// <U+2066>');
    expect(label).not.toMatch(RAW_BIDI);
  });

  it('leaves ordinary hunk headers unchanged', () => {
    const header = '@@ -1,2 +1,2 @@ function';
    const [content] = mountHunk(header).root.findAll(node => node.type === ('Text' as never));
    expect(content?.props.children).toBe(header);
  });
});
