/* eslint-disable consistent-type-definitions, import/first, import/no-duplicates, import/no-namespace, jsx-props-no-spreading, max-expects, jest/no-untyped-mock-factory, vitest/prefer-called-once, vitest/prefer-called-with, vitest/prefer-import-in-mock, vitest/prefer-lowercase-title, vitest/prefer-to-have-length -- call-count assertions over mocked diff and highlight work */
// @vitest-environment jsdom

import { describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';
import type * as WorkflowScriptDiffModule from './workflow-script-diff';
import type * as WorkflowScriptHighlightModule from './workflow-script-highlight';
import { MAX_DIFF_LINES } from './workflow-script-diff';
import { WorkflowScriptDiff } from './workflow-script-diff.tsx';

vi.mock('./workflow-script-diff', async importOriginal => {
  const actual = await importOriginal<typeof WorkflowScriptDiffModule>();
  return {
    ...actual,
    buildUnifiedScriptDiff: vi.fn(actual.buildUnifiedScriptDiff),
  };
});

vi.mock('./workflow-script-highlight', async importOriginal => {
  const actual = await importOriginal<typeof WorkflowScriptHighlightModule>();
  return {
    ...actual,
    highlightScriptLine: vi.fn(actual.highlightScriptLine),
  };
});

import { buildUnifiedScriptDiff } from './workflow-script-diff';
import { highlightScriptLine } from './workflow-script-highlight';

const mockBuildDiff = vi.mocked(buildUnifiedScriptDiff);
const mockHighlight = vi.mocked(highlightScriptLine);

type ParentProps = { newScript: string; oldScript: string | undefined; tick: number };

const Parent = ({ newScript, oldScript }: ParentProps) => (
  <WorkflowScriptDiff newScript={newScript} oldScript={oldScript} />
);

const lines = (count: number, suffix: string): string =>
  Array.from({ length: count }, (_unused, index) => `${suffix}${index + 1}`).join('\n');

describe('WorkflowScriptDiff memoization', () => {
  it('skips diffing and highlighting on unrelated parent re-renders', () => {
    mockBuildDiff.mockClear();
    mockHighlight.mockClear();

    const props = { newScript: 'const a = 2;', oldScript: 'const a = 1;', tick: 0 };
    const { container, rerender } = render(<Parent {...props} />);
    expect(mockBuildDiff).toHaveBeenCalledTimes(1);
    expect(mockHighlight).toHaveBeenCalled();
    const highlightCalls = mockHighlight.mock.calls.length;

    rerender(<Parent {...props} tick={1} />);
    rerender(<Parent {...props} tick={2} />);
    expect(mockBuildDiff).toHaveBeenCalledTimes(1);
    expect(mockHighlight.mock.calls.length).toBe(highlightCalls);
    expect(container.querySelector('[aria-label="Script changes"]')).not.toBeNull();
  });

  it('recomputes when either script prop changes', () => {
    mockBuildDiff.mockClear();
    mockHighlight.mockClear();

    const { container, rerender } = render(
      <Parent newScript="const a = 2;" oldScript="const a = 1;" tick={0} />
    );
    expect(mockBuildDiff).toHaveBeenCalledTimes(1);

    rerender(<Parent newScript="const a = 3;" oldScript="const a = 1;" tick={1} />);
    expect(mockBuildDiff).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('const a = 3;');

    rerender(<Parent newScript="const a = 3;" oldScript="const a = 2;" tick={2} />);
    expect(mockBuildDiff).toHaveBeenCalledTimes(3);
    expect(container.textContent).toContain('const a = 2;');

    rerender(<Parent newScript="const a = 3;" oldScript={undefined} tick={3} />);
    expect(mockBuildDiff).toHaveBeenCalledTimes(3);
    expect(container.textContent).toContain('Script');
    expect(container.textContent).not.toContain('Script changes');
  });

  it('skips work for create mode and recomputes on update', () => {
    mockBuildDiff.mockClear();
    mockHighlight.mockClear();

    const { container, rerender } = render(
      <Parent newScript="const a = 1;" oldScript={undefined} tick={0} />
    );
    expect(mockBuildDiff).not.toHaveBeenCalled();
    rerender(<Parent newScript="const a = 1;" oldScript={undefined} tick={1} />);
    expect(mockBuildDiff).not.toHaveBeenCalled();

    rerender(<Parent newScript="const a = 1;" oldScript="const a = 1;" tick={2} />);
    expect(mockBuildDiff).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('Script (unchanged)');

    rerender(<Parent newScript="const changed = 1;" oldScript="const a = 1;" tick={3} />);
    expect(mockBuildDiff).toHaveBeenCalledTimes(2);
    expect(mockHighlight).toHaveBeenCalled();
    expect(container.textContent).toContain('Script changes');
  });

  it('reuses unchanged rows and highlights only edited rows across a stable-header edit', () => {
    mockBuildDiff.mockClear();
    mockHighlight.mockClear();

    const oldScript = 'const a = 1;\nreturn a;';
    const { container, rerender } = render(
      <Parent newScript={'const a = 2;\nreturn a;'} oldScript={oldScript} tick={0} />
    );
    expect(mockBuildDiff).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('-const a = 1;');
    expect(container.textContent).toContain('+const a = 2;');
    expect(container.textContent).toContain(' return a;');

    mockHighlight.mockClear();
    rerender(<Parent newScript={'const a = 3;\nreturn a;'} oldScript={oldScript} tick={1} />);
    expect(mockBuildDiff).toHaveBeenCalledTimes(2);
    expect(mockHighlight.mock.calls.map(([line]) => line)).toStrictEqual(['const a = 3;']);
    expect(container.textContent).toContain('-const a = 1;');
    expect(container.textContent).toContain('+const a = 3;');
    expect(container.textContent).toContain(' return a;');
  });

  it('updates prefix and styling when a row changes kind at the same key and text', () => {
    mockBuildDiff.mockClear();
    mockHighlight.mockClear();

    const oldScript = 'a\nb\nc';
    const { container, rerender } = render(
      <Parent newScript={'a\nX\nc'} oldScript={oldScript} tick={0} />
    );
    const rowsBefore = [
      ...container.querySelectorAll('[aria-label="Script changes"] .font-mono > div'),
    ];
    const changedRowBefore = rowsBefore.at(2);
    expect(changedRowBefore?.textContent).toBe('-b');
    expect(changedRowBefore?.className).toContain('bg-diff-delete-surface');

    rerender(<Parent newScript={'a\nb\nY'} oldScript={oldScript} tick={1} />);
    const rowsAfter = [
      ...container.querySelectorAll('[aria-label="Script changes"] .font-mono > div'),
    ];
    const changedRowAfter = rowsAfter.at(2);
    expect(changedRowAfter?.textContent).toBe(' b');
    expect(changedRowAfter?.className).toContain('text-foreground-muted');
    expect(changedRowAfter?.className).not.toContain('bg-diff-delete-surface');
    expect(container.textContent).toContain('-c');
    expect(container.textContent).toContain('+Y');
  });

  it('normalizes ECMA-262 line terminators for plain script display in every mode', () => {
    mockBuildDiff.mockClear();
    mockHighlight.mockClear();

    const script = '// note\u2028alert(1)\rconst a = 2;\r\nconst b = 3;';
    const normalized = '// note\nalert(1)\nconst a = 2;\nconst b = 3;';

    const createView = render(<Parent newScript={script} oldScript={undefined} tick={0} />);
    expect(createView.container.querySelector('code')?.textContent).toBe(normalized);
    createView.unmount();

    const unchangedView = render(<Parent newScript={script} oldScript={script} tick={0} />);
    expect(unchangedView.container.textContent).toContain('Script (unchanged)');
    expect(unchangedView.container.querySelector('code')?.textContent).toBe(normalized);
    unchangedView.unmount();

    const oversized = Array.from(
      { length: MAX_DIFF_LINES + 1 },
      (_unused, index) => `line ${index}`
    ).join('\u2028');
    const tooLargeView = render(<Parent newScript={oversized} oldScript="small" tick={0} />);
    expect(tooLargeView.container.textContent).toContain('Script too large to diff line by line.');
    expect(tooLargeView.container.querySelector('code')?.textContent).toContain('line 0\nline 1\n');
    tooLargeView.unmount();
  });

  it('renders distinct terminator badges without treating literal text as a separator', () => {
    mockBuildDiff.mockClear();
    mockHighlight.mockClear();

    const literalView = render(
      <Parent
        newScript={'const a = "U+2028";\nalert(2)'}
        oldScript={'const a = "\\u2028";\nalert(1)'}
        tick={0}
      />
    );
    expect(literalView.container.querySelector('[data-leading-terminator]')).toBeNull();
    expect(literalView.container.textContent).toContain('\\u2028');
    expect(literalView.container.textContent).toContain('U+2028');
    literalView.unmount();

    for (const [separator, label] of [
      ['\u2028', 'U+2028'],
      ['\u2029', 'U+2029'],
    ] as const) {
      const view = render(<Parent newScript={`a${separator}b`} oldScript="a\nb" tick={0} />);
      const badge = view.container.querySelector(`[data-leading-terminator="${label}"]`);
      expect(badge?.textContent).toBe(label);
      expect(badge?.getAttribute('title')).toContain(label);
      expect(badge?.className).toContain('select-none');
      view.unmount();
    }

    const rawTemplateView = render(
      <Parent
        newScript={'const v = String.raw`a\nb`;'}
        oldScript={'const v = String.raw`a\r\nb`;'}
        tick={0}
      />
    );
    expect(
      rawTemplateView.container.querySelector('[data-leading-terminator="CRLF"]')?.textContent
    ).toBe('CRLF');
    expect(
      rawTemplateView.container.querySelector('[data-leading-terminator="LF"]')?.textContent
    ).toBe('LF');
    rawTemplateView.unmount();
  });

  it('renders full long plain scripts without collapsing in every plain-script mode', () => {
    mockBuildDiff.mockClear();
    mockHighlight.mockClear();

    const longScript = lines(20, 'line');
    const expectExpanded = (container: HTMLElement): void => {
      expect(container.querySelector('button')).toBeNull();
      expect(container.querySelector('code')?.textContent).toContain('line20');
    };

    const createView = render(<Parent newScript={longScript} oldScript={undefined} tick={0} />);
    expectExpanded(createView.container);
    createView.unmount();

    const unchangedView = render(<Parent newScript={longScript} oldScript={longScript} tick={0} />);
    expect(unchangedView.container.textContent).toContain('Script (unchanged)');
    expectExpanded(unchangedView.container);
    unchangedView.unmount();

    mockBuildDiff.mockReturnValueOnce({ kind: 'tooLarge' });
    const tooLargeView = render(<Parent newScript={longScript} oldScript="short" tick={0} />);
    expect(tooLargeView.container.textContent).toContain('Script too large to diff line by line.');
    expectExpanded(tooLargeView.container);
    tooLargeView.unmount();
  });

  it('highlights executable code after a line terminator inside a comment', () => {
    mockBuildDiff.mockClear();
    mockHighlight.mockClear();

    for (const terminator of ['\r', '\u2028', '\u2029']) {
      mockBuildDiff.mockReturnValueOnce({
        hunks: [
          {
            header: '@@ -1,1 +1,1 @@',
            lines: [{ kind: 'add', text: `// note${terminator}alert(1)` }],
          },
        ],
        kind: 'hunks',
      });
      const view = render(<Parent newScript="new" oldScript="old" tick={0} />);
      const spans = [
        ...view.container.querySelectorAll('[aria-label="Script changes"] .font-mono span'),
      ].map(span => ({ className: span.className, textContent: span.textContent }));
      expect(spans).toContainEqual({
        className: 'text-syntax-comment',
        textContent: '// note',
      });
      expect(spans).toContainEqual({ className: 'text-syntax-number', textContent: '1' });
      view.unmount();
    }
  });

  it('handles tooLarge scripts and skips recomputation on unrelated re-renders', () => {
    mockBuildDiff.mockClear();
    mockHighlight.mockClear();

    const oldScript = lines(MAX_DIFF_LINES + 1, 'a');
    const newScript = lines(MAX_DIFF_LINES + 1, 'b');

    const { container, rerender } = render(
      <Parent newScript={newScript} oldScript={oldScript} tick={0} />
    );
    expect(mockBuildDiff).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('Script too large to diff line by line.');

    rerender(<Parent newScript={newScript} oldScript={oldScript} tick={1} />);
    expect(mockBuildDiff).toHaveBeenCalledTimes(1);
    expect(mockHighlight).not.toHaveBeenCalled();
  });
});
