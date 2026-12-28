import {
  isLocalKiloManualCodeReview,
  isProviderPublishingManualCodeReview,
  MANUAL_CODE_REVIEW_OUTPUT_MODE_FIELD,
  MANUAL_CODE_REVIEW_OUTPUT_MODE_KILO,
  MANUAL_CODE_REVIEW_OUTPUT_MODE_PROVIDER,
  MANUAL_CODE_REVIEW_OUTPUT_MODES,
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

describe('shouldPublishCodeReviewToProvider', () => {
  it('publishes an absent config', () => {
    expect(shouldPublishCodeReviewToProvider({ manual_config: null })).toBe(true);
    expect(shouldPublishCodeReviewToProvider({ manual_config: undefined })).toBe(true);
  });

  it('publishes a provider config', () => {
    expect(
      shouldPublishCodeReviewToProvider({
        manual_config: { ...validConfig(), outputMode: 'provider' },
      })
    ).toBe(true);
  });

  it('does not publish a kilo config', () => {
    expect(
      shouldPublishCodeReviewToProvider({ manual_config: { ...validConfig(), outputMode: 'kilo' } })
    ).toBe(false);
  });

  it('throws on a malformed config instead of silently publishing', () => {
    expect(() => shouldPublishCodeReviewToProvider({ manual_config: legacyConfig() })).toThrow();
  });
});

describe('isLocalKiloCodeReview', () => {
  it('is false for absent and provider configs', () => {
    expect(isLocalKiloCodeReview({ manual_config: null })).toBe(false);
    expect(isLocalKiloCodeReview({ manual_config: undefined })).toBe(false);
    expect(
      isLocalKiloCodeReview({ manual_config: { ...validConfig(), outputMode: 'provider' } })
    ).toBe(false);
  });

  it('is true for a kilo config', () => {
    expect(isLocalKiloCodeReview({ manual_config: { ...validConfig(), outputMode: 'kilo' } })).toBe(
      true
    );
  });

  it('throws on a malformed config instead of silently classifying it', () => {
    expect(() => isLocalKiloCodeReview({ manual_config: legacyConfig() })).toThrow();
  });
});

describe('canonical manual review output mode contract', () => {
  it('exports the stored field name and output mode values', () => {
    expect(MANUAL_CODE_REVIEW_OUTPUT_MODE_FIELD).toBe('outputMode');
    expect(MANUAL_CODE_REVIEW_OUTPUT_MODE_PROVIDER).toBe('provider');
    expect(MANUAL_CODE_REVIEW_OUTPUT_MODE_KILO).toBe('kilo');
    expect(MANUAL_CODE_REVIEW_OUTPUT_MODES).toEqual(['provider', 'kilo']);
    expect(ManualCodeReviewOutputModeSchema.options).toEqual(['provider', 'kilo']);
  });

  it('treats absent and provider configs as provider-publishing, not local-Kilo', () => {
    for (const config of [null, { outputMode: 'provider' as const }]) {
      expect(isProviderPublishingManualCodeReview(config)).toBe(true);
      expect(isLocalKiloManualCodeReview(config)).toBe(false);
    }
  });

  it('treats kilo configs as local-Kilo and not provider-publishing', () => {
    const config = { outputMode: 'kilo' as const };
    expect(isProviderPublishingManualCodeReview(config)).toBe(false);
    expect(isLocalKiloManualCodeReview(config)).toBe(true);
  });

  it('matches the review-level helpers for every stored shape', () => {
    const cases: Array<{ manual_config: unknown; publishes: boolean; localKilo: boolean }> = [
      { manual_config: null, publishes: true, localKilo: false },
      {
        manual_config: { ...validConfig(), outputMode: 'provider' },
        publishes: true,
        localKilo: false,
      },
      {
        manual_config: { ...validConfig(), outputMode: 'kilo' },
        publishes: false,
        localKilo: true,
      },
    ];
    for (const { manual_config, publishes, localKilo } of cases) {
      expect(shouldPublishCodeReviewToProvider({ manual_config })).toBe(publishes);
      expect(isLocalKiloCodeReview({ manual_config })).toBe(localKilo);
    }
  });
});

describe('ManualCodeReviewConfigSchema', () => {
  it('rejects a config without agentConfig', () => {
    const result = ManualCodeReviewConfigSchema.safeParse(legacyConfig());
    expect(result.success).toBe(false);
  });
});
