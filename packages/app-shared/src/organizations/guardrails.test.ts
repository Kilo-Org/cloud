import { describe, expect, it } from 'vitest';

import {
  ENKRYPT_CONFIGURABLE_INPUT_DETECTOR_IDS,
  ENKRYPT_DETECTOR_ACTIONS,
  ENKRYPT_PII_GROUPS,
  EnkryptDetectorActionSchema,
  EnkryptPiiGroupSchema,
  enkryptDetectorChoice,
  enkryptInputDetectorChoicePatch,
  hasEnkryptBlockingDetector,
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

  it('derives the action and PII-group schemas from the canonical lists', () => {
    expect(ENKRYPT_DETECTOR_ACTIONS).toEqual(['log', 'block']);
    expect(EnkryptDetectorActionSchema.options).toEqual([...ENKRYPT_DETECTOR_ACTIONS]);
    expect(EnkryptPiiGroupSchema.options).toEqual([...ENKRYPT_PII_GROUPS]);
  });
});

describe('Enkrypt detector choices', () => {
  it('reads an off detector as off and an on one by its action', () => {
    expect(enkryptDetectorChoice({ enabled: false, action: 'block' })).toBe('off');
    expect(enkryptDetectorChoice({ enabled: true, action: 'log' })).toBe('log');
    expect(enkryptDetectorChoice({ enabled: true, action: 'block' })).toBe('block');
  });

  it('turns a detector on at the chosen action', () => {
    expect(enkryptInputDetectorChoicePatch('injection_attack', 'log')).toEqual({
      enabled: true,
      action: 'log',
    });
    expect(enkryptInputDetectorChoicePatch('pii', 'block')).toEqual({
      enabled: true,
      action: 'block',
    });
  });

  it('saves prompt injection off at Block and PII off at Log only', () => {
    expect(enkryptInputDetectorChoicePatch('injection_attack', 'off')).toEqual({
      enabled: false,
      action: 'block',
    });
    expect(enkryptInputDetectorChoicePatch('pii', 'off')).toEqual({
      enabled: false,
      action: 'log',
    });
  });

  it('blocks only when a configurable detector is enabled and set to Block', () => {
    const base = {
      injection_attack: { enabled: true, action: 'log' as const },
      pii: { enabled: false, action: 'block' as const },
    };
    expect(hasEnkryptBlockingDetector(base)).toBe(false);
    expect(
      hasEnkryptBlockingDetector({
        ...base,
        injection_attack: { enabled: true, action: 'block' },
      })
    ).toBe(true);
    expect(
      hasEnkryptBlockingDetector({
        ...base,
        pii: { enabled: true, action: 'block' },
      })
    ).toBe(true);
    expect(
      hasEnkryptBlockingDetector({
        injection_attack: { enabled: false, action: 'block' },
        pii: { enabled: false, action: 'block' },
      })
    ).toBe(false);
  });
});
