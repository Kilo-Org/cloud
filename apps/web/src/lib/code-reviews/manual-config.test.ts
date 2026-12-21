import {
  ManualCodeReviewConfigSchema,
  ManualCodeReviewOutputModeSchema,
  type ManualCodeReviewConfig,
} from '@kilocode/db/schema-types';
import { describe, expect, it } from '@jest/globals';

import {
  getManualCodeReviewConfig,
  getManualCodeReviewConfigForDetail,
  isLocalKiloCodeReview,
  shouldPublishCodeReviewToProvider,
} from './manual-config';

function validConfig(): ManualCodeReviewConfig {
  return {
    agentConfig: {
      review_style: 'balanced',
      focus_areas: [],
      model_slug: 'anthropic/claude-sonnet-4.6',
    },
    instructions: null,
    outputMode: 'kilo',
  };
}

// Legacy rows can carry a `manual_config` that fails the strict schema, for
// example one without `agentConfig` or with keys the schema no longer accepts.
function legacyConfig(): Record<string, unknown> {
  return { instructions: null, outputMode: 'provider', legacy_key: true };
}

function configWithOutputMode(
  outputMode: ManualCodeReviewConfig['outputMode']
): ManualCodeReviewConfig {
  return { ...validConfig(), outputMode };
}

describe('getManualCodeReviewConfig', () => {
  it('returns null for an absent config', () => {
    expect(getManualCodeReviewConfig({ manual_config: null })).toBeNull();
    expect(getManualCodeReviewConfig({ manual_config: undefined })).toBeNull();
  });

  it('returns the parsed config for a valid stored shape', () => {
    const config = validConfig();
    expect(getManualCodeReviewConfig({ manual_config: config })).toEqual(config);
  });

  it('throws on a malformed stored shape', () => {
    expect(() => getManualCodeReviewConfig({ manual_config: legacyConfig() })).toThrow();
  });
});

describe('getManualCodeReviewConfigForDetail', () => {
  it('returns the parsed config for a valid stored shape', () => {
    const config = validConfig();
    expect(getManualCodeReviewConfigForDetail({ manual_config: config })).toEqual(config);
  });

  it('returns null for an absent config', () => {
    expect(getManualCodeReviewConfigForDetail({ manual_config: null })).toBeNull();
  });

  it('returns null for a malformed stored shape instead of failing the load', () => {
    expect(getManualCodeReviewConfigForDetail({ manual_config: legacyConfig() })).toBeNull();
  });
});

describe('manual output mode predicates', () => {
  it.each([null, undefined])('treats absent manual config as provider publishing', manualConfig => {
    const review = { manual_config: manualConfig };
    expect(shouldPublishCodeReviewToProvider(review)).toBe(true);
    expect(isLocalKiloCodeReview(review)).toBe(false);
  });

  it('publishes to the provider for explicit provider mode', () => {
    const review = { manual_config: configWithOutputMode('provider') };
    expect(shouldPublishCodeReviewToProvider(review)).toBe(true);
    expect(isLocalKiloCodeReview(review)).toBe(false);
  });

  it('stays dashboard-only for explicit kilo mode', () => {
    const review = { manual_config: configWithOutputMode('kilo') };
    expect(shouldPublishCodeReviewToProvider(review)).toBe(false);
    expect(isLocalKiloCodeReview(review)).toBe(true);
  });
});

describe('ManualCodeReviewOutputModeSchema', () => {
  it('accepts only provider and kilo', () => {
    expect(ManualCodeReviewOutputModeSchema.safeParse('provider').success).toBe(true);
    expect(ManualCodeReviewOutputModeSchema.safeParse('kilo').success).toBe(true);
    expect(ManualCodeReviewOutputModeSchema.safeParse('local').success).toBe(false);
  });
});

describe('ManualCodeReviewConfigSchema', () => {
  it('rejects a config without agentConfig', () => {
    const result = ManualCodeReviewConfigSchema.safeParse(legacyConfig());
    expect(result.success).toBe(false);
  });
});
