import { describe, expect, test } from '@jest/globals';
import { formatRequestLogProvider } from './provider-label';

describe('formatRequestLogProvider', () => {
  test.each<string | null>([null, '', '   '])(
    'returns null when the inference provider is %p',
    inferenceProvider => {
      expect(formatRequestLogProvider(inferenceProvider)).toBeNull();
    }
  );

  test('returns the prettified inference provider without a gateway prefix', () => {
    expect(formatRequestLogProvider('deepinfra')).toBe('DeepInfra');
    expect(formatRequestLogProvider('bedrock')).toBe('Amazon Bedrock');
    expect(formatRequestLogProvider('novita')).toBe('Novita AI');
    expect(formatRequestLogProvider('meituan')).toBe('Meituan LongCat');
  });

  test('resolves known inference providers case-insensitively', () => {
    expect(formatRequestLogProvider('DEEPINFRA')).toBe('DeepInfra');
    expect(formatRequestLogProvider('MEITUAN')).toBe('Meituan LongCat');
  });

  test.each(['  acme labs  ', 'acme-labs', 'acme_labs', 'acme--__labs'])(
    'title-cases the unknown inference provider %s with spaces',
    inferenceProvider => {
      expect(formatRequestLogProvider(inferenceProvider)).toBe('Acme Labs');
    }
  );

  test('does not treat Object.prototype names as known inference providers', () => {
    expect(formatRequestLogProvider('constructor')).toBe('Constructor');
  });

  test('names private providers it is given, and labels the others generically', () => {
    const names = new Map([['private-a1b2c3d4e5', 'Internal gateway']]);

    expect(formatRequestLogProvider(' private-a1b2c3d4e5 ', names)).toBe('Internal gateway');
    expect(formatRequestLogProvider('private-f6g7h8i9j0', names)).toBe('Private F6g7h8i9j0');
    expect(formatRequestLogProvider('constructor', names)).toBe('Constructor');
  });
});
