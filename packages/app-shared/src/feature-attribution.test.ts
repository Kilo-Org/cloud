import { describe, expect, test } from 'vitest';
import {
  FEATURE_HEADER as CANONICAL_FEATURE_HEADER,
  FEATURE_VALUES as CANONICAL_FEATURE_VALUES,
} from './feature-attribution-constants';
import {
  FEATURE_HEADER,
  FEATURE_VALUES,
  isServerSideProductFeature,
  validateFeatureHeader,
} from './feature-attribution';

describe('feature attribution contract', () => {
  test('re-exports the canonical header and allow-list unchanged', () => {
    expect(FEATURE_HEADER).toBe(CANONICAL_FEATURE_HEADER);
    expect(FEATURE_VALUES).toBe(CANONICAL_FEATURE_VALUES);
    expect(FEATURE_HEADER).toBe('x-kilocode-feature');
    expect(FEATURE_VALUES).toContain('kiloclaw-embedding');
    expect(FEATURE_VALUES).toContain('kiloclaw');
  });

  test('accepts every allow-listed feature value after normalization', () => {
    for (const feature of FEATURE_VALUES) {
      expect(validateFeatureHeader(feature)).toBe(feature);
      expect(validateFeatureHeader(`  ${feature.toUpperCase()}  `)).toBe(feature);
    }
  });

  test('rejects missing and unknown feature values', () => {
    expect(validateFeatureHeader(null)).toBeNull();
    expect(validateFeatureHeader('')).toBeNull();
    expect(validateFeatureHeader('kiloclaw-embeddings')).toBeNull();
    expect(validateFeatureHeader('not-a-feature')).toBeNull();
  });

  test('classifies server-side product features only', () => {
    expect(isServerSideProductFeature('cloud-agent')).toBe(true);
    expect(isServerSideProductFeature('code-review')).toBe(true);
    expect(isServerSideProductFeature('gastown')).toBe(true);
    expect(isServerSideProductFeature('kiloclaw-embedding')).toBe(false);
    expect(isServerSideProductFeature('kiloclaw')).toBe(false);
    expect(isServerSideProductFeature(null)).toBe(false);
  });
});
