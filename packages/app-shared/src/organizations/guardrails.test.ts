import { describe, expect, expectTypeOf, it } from 'vitest';

import {
  detectorChoice,
  ENKRYPT_CONFIGURABLE_INPUT_DETECTOR_IDS,
  ENKRYPT_PII_GROUPS,
  ENKRYPT_REVISE_DETECTOR_ACTIONS,
  EnkryptGuardrailsFormDraftSchema,
  EnkryptPiiGroupSchema,
  EnkryptReviseDetectorActionSchema,
  hasBlockingDetector,
  isEnkryptGuardrailsFormDraft,
  isKiloEncryptEnabled,
  withInputDetectorChoice,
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

describe('Enkrypt detector contracts', () => {
  it('declares the action vocabulary once', () => {
    expect(ENKRYPT_REVISE_DETECTOR_ACTIONS).toEqual(['log', 'block']);
    expect(EnkryptReviseDetectorActionSchema.options).toEqual(['log', 'block']);
    expect(EnkryptPiiGroupSchema.options).toEqual([...ENKRYPT_PII_GROUPS]);
  });

  it('derives choices and preserves detector fields when toggling', () => {
    const detectors = {
      injection_attack: { enabled: true, action: 'log' as const },
      pii: { enabled: false, action: 'block' as const, groups: ['api_key', 'credentials'] },
    };
    expect(detectorChoice(detectors.injection_attack)).toBe('log');
    expect(detectorChoice({ enabled: false, action: 'block' })).toBe('off');

    const piiOn = withInputDetectorChoice(detectors, 'pii', 'log');
    expect(piiOn.pii).toEqual({
      enabled: true,
      action: 'log',
      groups: ['api_key', 'credentials'],
    });
    expectTypeOf(piiOn.pii.action).toEqualTypeOf<'log' | 'block'>();
    expectTypeOf(piiOn.pii.enabled).toEqualTypeOf<boolean>();
    expectTypeOf(piiOn.pii.groups).toEqualTypeOf<string[]>();
    expectTypeOf(piiOn.injection_attack.action).toEqualTypeOf<'log'>();
    const piiOff = withInputDetectorChoice(piiOn, 'pii', 'off');
    expect(piiOff.pii).toEqual({
      enabled: false,
      action: 'log',
      groups: ['api_key', 'credentials'],
    });
    const injectionOff = withInputDetectorChoice(piiOff, 'injection_attack', 'off');
    expect(injectionOff.injection_attack).toEqual({ enabled: false, action: 'block' });
    expectTypeOf(injectionOff.injection_attack.action).toEqualTypeOf<'log' | 'block'>();
    expect(hasBlockingDetector(injectionOff)).toBe(false);
    expect(hasBlockingDetector(withInputDetectorChoice(piiOn, 'pii', 'block'))).toBe(true);
  });

  it('validates stored guardrails drafts and accepts renderable-but-unsaveable drafts', () => {
    const draft = {
      inputEnabled: true,
      groupId: null,
      detectors: {
        injection_attack: { enabled: true, action: 'log' },
        pii: { enabled: true, action: 'log', groups: [] },
        keyword_detector: { enabled: false, action: 'block', banned_keywords: [] },
        topic_detector: { enabled: false, topic: [] },
        policy_violation: {
          enabled: false,
          action: 'block',
          format: 'rules',
          policy_text: '',
          rules: [],
        },
        toxicity: { enabled: false },
        nsfw: { enabled: false },
        bias: { enabled: false, action: 'log' },
        sponge_attack: { enabled: false },
      },
    };
    expect(EnkryptGuardrailsFormDraftSchema.safeParse(draft).success).toBe(true);
    expect(isEnkryptGuardrailsFormDraft({ ...draft, legacy: true })).toBe(true);
    expect(isEnkryptGuardrailsFormDraft({ ...draft, inputEnabled: 'yes' })).toBe(false);
    expect(
      isEnkryptGuardrailsFormDraft({
        ...draft,
        detectors: {
          ...draft.detectors,
          pii: { ...draft.detectors.pii, groups: ['api_key', 'api_key'] },
        },
      })
    ).toBe(false);
    expect(
      isEnkryptGuardrailsFormDraft({
        ...draft,
        detectors: { ...draft.detectors, injection_attack: { enabled: true, action: 'warn' } },
      })
    ).toBe(false);
  });
});
