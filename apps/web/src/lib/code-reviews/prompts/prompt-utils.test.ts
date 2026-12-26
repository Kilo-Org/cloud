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
});
