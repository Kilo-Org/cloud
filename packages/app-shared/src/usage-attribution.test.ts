import { describe, expect, it } from 'vitest';

import {
  FEATURE_HEADER,
  FEATURE_VALUES,
  isServerSideProductFeature,
  validateFeatureHeader,
  type FeatureValue,
} from './usage-attribution';
import * as utils from './utils';

describe('usage attribution', () => {
  it('re-exports the canonical helpers from the utils entrypoint', () => {
    expect(utils.FEATURE_HEADER).toBe(FEATURE_HEADER);
    expect(utils.FEATURE_VALUES).toBe(FEATURE_VALUES);
    expect(utils.validateFeatureHeader).toBe(validateFeatureHeader);
    expect(utils.isServerSideProductFeature).toBe(isServerSideProductFeature);
  });

  it('accepts every declared feature value after trimming and lowercasing', () => {
    for (const feature of FEATURE_VALUES) {
      expect(validateFeatureHeader(feature)).toBe(feature);
      expect(validateFeatureHeader(`  ${feature.toUpperCase()}  `)).toBe(feature);
    }
  });

  it.each([
    'mobile-chat',
    'mobile-voice-input',
    'tool-summary-translation',
    'kiloclaw',
    'kiloclaw-embedding',
  ])('accepts emitted feature %s', feature => {
    expect(validateFeatureHeader(feature)).toBe(feature);
  });

  it.each([null, '', '   ', 'unknown-feature'])('returns null for unattributed input %j', value => {
    expect(validateFeatureHeader(value)).toBeNull();
  });

  it('classifies only the server-side product features', () => {
    const serverSide: readonly FeatureValue[] = ['cloud-agent', 'code-review', 'gastown'];
    for (const feature of FEATURE_VALUES) {
      expect(isServerSideProductFeature(feature)).toBe(serverSide.includes(feature));
    }
    expect(isServerSideProductFeature(null)).toBe(false);
  });

  it('keeps the canonical header lowercase', () => {
    expect(FEATURE_HEADER).toBe('x-kilocode-feature');
  });
});
