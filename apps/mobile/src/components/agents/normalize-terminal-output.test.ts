import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  clearNormalizeTerminalOutputCache,
  normalizeTerminalOutput,
} from '@kilocode/app-shared/control-plane';

import { prepareMonoScrollContent } from './mono-scroll-block-model';
import { normalizeTerminalOutputForDisplay } from './normalize-terminal-output';

describe('normalizeTerminalOutput', () => {
  beforeEach(() => {
    clearNormalizeTerminalOutputCache();
  });

  afterEach(() => {
    clearNormalizeTerminalOutputCache();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([
    ['plain\n  indented\ttext\n', 'plain\n  indented\ttext\n'],
    ['first\r\nsecond\r\n', 'first\nsecond\n'],
    ['10%\r50%\r100%', '100%'],
    ['10%\r50%\r', '50%'],
    ['10%\r50%\r\r', '50%'],
    ['\r\r', ''],
    ['first\r\n10%\r100%\r\ndone', 'first\n100%\ndone'],
    ['\u001B[31mfailed\u001B[0m\r\u001B[32mpassed\u001B[0m\n', 'passed\n'],
    ['\r\r\n', '\n'],
    ['a\r\r\nb', 'a\nb'],
    ['\u001B[31m\u001B[0m\r\u001B[32mpassed\u001B[0m', 'passed'],
    ['\u001B[31mred\u001B[0m\r\u001B[0m', 'red'],
    ['\u001B[31', '\u001B[31'],
    ['before \u001B[31', 'before \u001B[31'],
    ['\u001B[2J\u001B[?25l\u001B[1;32mready\u001B[0m', 'ready'],
    ['你好\r世界', '世界'],
  ])('normalizes %j without losing the final visible frame', (input, expected) => {
    expect(normalizeTerminalOutput(input)).toBe(expected);
  });

  it('returns empty and plain text unchanged without scanning for escapes', () => {
    expect(normalizeTerminalOutput('')).toBe('');
    const replaceAllSpy = vi.spyOn(String.prototype, 'replaceAll');
    const plain = 'plain output\nwith lines and tabs\t';
    expect(normalizeTerminalOutput(plain)).toBe(plain);
    expect(replaceAllSpy).not.toHaveBeenCalled();
  });

  it('avoids splitting lines while normalizing carriage-return frames', () => {
    const splitSpy = vi.spyOn(String.prototype, 'split');
    const result = normalizeTerminalOutput(
      'first\r\n10%\r\u001B[32m100%\u001B[0m\r\nsecond\r\u001B[0m\rthird'
    );
    expect(result).toBe('first\n100%\nthird');
    expect(splitSpy).not.toHaveBeenCalled();
  });

  it('does not rescan from each line start when locating the first carriage return', () => {
    const plainLines = Array.from({ length: 2000 }, (_, index) => `build step ${index}`).join('\n');
    const input = `${plainLines}\nprogress\rfinal`;

    const indexOfSpy = vi.spyOn(String.prototype, 'indexOf');
    const result = normalizeTerminalOutput(input);
    const crSearches = indexOfSpy.mock.calls.filter(([search]) => search === '\r').length;

    expect(result).toBe(`${plainLines}\nfinal`);
    expect(crSearches).toBeLessThanOrEqual(8);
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

  it('reuses normalized prefixes for ANSI-only streaming output', () => {
    const replaceAllSpy = vi.spyOn(String.prototype, 'replaceAll');
    const chunkCount = 200;
    let buffer = '';
    let expected = '';
    let finalLength = 0;

    for (let index = 0; index < chunkCount; index += 1) {
      const chunk = `\u001B[32mline ${index}\u001B[0m\n`;
      buffer += chunk;
      expected += `line ${index}\n`;
      finalLength += chunk.length;
      expect(normalizeTerminalOutput(buffer)).toBe(expected);
    }

    const processedChars = replaceAllSpy.mock.contexts.reduce<number>(
      (total, context) => total + String(context).length,
      0
    );
    expect(processedChars).toBeLessThanOrEqual(finalLength);
  });

  it('reuses exact-match results until the cache is explicitly invalidated', () => {
    const replaceAllSpy = vi.spyOn(String.prototype, 'replaceAll');
    const output = '\u001B[31mfailed\u001B[0m\r\u001B[32mpassed\u001B[0m';

    expect(normalizeTerminalOutput(output)).toBe('passed');
    expect(replaceAllSpy).toHaveBeenCalledTimes(1);

    replaceAllSpy.mockClear();
    expect(normalizeTerminalOutput(output)).toBe('passed');
    expect(replaceAllSpy).not.toHaveBeenCalled();

    clearNormalizeTerminalOutputCache();
    expect(normalizeTerminalOutput(output)).toBe('passed');
    expect(replaceAllSpy).toHaveBeenCalledTimes(1);
  });

  it('evicts least-recently-used exact entries at the entry bound', () => {
    const replaceAllSpy = vi.spyOn(String.prototype, 'replaceAll');
    const outputFor = (index: number) => `\u001B[31mvalue-${index}\u001B[0m`;
    for (let index = 0; index < 100; index += 1) {
      normalizeTerminalOutput(outputFor(index));
    }

    replaceAllSpy.mockClear();
    expect(normalizeTerminalOutput(outputFor(0))).toBe('value-0');
    expect(replaceAllSpy).not.toHaveBeenCalled();

    normalizeTerminalOutput(outputFor(100));
    replaceAllSpy.mockClear();
    expect(normalizeTerminalOutput(outputFor(1))).toBe('value-1');
    expect(replaceAllSpy).toHaveBeenCalledTimes(1);

    replaceAllSpy.mockClear();
    expect(normalizeTerminalOutput(outputFor(0))).toBe('value-0');
    expect(replaceAllSpy).not.toHaveBeenCalled();
  });

  it('evicts exact entries at the character budget', () => {
    const replaceAllSpy = vi.spyOn(String.prototype, 'replaceAll');
    const large = (char: string) => `\u001B[0m${char.repeat(200_000)}`;

    normalizeTerminalOutput(large('a'));
    normalizeTerminalOutput(large('b'));
    replaceAllSpy.mockClear();
    normalizeTerminalOutput(large('a'));
    expect(replaceAllSpy).toHaveBeenCalledTimes(1);
  });

  it('retains the cached prefix when an updated prefix exceeds the character budget', () => {
    const replaceAllSpy = vi.spyOn(String.prototype, 'replaceAll');
    const prefix = `${'\u001B[0m'.repeat(100_000)}\r\n`;
    const oversizedTail = `${'\u001B[0m'.repeat(40_000)}\r\n`;

    expect(normalizeTerminalOutput(prefix)).toBe('\n');
    expect(normalizeTerminalOutput(`${prefix}${oversizedTail}`)).toBe('\n\n');

    replaceAllSpy.mockClear();
    expect(normalizeTerminalOutput(`${prefix}${oversizedTail}\u001B[32mdone\u001B[0m\r\n`)).toBe(
      '\n\ndone\n'
    );
    const lastCall = replaceAllSpy.mock.contexts.at(-1);
    expect(lastCall).toBeDefined();
    expect(String(lastCall).length).toBeLessThan(prefix.length);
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

  it('expires cached entries after the TTL', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const replaceAllSpy = vi.spyOn(String.prototype, 'replaceAll');
    const output = '\u001B[32mready\u001B[0m';

    expect(normalizeTerminalOutput(output)).toBe('ready');
    expect(replaceAllSpy).toHaveBeenCalledTimes(1);

    vi.setSystemTime(1_000_000 + 59_999);
    replaceAllSpy.mockClear();
    expect(normalizeTerminalOutput(output)).toBe('ready');
    expect(replaceAllSpy).not.toHaveBeenCalled();

    vi.setSystemTime(1_000_000 + 60_000);
    replaceAllSpy.mockClear();
    expect(normalizeTerminalOutput(output)).toBe('ready');
    expect(replaceAllSpy).toHaveBeenCalledTimes(1);
  });
});
