import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { describe, expect, it, vi } from 'vitest';

import '@/i18n';
import { DiffLine } from './diff-line';
import { DIFF_GUTTER_WIDTH } from './diff-font-metrics';
import { SideBySideRow } from './pr-diff-side-by-side-row';
import type * as DiffFontMetricsModule from './diff-font-metrics';
import { MUTED_COLOR, tokenColorFor } from '@/lib/pr-review/diff/syntax-colors';
import { type ParsedDiffLine } from '@/lib/pr-review/diff/parse-patch';

const { useColorSchemeMock, geometryState } = vi.hoisted(() => ({
  useColorSchemeMock: vi.fn<() => 'dark' | 'light'>(() => 'light'),
  geometryState: { gutterWidth: 56, verticalPadding: 2 },
}));

vi.mock('react-native', () => ({
  Pressable: 'Pressable',
  Text: 'RNText',
  View: 'View',
  useColorScheme: useColorSchemeMock,
}));
vi.mock('./diff-font-metrics', async importOriginal => {
  const actual = await importOriginal<typeof DiffFontMetricsModule>();
  geometryState.gutterWidth = actual.DIFF_GUTTER_WIDTH;
  geometryState.verticalPadding = actual.DIFF_VERTICAL_PADDING;
  return {
    ...actual,
    get DIFF_GUTTER_WIDTH() {
      return geometryState.gutterWidth;
    },
    get DIFF_VERTICAL_PADDING() {
      return geometryState.verticalPadding;
    },
  };
});
vi.mock('@/components/ui/text', async () => {
  const React = await import('react');
  return { Text: 'Text', TextClassContext: React.createContext<string | undefined>(undefined) };
});
vi.mock('@/components/ui/icons', () => ({}));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/centered-state', () => ({ CenteredState: 'CenteredState' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({
    background: '#FFFFFF',
    foreground: '#111111',
    good: '#0a0',
    destructive: '#d00',
    mutedForeground: '#777777',
  }),
}));

function line(overrides: Partial<ParsedDiffLine> = {}): ParsedDiffLine {
  return {
    type: 'context',
    oldLine: 12,
    newLine: 12,
    text: 'const value = computeSomething(x);',
    noNewlineAtEndOfFile: false,
    ...overrides,
  };
}

/** Mount a DiffLine inside act, so subscription updates stay inside it. */
function mountLine(props: {
  line: ParsedDiffLine;
  language: string | null;
  keyId: string;
}): TestRenderer.ReactTestRenderer {
  const ref: { current: TestRenderer.ReactTestRenderer | null } = { current: null };
  act(() => {
    ref.current = TestRenderer.create(createElement(DiffLine, props));
  });
  const created = ref.current;
  if (created === null) {
    throw new Error('the diff line did not render');
  }
  return created;
}

/** The children the shared highlight-run renderer produced for the code Text. */
function codeRunChildren(renderer: TestRenderer.ReactTestRenderer): unknown[] {
  const [codeText] = renderer.root.findAll(
    node => node.type === ('RNText' as never) && node.props.selectable === true
  );
  if (codeText === undefined) {
    throw new Error('expected a selectable code Text');
  }
  const [runs] = codeText.props.children as unknown[];
  return Array.isArray(runs) ? runs : [runs];
}

/** The row is the only `flex-row items-stretch` View in a DiffLine. */
function findRow(renderer: TestRenderer.ReactTestRenderer): TestRenderer.ReactTestInstance {
  const rows = renderer.root.findAll(
    node =>
      node.type === ('View' as never) &&
      typeof node.props.className === 'string' &&
      node.props.className.includes('flex-row items-stretch')
  );
  const [row] = rows;
  if (rows.length !== 1 || row === undefined) {
    throw new Error(`expected exactly one diff row, found ${rows.length}`);
  }
  return row;
}

/** The number drawn after the gutter glyph: `· 6` → `6`. */
function gutterNumber(renderer: TestRenderer.ReactTestRenderer): string {
  const [gutterText] = renderer.root.findAll(
    node => node.type === ('RNText' as never) && node.props.adjustsFontSizeToFit === true
  );
  if (gutterText === undefined) {
    throw new Error('expected a gutter Text');
  }
  const [, number] = gutterText.props.children as [unknown, string];
  return number.trim();
}

/** The style.color of every painted run: gutter, marker, and code runs. */
function paintedColors(root: TestRenderer.ReactTestInstance): string[] {
  return root
    .findAll(node => {
      const style = node.props.style as { color?: string } | undefined;
      return typeof style?.color === 'string';
    })
    .map(node => (node.props.style as { color: string }).color);
}

