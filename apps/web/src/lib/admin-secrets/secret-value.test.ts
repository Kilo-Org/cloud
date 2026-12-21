import { describe, expect, it } from '@jest/globals';
import {
  hasEdgeWhitespace,
  isWhitespaceOnlySecret,
  resolveSecretValueForSubmit,
} from './secret-value';

describe('hasEdgeWhitespace', () => {
  it('is false for clean values', () => {
    expect(hasEdgeWhitespace('clean-secret')).toBe(false);
    expect(hasEdgeWhitespace('line one\nline two')).toBe(false);
    expect(hasEdgeWhitespace('')).toBe(false);
  });

  it('detects leading and trailing spaces, tabs, and newlines', () => {
    expect(hasEdgeWhitespace(' secret')).toBe(true);
    expect(hasEdgeWhitespace('secret ')).toBe(true);
    expect(hasEdgeWhitespace('secret\n')).toBe(true);
    expect(hasEdgeWhitespace('\r\nsecret\r\n')).toBe(true);
    expect(hasEdgeWhitespace('\tsecret\t')).toBe(true);
  });
});

describe('resolveSecretValueForSubmit', () => {
  it('trims edge whitespace by default', () => {
    expect(resolveSecretValueForSubmit('  secret  ', false)).toBe('secret');
    expect(resolveSecretValueForSubmit('\r\nsecret\n', false)).toBe('secret');
    expect(resolveSecretValueForSubmit('clean-secret', false)).toBe('clean-secret');
  });

  it('keeps internal newlines while stripping the outer newline', () => {
    const pem = '-----BEGIN KEY-----\nabc\ndef\n-----END KEY-----\n';
    expect(resolveSecretValueForSubmit(pem, false)).toBe(
      '-----BEGIN KEY-----\nabc\ndef\n-----END KEY-----'
    );
  });

  it('preserves the exact value when the user opts in', () => {
    expect(resolveSecretValueForSubmit('  secret\n', true)).toBe('  secret\n');
    expect(resolveSecretValueForSubmit('\r\nsecret\r\n', true)).toBe('\r\nsecret\r\n');
  });
});

describe('isWhitespaceOnlySecret', () => {
  it('detects empty and whitespace-only values', () => {
    expect(isWhitespaceOnlySecret('')).toBe(true);
    expect(isWhitespaceOnlySecret('   ')).toBe(true);
    expect(isWhitespaceOnlySecret('\r\n\t \n')).toBe(true);
  });

  it('is false for real secrets with any non-whitespace content', () => {
    expect(isWhitespaceOnlySecret('secret')).toBe(false);
    expect(isWhitespaceOnlySecret('  secret  ')).toBe(false);
    expect(isWhitespaceOnlySecret('\nsecret\n')).toBe(false);
  });
});
