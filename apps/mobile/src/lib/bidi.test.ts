import { createElement, type ReactElement } from 'react';
import { describe, expect, it, vi } from 'vitest';

import '@/i18n';
import { act, TestRenderer } from '@/test/renderer';
import { renderSelectableChunkChildren } from '@/components/agents/code-block-chunk-content';
import { highlightRunChildren } from '@/components/pr-review/diff/highlight-runs';
import {
  HunkSideBySideHeader,
  SideBySideRow,
} from '@/components/pr-review/diff/pr-diff-side-by-side-row';
import { type ParsedDiffLine, type ParsedHunk } from '@/lib/pr-review/diff/parse-patch';
import { type SideBySideRow as SideBySideRowData } from '@/lib/pr-review/diff/side-by-side';
import {
  escapeBidiControls,
  formatCodePointMarker,
  isolateBidiText,
  isolateLtrBidiText,
} from './bidi';

vi.mock('react-native', () => ({
  Text: 'RNText',
  View: 'View',
  useColorScheme: () => 'light',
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
vi.mock('@/components/ui/icons', () => ({
  Check: 'Check',
  ChevronDown: 'ChevronDown',
  File: 'File',
  GitCommit: 'GitCommit',
  X: 'X',
}));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/centered-state', () => ({ CenteredState: 'CenteredState' }));

const LRI = '\u2066';
const RLI = '\u2067';
const FSI = '\u2068';
const PDI = '\u2069';
const RLO = '\u202E';

describe.each([
  ['isolateBidiText', isolateBidiText, FSI],
  ['isolateLtrBidiText', isolateLtrBidiText, LRI],
])('%s', (_name, isolate, open) => {
  it('does not let a close and an override inside the text escape the isolate', () => {
    expect(isolate(`safe${PDI}${RLO}gnp.exe`)).toBe(`${open}safegnp.exe${PDI}`);
  });

  it('closes an isolate the text leaves open', () => {
    expect(isolate(`name${RLI}tail`)).toBe(`${open}name${RLI}tail${PDI}${PDI}`);
  });

  it('keeps a balanced isolate a caller placed inside', () => {
    expect(isolate(`by ${FSI}Ada${PDI} now`)).toBe(`${open}by ${FSI}Ada${PDI} now${PDI}`);
  });
});

const RAW_BIDI = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/;

describe('escapeBidiControls', () => {
  it('replaces every directional control with an uppercase code point marker', () => {
    const controls = [
      '\u061C',
      '\u200E',
      '\u200F',
      '\u202A',
      '\u202B',
      '\u202C',
      '\u202D',
      '\u202E',
      '\u2066',
      '\u2067',
      '\u2068',
      '\u2069',
    ];

    expect(escapeBidiControls(controls.join(''))).toBe(
      '<U+061C><U+200E><U+200F><U+202A><U+202B><U+202C><U+202D><U+202E><U+2066><U+2067><U+2068><U+2069>'
    );
  });

  it('leaves ordinary text and right-to-left letters unchanged', () => {
    const text = 'const greeting = "مرحبا"; // שלום';

    expect(escapeBidiControls(text)).toBe(text);
  });
});

describe('formatCodePointMarker', () => {
  it('formats code points as uppercase four-digit markers', () => {
    expect(formatCodePointMarker('\u061C'.codePointAt(0) ?? 0)).toBe('<U+061C>');
    expect(formatCodePointMarker(9)).toBe('<U+0009>');
  });
});

describe('highlightRunChildren bidi controls', () => {
  it('escapes controls in plain and tagged token runs without merging runs', () => {
    const children = highlightRunChildren(
      [
        { text: 'const ok = 1; // \u202Ehidden\u202C', className: null },
        { text: '"\u2066quoted\u2069"', className: 'string' },
      ],
      'onLight'
    );

    expect(children).toHaveLength(2);
    expect(children[0]).toBe('const ok = 1; // <U+202E>hidden<U+202C>');
    const tagged = children[1] as ReactElement<{ children: string }>;
    expect(tagged.props.children).toBe('"<U+2066>quoted<U+2069>"');
  });
});

describe('renderSelectableChunkChildren bidi controls', () => {
  it('escapes controls in plain and tagged token runs without merging runs', () => {
    const children = renderSelectableChunkChildren(
      [
        [
          { text: 'const ok = 1; // \u202Ehidden\u202C', className: null },
          { text: '"\u2066quoted\u2069"', className: 'string' },
        ],
        [{ text: '', className: null }],
        [{ text: 'const tail = "\u2069";', className: null }],
      ],
      'onLight',
      true
    );

    expect(children).toEqual([
      'const ok = 1; // <U+202E>hidden<U+202C>',
      expect.anything(),
      '\n ',
      '\n',
      'const tail = "<U+2069>";',
    ]);
    const tagged = children[1] as ReactElement<{ children: string }>;
    expect(tagged.props.children).toBe('"<U+2066>quoted<U+2069>"');
  });
});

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

function mountRow(data: SideBySideRowData): TestRenderer.ReactTestRenderer {
  const ref: { current: TestRenderer.ReactTestRenderer | null } = { current: null };
  act(() => {
    ref.current = TestRenderer.create(
      createElement(SideBySideRow, { row: data, language: null, rowKeyId: 'row-7' })
    );
  });
  if (ref.current === null) {
    throw new Error('the side-by-side row did not render');
  }
  return ref.current;
}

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
  it('escapes bidi controls in both columns and every accessibility label', () => {
    const oldText = 'const old = "\u202Eabc";';
    const newText = 'const next = "\u2066xyz";';
    const renderer = mountRow({
      left: { line: line({ type: 'del', oldLine: 3, newLine: undefined, text: oldText }) },
      right: { line: line({ type: 'add', oldLine: undefined, newLine: 3, text: newText }) },
    });

    expect(codeStrings(renderer.root)).toEqual([
      escapeBidiControls(oldText),
      escapeBidiControls(newText),
    ]);
    const rowLabel = renderer.root.find(node => node.props.testID === 'row-7').props
      .accessibilityLabel as string;
    expect(rowLabel).toContain('<U+202E>abc');
    expect(rowLabel).toContain('<U+2066>xyz');
    for (const label of a11yLabels(renderer.root)) {
      expect(label).not.toMatch(RAW_BIDI);
    }
  });

  it('escapes bidi controls in single-sided rows', () => {
    const text = 'added \u202Eline\u202C';
    const addOnly = mountRow({
      left: null,
      right: { line: line({ type: 'add', oldLine: undefined, newLine: 1, text }) },
    });
    const delOnly = mountRow({
      left: { line: line({ type: 'del', oldLine: 1, newLine: undefined, text }) },
      right: null,
    });

    expect(codeStrings(addOnly.root)).toEqual([escapeBidiControls(text)]);
    expect(codeStrings(delOnly.root)).toEqual([escapeBidiControls(text)]);
    for (const renderer of [addOnly, delOnly]) {
      const rowLabel = renderer.root.find(node => node.props.testID === 'row-7').props
        .accessibilityLabel as string;
      expect(rowLabel).toContain('<U+202E>line<U+202C>');
      for (const label of a11yLabels(renderer.root)) {
        expect(label).not.toMatch(RAW_BIDI);
      }
    }
  });

  it('escapes bidi controls after syntax tokenization', () => {
    const text = 'const ok = 1; // \u202Ehidden\u202C';
    const renderer = mountRow({
      left: { line: line({ text }) },
      right: { line: line({ text }) },
    });
    const runs = codeStrings(renderer.root);

    expect(runs.join('')).toContain('<U+202E>hidden<U+202C>');
    expect(runs.every(run => !RAW_BIDI.test(run))).toBe(true);
    expect(a11yLabels(renderer.root).every(label => !RAW_BIDI.test(label))).toBe(true);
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