describe('DiffLine syntax palette follows the color scheme', () => {
  // The palette must come from the color scheme, not from comparing a theme
  // token (e.g. `background`) to a hex literal: the generated palette is free
  // to change and the tokens would silently flip against their surface.
  it('paints the dark token and muted palette on a dark color scheme', () => {
    useColorSchemeMock.mockReturnValue('dark');
    const renderer = mountLine({ line: line(), language: 'typescript', keyId: 'line-12' });

    const colors = paintedColors(renderer.root);
    expect(colors).toContain(tokenColorFor('keyword', true));
    expect(colors).toContain(MUTED_COLOR.dark);
    expect(colors).not.toContain(tokenColorFor('keyword', false));
  });

  it('paints the light token and muted palette on a light color scheme', () => {
    useColorSchemeMock.mockReturnValue('light');
    const renderer = mountLine({ line: line(), language: 'typescript', keyId: 'line-12' });

    const colors = paintedColors(renderer.root);
    expect(colors).toContain(tokenColorFor('keyword', false));
    expect(colors).toContain(MUTED_COLOR.light);
    expect(colors).not.toContain(tokenColorFor('keyword', true));
  });
});

describe('DiffLine gutter alignment', () => {
  // The row is `flex-row items-stretch`, so the gutter View stretches to the
  // row's full height. A long code line wraps and makes the row several
  // visual lines tall; the line number must sit on the FIRST visual line —
  // aligned with the code's first line via the same top padding the code
  // container uses — never centered onto a later visual line.
  it('aligns the gutter number with the start of the row on a wrapped line', () => {
    const renderer = mountLine({
      line: line({
        text: 'const wrappedValue = someVeryLongExpression(thatDoesNotFitOnOneLine, atPhoneWidth) + trailingOperand;',
      }),
      language: null,
      keyId: 'line-12',
    });

    const row = findRow(renderer);
    const [gutter, code] = row.props.children as [
      TestRenderer.ReactTestInstance,
      TestRenderer.ReactTestInstance,
    ];

    expect(gutter.props.className).toContain('justify-start');
    expect(gutter.props.className).not.toContain('justify-center');
    expect(DIFF_GUTTER_WIDTH).toBe(56);
    expect((gutter.props.style as { width: number }).width).toBe(DIFF_GUTTER_WIDTH);
    expect((gutter.props.style as { paddingTop: number }).paddingTop).toBe(2);
    // The code container pads by the same amount, so the gutter's first line
    // and the code's first visual line share one baseline.
    expect((code.props.style as { paddingVertical: number }).paddingVertical).toBe(2);
  });

  it('keeps the same alignment for add and delete rows', () => {
    for (const type of ['add', 'del', 'context'] as const) {
      const renderer = mountLine({ line: line({ type }), language: null, keyId: `k-${type}` });
      const row = findRow(renderer);
      const [gutter] = row.props.children as [
        TestRenderer.ReactTestInstance,
        TestRenderer.ReactTestInstance,
      ];
      expect(gutter.props.className).toContain('justify-start');
    }
  });
});

describe('Diff row geometry reads the shared diff font metrics', () => {
  it('derives gutter width and vertical padding from the shared constants', () => {
    const previous = { ...geometryState };
    geometryState.gutterWidth = previous.gutterWidth + 8;
    geometryState.verticalPadding = previous.verticalPadding + 1;
    try {
      const unified = mountLine({ line: line(), language: null, keyId: 'shared-geometry' });
      const [gutter, code] = findRow(unified).props.children as [
        TestRenderer.ReactTestInstance,
        TestRenderer.ReactTestInstance,
      ];
      const gutterStyle = gutter.props.style as { width: number; paddingTop: number };
      const codeStyle = code.props.style as { paddingVertical: number };
      expect(gutterStyle.width).toBe(geometryState.gutterWidth);
      expect(gutterStyle.paddingTop).toBe(geometryState.verticalPadding);
      expect(codeStyle.paddingVertical).toBe(geometryState.verticalPadding);

      const contextLine = line();
      const ref: { current: TestRenderer.ReactTestRenderer | null } = { current: null };
      act(() => {
        ref.current = TestRenderer.create(
          createElement(SideBySideRow, {
            row: { left: { line: contextLine }, right: { line: contextLine } },
            language: null,
            rowKeyId: 'row-7',
          })
        );
      });
      if (ref.current === null) {
        throw new Error('the side-by-side row did not render');
      }
      const columns = ref.current.root.findAll(
        node =>
          node.type === ('View' as never) &&
          typeof node.props.className === 'string' &&
          node.props.className.includes('flex-1 flex-row items-stretch')
      );
      expect(columns).toHaveLength(2);
      for (const column of columns) {
        const [columnGutter, columnCode] = column.props.children as [
          TestRenderer.ReactTestInstance,
          TestRenderer.ReactTestInstance,
        ];
        const sideGutterStyle = columnGutter.props.style as { width: number; paddingTop: number };
        const sideCodeStyle = columnCode.props.style as { paddingVertical: number };
        expect(sideGutterStyle.width).toBe(geometryState.gutterWidth);
        expect(sideGutterStyle.paddingTop).toBe(geometryState.verticalPadding);
        expect(sideCodeStyle.paddingVertical).toBe(geometryState.verticalPadding);
      }
    } finally {
      Object.assign(geometryState, previous);
    }
  });
});

