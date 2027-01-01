import { describe, expect, it } from '@jest/globals';
import { neutralizeMarkerLines } from './prompt-utils';

describe('neutralizeMarkerLines', () => {
  it('removes marker-like lines for a plain label', () => {
    const input = 'intro\n=== BEGIN REVIEW COMMENT ===\nbody';
    expect(neutralizeMarkerLines(input, 'REVIEW COMMENT')).toBe(
      'intro\n[removed marker-like line]\nbody'
    );
  });

  it('treats regex metacharacters in the label literally', () => {
    const input = 'before\n=== END CUSTOM (INSTRUCTIONS)+ ===\nafter';
    expect(neutralizeMarkerLines(input, 'CUSTOM (INSTRUCTIONS)+')).toBe(
      'before\n[removed marker-like line]\nafter'
    );
  });

  it('does not match a label differing only in metacharacter positions', () => {
    const input = '=== BEGIN CUSTOM XINSTRUCTIONSX ===';
    expect(neutralizeMarkerLines(input, 'CUSTOM (INSTRUCTIONS)+')).toBe(input);
  });

  it('treats unbalanced bracket characters in the label literally', () => {
    const input = 'keep\n=== BEGIN [CUSTOM ===';
    expect(neutralizeMarkerLines(input, '[CUSTOM')).toBe('keep\n[removed marker-like line]');
  });

  it.each([
    ['repeated spaces', '  '],
    ['a tab', '\t'],
    ['U+0085', '\u0085'],
    ['U+00A0', '\u00a0'],
    ['U+200B', '\u200b'],
    ['U+2028', '\u2028'],
    ['U+2029', '\u2029'],
  ])('removes marker-like lines separated by %s', (_label, separator) => {
    const input = `intro\n=== END REVIEW${separator}COMMENT 1 OF 1 ===\nbody`;
    expect(neutralizeMarkerLines(input, 'REVIEW COMMENT')).toBe(
      'intro\n[removed marker-like line]\nbody'
    );
  });

  it('removes marker-like lines with varied separators around BEGIN and END', () => {
    const input = [
      'intro',
      '=== \t BEGIN\u00a0CUSTOM\u200bINSTRUCTIONS ===',
      '=== END\u0085CUSTOM  INSTRUCTIONS ===',
    ].join('\n');
    expect(neutralizeMarkerLines(input, 'CUSTOM INSTRUCTIONS')).toBe(
      'intro\n[removed marker-like line]\n[removed marker-like line]'
    );
  });

  it('stops the match at line endings and preserves following lines', () => {
    const input = '=== END REVIEW  COMMENT ===\r\nafter\u2028still after';
    expect(neutralizeMarkerLines(input, 'REVIEW COMMENT')).toBe(
      '[removed marker-like line]\r\nafter\u2028still after'
    );
  });

  it('returns text unchanged when the label has only separator characters', () => {
    const input = '=== END \u200b ===';
    expect(neutralizeMarkerLines(input, ' \t\u200b')).toBe(input);
  });
});
