import { describe, expect, it, vi } from 'vitest';

import { normalizeTerminalOutput } from '@/lib/normalize-terminal-output';

describe('normalizeTerminalOutput', () => {
  it('returns empty strings and plain text unchanged', () => {
    const plain = 'first line\nsecond line';

    expect(normalizeTerminalOutput('')).toBe('');
    expect(normalizeTerminalOutput(plain)).toBe(plain);
  });

  it('strips ANSI CSI escape sequences', () => {
    expect(normalizeTerminalOutput('\u001B[31mred\u001B[0m')).toBe('red');
    expect(normalizeTerminalOutput('\u001B[1;32mgreen\u001B[0m')).toBe('green');
  });

  it('strips escape codes before collapsing carriage-return frames', () => {
    expect(normalizeTerminalOutput('\u001B[31mred\u001B[0m\r\u001B[0m')).toBe('red');
    expect(normalizeTerminalOutput('\u001B[31m\u001B[0m\r\u001B[32mpassed\u001B[0m')).toBe(
      'passed'
    );
  });

  it('preserves incomplete escape sequences', () => {
    expect(normalizeTerminalOutput('\u001B[31')).toBe('\u001B[31');
  });

  it('normalizes carriage returns on line endings', () => {
    expect(normalizeTerminalOutput('a\r\nb')).toBe('a\nb');
    expect(normalizeTerminalOutput('\r\r')).toBe('');
    expect(normalizeTerminalOutput('\r\r\n')).toBe('\n');
    expect(normalizeTerminalOutput('a\r\r\nb')).toBe('a\nb');
  });

  it('collapses carriage-return progress frames to the last non-empty frame', () => {
    expect(normalizeTerminalOutput('10%\r50%\r100%')).toBe('100%');
    expect(normalizeTerminalOutput('10%\r50%\r')).toBe('50%');
    expect(normalizeTerminalOutput('build\r\ntest\r\n')).toBe('build\ntest\n');
  });

  it('keeps CJK frames readable', () => {
    expect(normalizeTerminalOutput('你好\r世界')).toBe('世界');
  });

  it('does not use String.prototype.split', () => {
    const splitSpy = vi.spyOn(String.prototype, 'split').mockImplementation(() => {
      throw new Error('split must not be used');
    });
    let result = '';
    try {
      result = normalizeTerminalOutput('a\rb\u001B[31mc\u001B[0m\nnext');
    } finally {
      splitSpy.mockRestore();
    }
    expect(result).toBe('bc\nnext');
  });
});
