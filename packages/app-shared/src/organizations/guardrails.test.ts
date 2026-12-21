import { describe, expect, it } from 'vitest';

import {
  ENKRYPT_CONFIGURABLE_INPUT_DETECTOR_IDS,
  ENKRYPT_PII_GROUPS,
  isKiloEncryptEnabled,
} from './guardrails';

describe('Enkrypt guardrail constants', () => {
  it('lists the configurable input detectors in display order', () => {
    expect(ENKRYPT_CONFIGURABLE_INPUT_DETECTOR_IDS).toEqual(['injection_attack', 'pii']);
  });

  it('lists the selectable PII groups in display order', () => {
    expect(ENKRYPT_PII_GROUPS).toEqual(['api_key', 'credentials', 'personal_info', 'contact_info']);
  });

  it('has no duplicate detector ids or PII groups', () => {
    expect(new Set(ENKRYPT_CONFIGURABLE_INPUT_DETECTOR_IDS).size).toBe(
      ENKRYPT_CONFIGURABLE_INPUT_DETECTOR_IDS.length
    );
    expect(new Set(ENKRYPT_PII_GROUPS).size).toBe(ENKRYPT_PII_GROUPS.length);
  });
});

describe('isKiloEncryptEnabled', () => {
  it('is off unless the organization setting is explicitly true', () => {
    expect(isKiloEncryptEnabled(undefined)).toBe(false);
    expect(isKiloEncryptEnabled(null)).toBe(false);
    expect(isKiloEncryptEnabled({})).toBe(false);
    expect(isKiloEncryptEnabled({ kilo_encrypt: undefined })).toBe(false);
    expect(isKiloEncryptEnabled({ kilo_encrypt: null })).toBe(false);
    expect(isKiloEncryptEnabled({ kilo_encrypt: false })).toBe(false);
    expect(isKiloEncryptEnabled({ kilo_encrypt: true })).toBe(true);
  });
});
