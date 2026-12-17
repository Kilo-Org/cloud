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

  it('normalizes non-LF line terminators in plain create previews', () => {
    const { container } = render(
      <Parent newScript={'// note\u2028const a = 1;'} oldScript={undefined} tick={0} />
    );
    expect(container.querySelector('code')?.textContent).toBe('// note\nconst a = 1;');
  });

  it('normalizes non-LF line terminators in unchanged previews', () => {
    const script = '// note\u2029const a = 1;';
    const { container } = render(<Parent newScript={script} oldScript={script} tick={0} />);
    expect(container.textContent).toContain('Script (unchanged)');
    expect(container.querySelector('code')?.textContent).toBe('// note\nconst a = 1;');
  });

  it('surfaces line-ending-only differences as script changes', () => {
    const { container } = render(
      <Parent
        newScript={'const a = 1;\nconst b = 2;'}
        oldScript={'const a = 1;\r\nconst b = 2;'}
        tick={0}
      />
    );
    expect(container.textContent).toContain('Script changes');
    expect(container.textContent).toContain('Line endings changed.');
    expect(container.textContent).not.toContain('Script (unchanged)');
  });

  it('normalizes non-LF line terminators in tooLarge previews', () => {
    const oldScript = lines(MAX_DIFF_LINES + 1, 'a');
    const newScript = lines(MAX_DIFF_LINES + 1, 'b').replaceAll('\n', '\u2029');
    const { container } = render(<Parent newScript={newScript} oldScript={oldScript} tick={0} />);

    expect(container.textContent).toContain('Script too large to diff line by line.');
    expect(container.querySelector('code')?.textContent).toBe(
      Array.from({ length: 8 }, (_unused, index) => `b${index + 1}`).join('\n')
    );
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
