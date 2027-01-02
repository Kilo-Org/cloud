import { describe, expect, expectTypeOf, it } from 'vitest';

import {
  detectorChoice,
  ENKRYPT_CONFIGURABLE_INPUT_DETECTOR_IDS,
  ENKRYPT_DETECTOR_LIMITS,
  ENKRYPT_PII_GROUPS,
  ENKRYPT_REVISE_DETECTOR_ACTIONS,
  ENKRYPT_RULE_FRAMEWORKS,
  enkryptGuardrailsConfigKey,
  enkryptGuardrailsConfigsEqual,
  EnkryptGuardrailsFormDraftSchema,
  EnkryptPiiGroupSchema,
  EnkryptPolicyRuleSchema,
  EnkryptReviseDetectorActionSchema,
  EnkryptTopicsSchema,
  GUARDRAILS_UNAVAILABLE_MESSAGE,
  hasBlockingDetector,
  hasEnabledConfigurableInputDetector,
  hasRequiredPiiGroups,
  hasUniquePiiGroups,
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

describe('GUARDRAILS_UNAVAILABLE_MESSAGE', () => {
  it('owns the exact wire refusal shared by server and client classification', () => {
    expect(GUARDRAILS_UNAVAILABLE_MESSAGE).toBe(
      'AI Guardrails is not available for this organization.'
    );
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

  it('rejects policy rules with values outside the shared detector contract', () => {
    const rule = {
      id: 'rule-1',
      display_text: 'No secrets',
      text: 'Do not request or reveal credentials.',
      risk_category: 'security_fraud',
      applicability: 'user',
      severity: 'high',
      frameworks: ['owasp_llm_2025'],
    };
    const draft = {
      inputEnabled: true,
      groupId: null,
      detectors: {
        injection_attack: { enabled: true, action: 'log' },
        pii: { enabled: false, action: 'log', groups: [] },
        keyword_detector: { enabled: false, action: 'block', banned_keywords: [] },
        topic_detector: { enabled: false, topic: [] },
        policy_violation: {
          enabled: false,
          action: 'block',
          format: 'rules',
          policy_text: '',
          rules: [rule],
        },
        toxicity: { enabled: false },
        nsfw: { enabled: false },
        bias: { enabled: false, action: 'log' },
        sponge_attack: { enabled: false },
      },
    };
    const withRule = (overrides: Partial<typeof rule>) => ({
      ...draft,
      detectors: {
        ...draft.detectors,
        policy_violation: {
          ...draft.detectors.policy_violation,
          rules: [{ ...rule, ...overrides }],
        },
      },
    });
    const withPolicy = (overrides: Partial<typeof draft.detectors.policy_violation>) => ({
      ...draft,
      detectors: {
        ...draft.detectors,
        policy_violation: { ...draft.detectors.policy_violation, ...overrides },
      },
    });

    expect(EnkryptGuardrailsFormDraftSchema.safeParse(draft).success).toBe(true);
    expect(EnkryptPolicyRuleSchema.safeParse(rule).success).toBe(true);
    expect(isEnkryptGuardrailsFormDraft(withRule({ risk_category: 'unknown' }))).toBe(false);
    expect(isEnkryptGuardrailsFormDraft(withRule({ applicability: 'assistant' }))).toBe(false);
    expect(isEnkryptGuardrailsFormDraft(withRule({ severity: 'none' }))).toBe(false);
    expect(isEnkryptGuardrailsFormDraft(withRule({ frameworks: ['unknown'] }))).toBe(false);
    expect(isEnkryptGuardrailsFormDraft(withPolicy({ format: 'unknown' }))).toBe(false);
    expect(
      isEnkryptGuardrailsFormDraft(
        withPolicy({
          format: 'policy_text',
          policy_text: 'x'.repeat(ENKRYPT_DETECTOR_LIMITS.policyTextLength + 1),
        })
      )
    ).toBe(false);
    expect(
      isEnkryptGuardrailsFormDraft({
        ...draft,
        detectors: {
          ...draft.detectors,
          keyword_detector: {
            enabled: false,
            action: 'block',
            banned_keywords: Array.from(
              { length: ENKRYPT_DETECTOR_LIMITS.keywords + 1 },
              (_, index) => `keyword-${index}`
            ),
          },
        },
      })
    ).toBe(false);
  });

  it('enforces policy rule and topic detector bounds', () => {
    const rule = {
      id: 'rule-1',
      display_text: 'No secrets',
      text: 'Do not request or reveal credentials.',
      risk_category: 'security_fraud',
      applicability: 'user',
      severity: 'high',
      frameworks: ['owasp_llm_2025'],
    };
    const draftFor = (
      overrides: {
        rule?: Partial<typeof rule>;
        topic?: string[];
        frameworks?: string[];
      } = {}
    ) => ({
      inputEnabled: true,
      groupId: null,
      detectors: {
        injection_attack: { enabled: false, action: 'log' },
        pii: { enabled: false, action: 'log', groups: [] },
        keyword_detector: { enabled: false, action: 'block', banned_keywords: [] },
        topic_detector: { enabled: false, topic: overrides.topic ?? [] },
        policy_violation: {
          enabled: false,
          action: 'block',
          format: 'rules',
          policy_text: '',
          rules: [
            { ...rule, frameworks: overrides.frameworks ?? rule.frameworks, ...overrides.rule },
          ],
        },
        toxicity: { enabled: false },
        nsfw: { enabled: false },
        bias: { enabled: false, action: 'log' },
        sponge_attack: { enabled: false },
      },
    });
    const rejectsBoth = (value: unknown) => {
      expect(EnkryptGuardrailsFormDraftSchema.safeParse(value).success).toBe(false);
      expect(isEnkryptGuardrailsFormDraft(value)).toBe(false);
    };
    const acceptsBoth = (value: unknown) => {
      expect(EnkryptGuardrailsFormDraftSchema.safeParse(value).success).toBe(true);
      expect(isEnkryptGuardrailsFormDraft(value)).toBe(true);
    };
    const maxRuleId = 'a'.repeat(ENKRYPT_DETECTOR_LIMITS.ruleIdLength);
    const maxDisplayText = 'd'.repeat(ENKRYPT_DETECTOR_LIMITS.ruleDisplayTextLength);
    const maxRuleText = 't'.repeat(ENKRYPT_DETECTOR_LIMITS.ruleTextLength);

    // Rule ID: trimmed valid at exact max length, rejects empty, too long, and invalid characters.
    expect(EnkryptPolicyRuleSchema.parse({ ...rule, id: `  ${maxRuleId}  ` }).id).toBe(maxRuleId);
    acceptsBoth(draftFor({ rule: { id: `  ${maxRuleId}  ` } }));
    for (const id of ['', '   ', 'a'.repeat(ENKRYPT_DETECTOR_LIMITS.ruleIdLength + 1), 'bad id!']) {
      expect(EnkryptPolicyRuleSchema.safeParse({ ...rule, id }).success).toBe(false);
      rejectsBoth(draftFor({ rule: { id } }));
    }

    // Display text: empty allowed, exact max allowed, over max rejected.
    expect(EnkryptPolicyRuleSchema.safeParse({ ...rule, display_text: '' }).success).toBe(true);
    expect(
      EnkryptPolicyRuleSchema.parse({ ...rule, display_text: `  ${maxDisplayText}  ` }).display_text
    ).toBe(maxDisplayText);
    acceptsBoth(draftFor({ rule: { display_text: '' } }));
    acceptsBoth(draftFor({ rule: { display_text: maxDisplayText } }));
    const tooLongDisplayText = 'd'.repeat(ENKRYPT_DETECTOR_LIMITS.ruleDisplayTextLength + 1);
    expect(
      EnkryptPolicyRuleSchema.safeParse({ ...rule, display_text: tooLongDisplayText }).success
    ).toBe(false);
    rejectsBoth(draftFor({ rule: { display_text: tooLongDisplayText } }));

    // Rule text: trimmed at exact max allowed, empty/whitespace/too long rejected.
    expect(EnkryptPolicyRuleSchema.parse({ ...rule, text: `  ${maxRuleText}  ` }).text).toBe(
      maxRuleText
    );
    acceptsBoth(draftFor({ rule: { text: `  ${maxRuleText}  ` } }));
    const tooLongRuleText = 't'.repeat(ENKRYPT_DETECTOR_LIMITS.ruleTextLength + 1);
    for (const text of ['', '   ', tooLongRuleText]) {
      expect(EnkryptPolicyRuleSchema.safeParse({ ...rule, text }).success).toBe(false);
      rejectsBoth(draftFor({ rule: { text } }));
    }

    // Frameworks: exact limit allowed, one over rejected.
    expect(
      EnkryptPolicyRuleSchema.safeParse({ ...rule, frameworks: [...ENKRYPT_RULE_FRAMEWORKS] })
        .success
    ).toBe(true);
    acceptsBoth(draftFor({ frameworks: [...ENKRYPT_RULE_FRAMEWORKS] }));
    const tooManyFrameworks = [...ENKRYPT_RULE_FRAMEWORKS, ENKRYPT_RULE_FRAMEWORKS[0]];
    expect(
      EnkryptPolicyRuleSchema.safeParse({ ...rule, frameworks: tooManyFrameworks }).success
    ).toBe(false);
    rejectsBoth(draftFor({ frameworks: tooManyFrameworks }));

    // Topics: entries are trimmed before checking length; empty/whitespace entries rejected.
    const maxTopic = 'x'.repeat(ENKRYPT_DETECTOR_LIMITS.topicLength);
    expect(EnkryptTopicsSchema.parse([`  ${maxTopic}  `])).toEqual([maxTopic]);
    acceptsBoth(draftFor({ topic: [`  ${maxTopic}  `] }));
    const tooLongTopic = 'x'.repeat(ENKRYPT_DETECTOR_LIMITS.topicLength + 1);
    for (const topic of [[''], ['   '], [tooLongTopic]]) {
      expect(EnkryptTopicsSchema.safeParse(topic).success).toBe(false);
      rejectsBoth(draftFor({ topic }));
    }

    // Topic count: exact limit allowed, one over rejected.
    const maxTopics = Array.from(
      { length: ENKRYPT_DETECTOR_LIMITS.topics },
      (_, index) => `topic-${index}`
    );
    expect(EnkryptTopicsSchema.safeParse(maxTopics).success).toBe(true);
    acceptsBoth(draftFor({ topic: maxTopics }));
    const tooManyTopics = [...maxTopics, 'topic-extra'];
    expect(EnkryptTopicsSchema.safeParse(tooManyTopics).success).toBe(false);
    rejectsBoth(draftFor({ topic: tooManyTopics }));
  });

  it('shares the input-detector and PII-group save predicates', () => {
    const off = {
      injection_attack: { enabled: false },
      pii: { enabled: false },
    };
    expect(hasEnabledConfigurableInputDetector(off)).toBe(false);
    expect(
      hasEnabledConfigurableInputDetector({
        ...off,
        injection_attack: { enabled: true },
      })
    ).toBe(true);
    expect(hasEnabledConfigurableInputDetector({ ...off, pii: { enabled: true } })).toBe(true);
    const withKeywordDetector = { ...off, keyword_detector: { enabled: true } };
    expect(hasEnabledConfigurableInputDetector(withKeywordDetector)).toBe(false);

    expect(hasRequiredPiiGroups({ enabled: false, groups: [] })).toBe(true);
    expect(hasRequiredPiiGroups({ enabled: true, groups: [] })).toBe(false);
    expect(hasRequiredPiiGroups({ enabled: true, groups: ['api_key'] })).toBe(true);
    expect(hasUniquePiiGroups(['api_key', 'credentials'])).toBe(true);
    expect(hasUniquePiiGroups(['api_key', 'api_key'])).toBe(false);
  });
});

describe('shared guardrails config identity', () => {
  const baseConfig = (ruleText = 'First rule') => ({
    enabled: true,
    group_id: null as string | null,
    detectors: {
      injection_attack: { enabled: true, action: 'log' as const },
      pii: { enabled: true, action: 'log' as const, groups: ['api_key', 'credentials'] },
      policy_violation: {
        enabled: true,
        action: 'block' as const,
        format: 'rules' as const,
        policy_text: '',
        rules: [
          {
            id: 'rule-1',
            display_text: 'Rule one',
            text: ruleText,
            risk_category: 'privacy_data_protection' as const,
            applicability: 'user' as const,
            severity: 'high' as const,
            frameworks: ['gdpr' as const],
          },
        ],
      },
    },
  });

  it('ignores PII group order and object key order in keys and equality', () => {
    const saved = baseConfig();
    const reordered = {
      ...saved,
      detectors: {
        ...saved.detectors,
        pii: {
          ...saved.detectors.pii,
          groups: [...saved.detectors.pii.groups].reverse(),
        },
      },
    };

    expect(enkryptGuardrailsConfigKey(reordered)).toBe(enkryptGuardrailsConfigKey(saved));
    expect(enkryptGuardrailsConfigsEqual(reordered, saved)).toBe(true);
  });

  it('treats a null and an empty group id as equivalent', () => {
    const saved = baseConfig();
    const withoutGroup = { ...saved, group_id: '' };

    expect(enkryptGuardrailsConfigKey(withoutGroup)).toBe(enkryptGuardrailsConfigKey(saved));
    expect(enkryptGuardrailsConfigsEqual(withoutGroup, saved)).toBe(true);
  });

  it('detects field changes generically without enumerating detectors or rule fields', () => {
    const saved = baseConfig();
    const changedRule = baseConfig('Changed rule');
    const changedDetector = baseConfig();
    (changedDetector.detectors as Record<string, unknown>).extra_detector = { enabled: true };

    expect(enkryptGuardrailsConfigsEqual(saved, changedRule)).toBe(false);
    expect(enkryptGuardrailsConfigKey(saved)).not.toBe(enkryptGuardrailsConfigKey(changedRule));
    expect(enkryptGuardrailsConfigsEqual(saved, changedDetector)).toBe(false);
  });
});