describe('DiffLine gutter number matches its spoken label', () => {
  // The row draws one number and the accessibility element announces one
  // number; they must be the same number, so a listener who looks at the
  // gutter is not told a different line. A context line's old and new numbers
  // differ as soon as anything above it was added or removed.
  it('draws the number it announces for context, add, and delete rows', () => {
    const cases = [
      {
        line: line({ type: 'context', oldLine: 4, newLine: 6, text: 'shared' }),
        expected: '6',
      },
      { line: line({ type: 'add', newLine: 5, text: 'plus' }), expected: '5' },
      { line: line({ type: 'del', oldLine: 4, text: 'minus' }), expected: '4' },
    ] as const;

    for (const { line: diffLine, expected } of cases) {
      const renderer = mountLine({ line: diffLine, language: null, keyId: 'k-number' });
      const [codeContainer] = renderer.root.findAll(
        node => node.type === ('View' as never) && node.props.accessible === true
      );
      if (codeContainer === undefined) {
        throw new Error('expected an accessible code container');
      }
      const spoken = codeContainer.props.accessibilityLabel as string;
      const spokenNumber = / line (\d+)/.exec(spoken)?.[1];

      expect(gutterNumber(renderer)).toBe(expected);
      expect(spokenNumber).toBe(expected);
    }
  });
});

describe('DiffLine code direction', () => {
  // Code is written left to right whatever the interface language. The code
  // Text must name its own base direction: under the interface's RTL direction
  // Android aligns LTR script to the right margin, so the continuation of a
  // wrapped line starts mid-row instead of under the first line's start.
  it('names the left-to-right base direction on the code text', () => {
    const renderer = mountLine({ line: line(), language: null, keyId: 'ltr-code' });

    const [codeText] = renderer.root.findAll(
      node => node.type === ('RNText' as never) && node.props.selectable === true
    );
    if (codeText === undefined) {
      throw new Error('expected a selectable code Text');
    }
    const style = codeText.props.style as { direction?: string; writingDirection?: string };
    expect(style.direction).toBe('ltr');
    expect(style.writingDirection).toBe('ltr');
  });
});

describe('DiffLine code end inset', () => {
  // The row mirrors under an RTL interface: the gutter's trailing `pr-2` moves
  // with it, while a physical-only inset would leave the LTR code Text flush
  // against the row's mirrored end (the physical left screen edge). The code
  // container names a logical end inset so both sides of the mirrored row keep
  // the gutter's 8 dp, and the start side stays the gutter's own padding.
  it('names a logical end inset and no physical side padding on the code container', () => {
    const renderer = mountLine({ line: line(), language: null, keyId: 'end-inset' });

    const row = findRow(renderer);
    const [, code] = row.props.children as [
      TestRenderer.ReactTestInstance,
      TestRenderer.ReactTestInstance,
    ];
    const style = code.props.style as {
      paddingEnd?: number;
      paddingLeft?: number;
      paddingRight?: number;
    };

    expect(style.paddingEnd).toBe(8);
    expect(style.paddingLeft).toBeUndefined();
    expect(style.paddingRight).toBeUndefined();
  });
});

describe('DiffLine highlight runs', () => {
  // The diff line shares the code block's run renderer: untagged tokens stay
  // raw strings (React Native coalesces them into the code Text's own
  // fragment), so a plain line adds no Android span beyond the Text itself.
  it('renders an untagged line as one raw string', () => {
    const renderer = mountLine({ line: line(), language: null, keyId: 'runs-plain' });
    expect(codeRunChildren(renderer)).toEqual(['const value = computeSomething(x);']);
  });

  it('emits a nested run for the tagged tokens only', () => {
    const renderer = mountLine({ line: line(), language: 'typescript', keyId: 'runs-ts' });
    const runs = codeRunChildren(renderer);
    const tagged = runs.filter(run => typeof run === 'object' && run !== null);
    expect(tagged.length).toBeGreaterThan(0);
    expect(tagged.length).toBeLessThan(runs.length);
    for (const run of tagged) {
      const style = (run as { props: { style: { color: string } } }).props.style;
      expect(typeof style.color).toBe('string');
    }
  });
});
