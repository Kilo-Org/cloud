/* eslint-disable max-expects, max-lines, import/no-namespace, vitest/prefer-called-once -- structural call-count assertions over rendered component states */
// @vitest-environment jsdom

import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render } from '@testing-library/react';
import type * as CollapsibleCodeBlockModule from './collapsible-code-block';
import { summarizeCodeBlock } from './collapsible-code-block';
import { CollapsibleCodeBlock } from './collapsible-code-block.tsx';

// eslint-disable-next-line vitest/prefer-import-in-mock, jest/no-untyped-mock-factory
vi.mock('./collapsible-code-block', async importOriginal => {
  const actual = await importOriginal<typeof CollapsibleCodeBlockModule>();
  return {
    ...actual,
    summarizeCodeBlock: vi.fn(actual.summarizeCodeBlock),
  };
});

const lines = (count: number): string =>
  Array.from({ length: count }, (_unused, index) => `line-${index + 1}`).join('\n');

describe('collapsible code block summarization work', () => {
  it('skips summarization entirely for streaming blocks', () => {
    const summarize = vi.mocked(summarizeCodeBlock);
    summarize.mockClear();

    const { rerender } = render(<CollapsibleCodeBlock code={lines(20)} forceExpanded />);
    expect(summarize).not.toHaveBeenCalled();

    rerender(<CollapsibleCodeBlock code={lines(25)} forceExpanded />);
    expect(summarize).not.toHaveBeenCalled();
  });

  it('memoizes finalized summaries across expand/collapse toggles and same-code re-renders', () => {
    const summarize = vi.mocked(summarizeCodeBlock);
    summarize.mockClear();
    const code = lines(20);

    const { getByRole, rerender } = render(
      <CollapsibleCodeBlock code={code} forceExpanded={false} />
    );
    expect(summarize).toHaveBeenCalledTimes(1);

    fireEvent.click(getByRole('button', { name: /show more \(20 lines\)/i }));
    expect(summarize).toHaveBeenCalledTimes(1);

    fireEvent.click(getByRole('button', { name: /show less/i }));
    expect(summarize).toHaveBeenCalledTimes(1);

    rerender(<CollapsibleCodeBlock code={code} forceExpanded={false} />);
    expect(summarize).toHaveBeenCalledTimes(1);

    rerender(<CollapsibleCodeBlock code={lines(21)} forceExpanded={false} />);
    expect(summarize).toHaveBeenCalledTimes(2);
  });

  it('summarizes once when a streaming block finalizes into collapsed chrome', () => {
    const summarize = vi.mocked(summarizeCodeBlock);
    summarize.mockClear();
    const code = lines(20);

    const { container, rerender } = render(<CollapsibleCodeBlock code={code} forceExpanded />);
    expect(summarize).not.toHaveBeenCalled();
    expect(container.querySelector('button')).toBeNull();

    rerender(<CollapsibleCodeBlock code={code} forceExpanded={false} />);
    expect(summarize).toHaveBeenCalledTimes(1);
    expect(container.querySelector('button')?.textContent).toContain('Show more (20 lines)');
  });
});
