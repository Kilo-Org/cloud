/* eslint-disable max-expects, max-lines -- structural scan-count assertions over rendered component states */
// @vitest-environment jsdom

import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render } from '@testing-library/react';
import { CollapsibleCodeBlock } from './collapsible-code-block';

const lines = (count: number): string =>
  Array.from({ length: count }, (_unused, index) => `line-${index + 1}`).join('\n');

/**
 * Summarization is the only code-point scanner in this component; counting
 * codePointAt calls proves streaming skip and memoization without reaching into
 * component internals.
 */
const trackCodePointScans = (): (() => number) => {
  const spy = vi.spyOn(String.prototype, 'codePointAt');
  return () => spy.mock.calls.length;
};

describe('collapsible code block component', () => {
  it('skips summarization entirely for streaming blocks', () => {
    const scans = trackCodePointScans();
    const { container, rerender } = render(<CollapsibleCodeBlock code={lines(20)} forceExpanded />);
    expect(scans()).toBe(0);
    expect(container.querySelector('button')).toBeNull();
    expect(container.textContent).toBe(lines(20));

    rerender(<CollapsibleCodeBlock code={lines(25)} forceExpanded />);
    expect(scans()).toBe(0);
    expect(container.querySelector('button')).toBeNull();
    expect(container.textContent).toBe(lines(25));
    vi.restoreAllMocks();
  });

  it('renders short blocks as plain code without collapse chrome', () => {
    const { container } = render(<CollapsibleCodeBlock code={lines(15)} forceExpanded={false} />);
    expect(container.querySelector('button')).toBeNull();
    expect(container.textContent).toBe(lines(15));
  });

  it('collapses finalized long blocks and toggles between preview and full code', () => {
    const code = lines(20);
    const { container, getByRole } = render(
      <CollapsibleCodeBlock code={code} forceExpanded={false} />
    );

    expect(container.querySelector('code')?.textContent).toBe(lines(8));
    const showMore = getByRole('button', { name: /show more \(20 lines\)/i });
    expect(showMore.getAttribute('aria-expanded')).toBe('false');

    fireEvent.click(showMore);
    expect(container.querySelector('code')?.textContent).toBe(code);
    const showLess = getByRole('button', { name: /show less/i });
    expect(showLess.getAttribute('aria-expanded')).toBe('true');

    fireEvent.click(showLess);
    expect(container.querySelector('code')?.textContent).toBe(lines(8));
  });

  it('memoizes summaries across expand/collapse toggles and same-code re-renders', () => {
    const scans = trackCodePointScans();
    const code = lines(20);
    const { getByRole, rerender } = render(
      <CollapsibleCodeBlock code={code} forceExpanded={false} />
    );
    // The content-end check reads the last code point, then the single pass visits every code unit.
    const initialScans = scans();
    expect(initialScans).toBe(code.length + 1);

    fireEvent.click(getByRole('button', { name: /show more \(20 lines\)/i }));
    expect(scans()).toBe(initialScans);

    fireEvent.click(getByRole('button', { name: /show less/i }));
    expect(scans()).toBe(initialScans);

    rerender(<CollapsibleCodeBlock code={code} forceExpanded={false} />);
    expect(scans()).toBe(initialScans);

    const changed = lines(21);
    rerender(<CollapsibleCodeBlock code={changed} forceExpanded={false} />);
    expect(scans() - initialScans).toBe(changed.length + 1);
    vi.restoreAllMocks();
  });

  it('summarizes once when a streaming block finalizes into collapsed chrome', () => {
    const scans = trackCodePointScans();
    const code = lines(20);
    const { container, rerender } = render(<CollapsibleCodeBlock code={code} forceExpanded />);
    expect(scans()).toBe(0);
    expect(container.querySelector('button')).toBeNull();

    rerender(<CollapsibleCodeBlock code={code} forceExpanded={false} />);
    const finalizedScans = scans();
    expect(finalizedScans).toBe(code.length + 1);
    expect(container.querySelector('button')?.textContent).toContain('Show more (20 lines)');
    expect(container.querySelector('code')?.textContent).toBe(lines(8));

    rerender(<CollapsibleCodeBlock code={code} forceExpanded={false} />);
    expect(scans()).toBe(finalizedScans);

    const changed = lines(21);
    rerender(<CollapsibleCodeBlock code={changed} forceExpanded={false} />);
    expect(scans() - finalizedScans).toBe(changed.length + 1);
    vi.restoreAllMocks();
  });
});
