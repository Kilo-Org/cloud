import { afterEach, describe, expect, it, vi } from 'vitest';

import { normalizeTerminalOutput } from '@kilocode/app-shared/control-plane';

import { prepareMonoScrollContent } from './mono-scroll-block-model';
import { normalizeTerminalOutputForDisplay } from './normalize-terminal-output';

describe('normalizeTerminalOutputForDisplay', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('does not rescan for newlines on each carriage return in display output', () => {
    const input = `${'progress\r'.repeat(500)}done`;
    const indexOfSpy = vi.spyOn(String.prototype, 'indexOf');

    const result = normalizeTerminalOutputForDisplay(input, 10000);
    const newlineSearches = indexOfSpy.mock.calls.filter(([search]) => search === '\n').length;

    expect(result).toEqual({ text: 'done', isTruncated: false, hasContent: true });
    expect(newlineSearches).toBeLessThanOrEqual(8);
  });

  it('does not rescan for carriage returns on each newline in display output', () => {
    const lines = '   \n'.repeat(500);
    const input = `\u001B[0m${lines}value`;
    const indexOfSpy = vi.spyOn(String.prototype, 'indexOf');

    const result = normalizeTerminalOutputForDisplay(input, 10000);
    const crSearches = indexOfSpy.mock.calls.filter(([search]) => search === '\r').length;

    expect(result).toEqual({ text: `${lines}value`, isTruncated: false, hasContent: true });
    expect(crSearches).toBeLessThanOrEqual(8);
  });

  it('bounds display output to the same result as normalizing the complete payload first', () => {
    const cap = 12;
    const inputs = [
      'plain text longer than the cap',
      `\u001B[31m${'a'.repeat(30)}\u001B[0m`,
      `${'a'.repeat(30)}\r${'b'.repeat(30)}`,
      `${'line\n'.repeat(20)}\u001B[32mdone\u001B[0m`,
      `\u001B[31mred\u001B[0m\r\u001B[32mpassed\u001B[0m\n${'tail\n'.repeat(10)}`,
      `${' '.repeat(20)}late`,
      ' '.repeat(20),
      `before \u001B[31`,
      `${'x'.repeat(12)}🙂${'y'.repeat(12)}`,
      `a\nb\nc\nd\ne\nf\ng\nh`,
    ];
    for (const input of inputs) {
      const expected = prepareMonoScrollContent(normalizeTerminalOutput(input), cap);
      const actual = normalizeTerminalOutputForDisplay(input, cap);
      expect(actual.text).toBe(expected.displayText);
      expect(actual.isTruncated).toBe(expected.isTruncated);
      expect(actual.hasContent).toBe(/\S/.test(normalizeTerminalOutput(input)));
    }
  });

  it('scans carriage-return frames beyond the cap before selecting the visible frame', () => {
    const input = `${'a'.repeat(50)}\r${'b'.repeat(50)}`;
    const actual = normalizeTerminalOutputForDisplay(input, 10);
    expect(actual.text).toBe('b'.repeat(10));
    expect(actual.isTruncated).toBe(true);
    expect(actual.hasContent).toBe(true);
  });

  it('reports content beyond a whitespace-only display prefix for empty-state decisions', () => {
    const spacesOnly = normalizeTerminalOutputForDisplay(' '.repeat(50), 10);
    expect(spacesOnly).toEqual({ text: ' '.repeat(10), isTruncated: true, hasContent: false });

    const contentLater = normalizeTerminalOutputForDisplay(`${' '.repeat(30)}z`, 10);
    expect(contentLater).toEqual({ text: ' '.repeat(10), isTruncated: true, hasContent: true });
  });

  it('preserves incomplete escape sequences beyond the cap as literal text', () => {
    const input = `${'x'.repeat(20)}\u001B[31`;
    const expected = prepareMonoScrollContent(normalizeTerminalOutput(input), 10);
    const actual = normalizeTerminalOutputForDisplay(input, 10);
    expect(actual.text).toBe(expected.displayText);
    expect(actual.isTruncated).toBe(true);
    expect(actual.hasContent).toBe(true);
  });
});
