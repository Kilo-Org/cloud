import type * as z from 'zod';
import {
  ENKRYPT_DETECTOR_IDS,
  ENKRYPT_DETECTOR_LIMITS,
  EnkryptInputDetectorsSchema,
  EnkryptInputDetectorsUpdateSchema,
  EnkryptOutputDetectorsSchema,
  type EnkryptDetectorId,
  type EnkryptInputDetectors,
  type EnkryptPolicyRule,
} from '@kilocode/db/schema-types';
import {
  blockingEnkryptDetectorIds,
  buildEnkryptDetectRequestDetectors,
  createEmptyEnkryptOutputDetectors,
  createDefaultEnkryptInputDetectors,
  enabledEnkryptDetectorIds,
  ENKRYPT_CONFIGURABLE_INPUT_DETECTOR_IDS,
  ENKRYPT_CREDENTIAL_ENTITIES,
  ENKRYPT_PERSONAL_DATA_ENTITIES,
  ENKRYPT_DETECTOR_TYPES,
  ENKRYPT_SUMMARY_DETECTORS,
  enforcedEnkryptInputDetectors,
  selectedPiiEntities,
  storableEnkryptInputDetectors,
} from './detectors';

const rule: EnkryptPolicyRule = {
  id: 'priv-1',
  display_text: 'No customer records',
  text: 'User queries must not include customer account records.',
  risk_category: 'privacy_data_protection',
  applicability: 'user',
  severity: 'high',
  frameworks: ['gdpr'],
};

function allEnabled(): EnkryptInputDetectors {
  return {
    injection_attack: { enabled: true, action: 'block' },
    pii: { enabled: true, action: 'block', entities: ['pii', 'secrets', 'ip_address', 'url'] },
    keyword_detector: { enabled: true, action: 'block', banned_keywords: ['Project Phoenix'] },
    topic_detector: { enabled: true, topic: ['weapons'] },
    policy_violation: {
      enabled: true,
      action: 'block',
      format: 'rules',
      policy_text: 'Old text',
      rules: [rule],
    },
    toxicity: { enabled: true },
    nsfw: { enabled: true },
    bias: { enabled: true, action: 'log' },
    sponge_attack: { enabled: true },
  };
}

function issueMessages(input: unknown, schema: z.ZodType = EnkryptInputDetectorsSchema) {
  const result = schema.safeParse(input);
  return result.success
    ? []
    : result.error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message }));
}

describe('EnkryptInputDetectorsSchema', () => {
  it('accepts the defaults and a configuration with every detector enabled', () => {
    expect(issueMessages(createDefaultEnkryptInputDetectors())).toEqual([]);
    expect(issueMessages(allEnabled())).toEqual([]);
  });

  it('rejects detectors that are not offered yet', () => {
    for (const detector of ['system_prompt', 'copyright_ip']) {
      expect(
        EnkryptInputDetectorsSchema.safeParse({ ...allEnabled(), [detector]: { enabled: true } })
          .success
      ).toBe(false);
    }
  });

  it('rejects block messages, explanations, and saved policy names', () => {
    const detectors = allEnabled();
    expect(
      EnkryptInputDetectorsSchema.safeParse({
        ...detectors,
        injection_attack: { enabled: true, need_explanation: true },
      }).success
    ).toBe(false);
    expect(
      EnkryptInputDetectorsSchema.safeParse({
        ...detectors,
        toxicity: { enabled: true, block_message: 'Blocked' },
      }).success
    ).toBe(false);
    expect(
      EnkryptInputDetectorsSchema.safeParse({
        ...detectors,
        policy_violation: { ...detectors.policy_violation, coc_policy_name: 'Saved policy' },
      }).success
    ).toBe(false);
  });

  it('requires a log or block action on revise-type detectors only', () => {
    const detectors = allEnabled();
    expect(
      EnkryptInputDetectorsSchema.safeParse({
        ...detectors,
        pii: { enabled: true, entities: ['secrets'] },
      }).success
    ).toBe(false);
    expect(
      EnkryptInputDetectorsSchema.safeParse({
        ...detectors,
        toxicity: { enabled: true, action: 'log' },
      }).success
    ).toBe(false);
  });

  it('reads configurable detectors saved without an action as blocking and accepts log only', () => {
    const { action: _injectionAction, ...injection_attack } = allEnabled().injection_attack;
    const { action: _policyAction, ...policy_violation } = allEnabled().policy_violation;
    const saved = EnkryptInputDetectorsSchema.parse({
      ...allEnabled(),
      injection_attack,
      policy_violation,
    });
    expect(saved.injection_attack).toEqual({ enabled: true, action: 'block' });
    expect(saved.policy_violation.action).toBe('block');

    const logOnly = allEnabled();
    logOnly.injection_attack.action = 'log';
    logOnly.policy_violation.action = 'log';
    expect(EnkryptInputDetectorsSchema.parse(logOnly)).toEqual(logOnly);
    expect(
      EnkryptInputDetectorsSchema.safeParse({
        ...allEnabled(),
        injection_attack: { enabled: true, action: 'revise' },
      }).success
    ).toBe(false);
  });

  it('requires the settings an enabled detector needs', () => {
    const detectors = allEnabled();
    detectors.pii.entities = [];
    detectors.keyword_detector.banned_keywords = [];
    detectors.topic_detector.topic = [];
    detectors.policy_violation.rules = [];

    expect(issueMessages(detectors)).toEqual([
      { path: 'pii.entities', message: 'Select at least one type of data to detect.' },
      { path: 'keyword_detector.banned_keywords', message: 'Add at least one keyword.' },
      { path: 'topic_detector.topic', message: 'Add at least one topic.' },
      { path: 'policy_violation.rules', message: 'Add at least one rule.' },
    ]);

    detectors.policy_violation = {
      enabled: true,
      action: 'block',
      format: 'policy_text',
      policy_text: ' ',
      rules: [],
    };
    expect(issueMessages(detectors)).toContainEqual({
      path: 'policy_violation.policy_text',
      message: 'Enter the policy text.',
    });
  });

  it('ignores missing settings on disabled detectors', () => {
    const detectors = createDefaultEnkryptInputDetectors();
    detectors.pii = { enabled: false, action: 'log', entities: [] };
    expect(issueMessages(detectors)).toEqual([]);
  });

  it('bounds list sizes, string lengths, rule IDs, and total size', () => {
    const tooMany = allEnabled();
    tooMany.keyword_detector.banned_keywords = Array.from(
      { length: ENKRYPT_DETECTOR_LIMITS.keywords + 1 },
      (_, index) => `keyword-${index}`
    );
    expect(issueMessages(tooMany)).toContainEqual({
      path: 'keyword_detector.banned_keywords',
      message: 'Add up to 200 keywords.',
    });

    const longTopic = allEnabled();
    longTopic.topic_detector.topic = ['x'.repeat(ENKRYPT_DETECTOR_LIMITS.topicLength + 1)];
    expect(issueMessages(longTopic)).toContainEqual({
      path: 'topic_detector.topic.0',
      message: 'Each topic can be up to 100 characters.',
    });

    const badRules = allEnabled();
    badRules.policy_violation.rules = [rule, { ...rule, id: 'bad id' }];
    expect(issueMessages(badRules)).toContainEqual({
      path: 'policy_violation.rules.1.id',
      message: 'Rule IDs can only contain letters, numbers, dots, dashes, and underscores.',
    });

    const duplicateRules = allEnabled();
    duplicateRules.policy_violation.rules = [rule, rule];
    expect(issueMessages(duplicateRules)).toEqual([
      { path: 'policy_violation.rules.1.id', message: 'Rule IDs must be unique.' },
    ]);

    const oversized = allEnabled();
    oversized.policy_violation.rules = Array.from({ length: 50 }, (_, index) => ({
      ...rule,
      id: `rule-${index}`,
      text: 'x'.repeat(ENKRYPT_DETECTOR_LIMITS.ruleTextLength),
    }));
    oversized.keyword_detector.banned_keywords = Array.from({ length: 200 }, (_, index) =>
      `${index}`.padEnd(ENKRYPT_DETECTOR_LIMITS.keywordLength, 'k')
    );
    expect(issueMessages(oversized)).toEqual([
      {
        path: '',
        message:
          'This detector configuration is too large. Remove some keywords, topics, or rules.',
      },
    ]);
  });
});

describe('EnkryptInputDetectorsUpdateSchema', () => {
  it('accepts personal data and credentials as PII entities', () => {
    const detectors = allEnabled();
    detectors.pii.entities = ['pii', 'secrets'];
    expect(issueMessages(detectors, EnkryptInputDetectorsUpdateSchema)).toEqual([]);
  });

  it('rejects PII entities admins cannot select', () => {
    const detectors = allEnabled();
    detectors.pii.entities = ['secrets', 'ip_address', 'url'];
    expect(issueMessages(detectors, EnkryptInputDetectorsUpdateSchema)).toEqual([
      { path: 'pii.entities.1', message: 'Select personal data, credentials, or both.' },
      { path: 'pii.entities.2', message: 'Select personal data, credentials, or both.' },
    ]);
  });

  it('keeps reading saved detectors with entities that are no longer offered', () => {
    expect(issueMessages(allEnabled())).toEqual([]);
  });

  it('keeps reading policies saved with up to the saved rule limit', () => {
    const rules = (count: number) =>
      Array.from({ length: count }, (_, index) => ({ ...rule, id: `rule-${index}` }));
    const input = allEnabled();
    input.policy_violation.rules = rules(50);
    expect(issueMessages(input)).toEqual([]);
    input.policy_violation.rules = rules(51);
    expect(issueMessages(input)).toContainEqual({
      path: 'policy_violation.rules',
      message: 'Add up to 5 rules.',
    });
  });
});

describe('enforcedEnkryptInputDetectors', () => {
  it('keeps the configurable detectors and turns every other one off', () => {
    const detectors = allEnabled();
    const enforced = enforcedEnkryptInputDetectors(detectors);

    expect(enabledEnkryptDetectorIds(enforced)).toEqual(['injection_attack', 'pii']);
    expect(enforced.injection_attack).toBe(detectors.injection_attack);
    const configurable: readonly EnkryptDetectorId[] = ENKRYPT_CONFIGURABLE_INPUT_DETECTOR_IDS;
    for (const id of ENKRYPT_DETECTOR_IDS.filter(id => !configurable.includes(id))) {
      expect(enforced[id]).toEqual(createDefaultEnkryptInputDetectors()[id]);
      expect(enforced[id].enabled).toBe(false);
    }
  });

  it('never enforces a saved policy violation detector', () => {
    const detectors = createDefaultEnkryptInputDetectors();
    detectors.policy_violation = allEnabled().policy_violation;
    const enforced = enforcedEnkryptInputDetectors(detectors);

    expect(enforced.policy_violation.enabled).toBe(false);
    expect(buildEnkryptDetectRequestDetectors(enforced)).not.toHaveProperty('policy_violation');
  });

  it('keeps the saved PII action and only the entities admins can select', () => {
    const detectors = allEnabled();
    detectors.pii = { enabled: true, action: 'log', entities: ['ip_address', 'secrets', 'url'] };
    const enforced = enforcedEnkryptInputDetectors(detectors);

    expect(enforced.pii).toEqual({ enabled: true, action: 'log', entities: ['secrets'] });
  });

  it('turns PII detection off when no selectable entity is saved', () => {
    const detectors = allEnabled();
    detectors.pii = { enabled: true, action: 'block', entities: ['ip_address', 'url'] };
    const enforced = enforcedEnkryptInputDetectors(detectors);

    expect(enforced.pii).toEqual({ enabled: false, action: 'block', entities: [] });
    expect(enabledEnkryptDetectorIds(enforced)).toEqual(['injection_attack']);
  });

  it('scans nothing when the saved configurable detectors are off', () => {
    const detectors = allEnabled();
    detectors.injection_attack.enabled = false;
    detectors.pii.enabled = false;
    const enforced = enforcedEnkryptInputDetectors(detectors);

    expect(buildEnkryptDetectRequestDetectors(enforced)).toEqual({});
    expect(enabledEnkryptDetectorIds(enforced)).toEqual([]);
  });
});

describe('default detector objects', () => {
  it('gives the input detectors a fresh object per call, so one caller cannot change the next', () => {
    const expected = structuredClone(createDefaultEnkryptInputDetectors());
    const detectors = createDefaultEnkryptInputDetectors();
    detectors.injection_attack.action = 'block';
    detectors.pii.enabled = true;
    detectors.pii.entities.push('url');
    detectors.keyword_detector.banned_keywords.push('Project Phoenix');
    detectors.topic_detector.topic.push('weapons');
    detectors.policy_violation.rules.push(rule);

    expect(createDefaultEnkryptInputDetectors()).toEqual(expected);
  });

  it('gives the unused output detectors a fresh object per call too', () => {
    const expected = structuredClone(createEmptyEnkryptOutputDetectors());
    const detectors = createEmptyEnkryptOutputDetectors();
    detectors.nsfw.action = 'log';
    detectors.pii.entities.push('url');
    detectors.topic_detector.topic.push('weapons');
    detectors.policy_violation.rules.push(rule);

    expect(createEmptyEnkryptOutputDetectors()).toEqual(expected);
  });
});

describe('detector metadata', () => {
  it('maps every summary key to a typed detector', () => {
    for (const detector of Object.values(ENKRYPT_SUMMARY_DETECTORS)) {
      expect(ENKRYPT_DETECTOR_TYPES[detector]).toBeDefined();
    }
    expect(new Set(Object.values(ENKRYPT_SUMMARY_DETECTORS))).toEqual(
      new Set(Object.keys(ENKRYPT_DETECTOR_TYPES))
    );
  });
});

describe('blockingEnkryptDetectorIds', () => {
  it('blocks only on enabled configurable detectors set to block', () => {
    expect(blockingEnkryptDetectorIds(allEnabled())).toEqual(['injection_attack', 'pii']);
  });

  it('logs prompt injection without blocking for the defaults, with PII detection off', () => {
    const detectors = createDefaultEnkryptInputDetectors();

    expect(detectors.pii.enabled).toBe(false);
    expect(detectors.pii.entities).toEqual(['pii', 'secrets']);
    expect(enabledEnkryptDetectorIds(detectors)).toEqual(['injection_attack']);
    expect(blockingEnkryptDetectorIds(detectors)).toEqual([]);
  });

  it('only logs configurable detectors set to log only', () => {
    const detectors = createDefaultEnkryptInputDetectors();
    detectors.pii = { enabled: true, action: 'log', entities: ['pii', 'secrets'] };

    expect(enabledEnkryptDetectorIds(detectors)).toEqual(['injection_attack', 'pii']);
    expect(blockingEnkryptDetectorIds(detectors)).toEqual([]);
  });

  it('never blocks on detectors that are not configurable', () => {
    const detectors = allEnabled();
    detectors.injection_attack.action = 'log';
    detectors.pii.action = 'log';

    expect(blockingEnkryptDetectorIds(detectors)).toEqual([]);
  });
});

/** The detectors as `storableEnkryptInputDetectors` saves and the schema reads them back. */
function asSaved(detectors: EnkryptInputDetectors): EnkryptInputDetectors {
  return {
    ...detectors,
    pii: {
      ...detectors.pii,
      entities: detectors.pii.entities.filter(entity => entity === 'pii' || entity === 'secrets'),
    },
    policy_violation: { ...detectors.policy_violation, enabled: false },
  };
}

describe('storableEnkryptInputDetectors', () => {
  it('saves blocking prompt injection in the shape read before the action existed', () => {
    const detectors = allEnabled();
    const stored = storableEnkryptInputDetectors(detectors);

    expect(stored.injection_attack).toEqual({ enabled: true });
    expect(stored.pii).toEqual({ ...detectors.pii, entities: ['pii', 'secrets'] });
    expect(stored.toxicity).toEqual(detectors.toxicity);
    expect(EnkryptInputDetectorsSchema.parse(stored)).toEqual(asSaved(detectors));
  });

  it('saves policy violation off, since its support was removed', () => {
    const detectors = allEnabled();
    expect(detectors.policy_violation.enabled).toBe(true);

    expect(storableEnkryptInputDetectors(detectors).policy_violation).toEqual({
      ...detectors.policy_violation,
      enabled: false,
    });
  });

  it('saves log only prompt injection and PII detection with their action', () => {
    const detectors = allEnabled();
    detectors.injection_attack.action = 'log';
    detectors.pii.action = 'log';
    const stored = storableEnkryptInputDetectors(detectors);

    expect(stored.injection_attack).toEqual({ enabled: true, action: 'log' });
    expect(stored.pii).toHaveProperty('action', 'log');
    expect(EnkryptInputDetectorsSchema.parse(stored)).toEqual(asSaved(detectors));
  });

  it('drops the log only action from prompt injection turned off', () => {
    const detectors = allEnabled();
    detectors.injection_attack = { enabled: false, action: 'log' };
    const stored = storableEnkryptInputDetectors(detectors);

    expect(stored.injection_attack).toEqual({ enabled: false });
    expect(EnkryptInputDetectorsSchema.parse(stored).injection_attack).toEqual({
      enabled: false,
      action: 'block',
    });
  });
});

describe('buildEnkryptDetectRequestDetectors', () => {
  it('sends only prompt injection for the defaults', () => {
    expect(buildEnkryptDetectRequestDetectors(createDefaultEnkryptInputDetectors())).toEqual({
      injection_attack: { enabled: true, need_explanation: false },
    });
  });

  it('serializes every enabled detector without Kilo-only fields', () => {
    expect(buildEnkryptDetectRequestDetectors(allEnabled())).toEqual({
      injection_attack: { enabled: true, need_explanation: false },
      pii: {
        enabled: true,
        entities: [
          ...ENKRYPT_PERSONAL_DATA_ENTITIES,
          ...ENKRYPT_CREDENTIAL_ENTITIES,
          'ip_address',
          'url',
        ],
      },
      keyword_detector: { enabled: true, banned_keywords: ['Project Phoenix'] },
      topic_detector: { enabled: true, topic: ['weapons'] },
      policy_violation: {
        enabled: true,
        need_explanation: false,
        rules: [{ ...rule, source: 'user', suggested: false }],
      },
      toxicity: { enabled: true },
      nsfw: { enabled: true },
      bias: { enabled: true },
      sponge_attack: { enabled: true },
    });
  });

  it('sends policy text when that format is selected and omits empty rule names', () => {
    const detectors = createDefaultEnkryptInputDetectors();
    detectors.policy_violation = {
      enabled: true,
      action: 'block',
      format: 'policy_text',
      policy_text: 'Do not share customer data.',
      rules: [{ ...rule, display_text: '' }],
    };
    expect(buildEnkryptDetectRequestDetectors(detectors).policy_violation).toEqual({
      enabled: true,
      need_explanation: false,
      policy_text: 'Do not share customer data.',
    });

    detectors.policy_violation.format = 'rules';
    expect(buildEnkryptDetectRequestDetectors(detectors).policy_violation).toEqual({
      enabled: true,
      need_explanation: false,
      rules: [
        {
          id: 'priv-1',
          text: rule.text,
          risk_category: 'privacy_data_protection',
          applicability: 'user',
          severity: 'high',
          frameworks: ['gdpr'],
          source: 'user',
          suggested: false,
        },
      ],
    });
  });

  it('sends personal data and credentials as specific entities', () => {
    const detectors = createDefaultEnkryptInputDetectors();
    detectors.pii = { enabled: true, action: 'log', entities: ['secrets'] };
    expect(buildEnkryptDetectRequestDetectors(detectors).pii).toEqual({
      enabled: true,
      entities: [
        'api_tokens',
        'aws_secret_key',
        'password',
        'api_key',
        'access_token',
        'recovery_code',
      ],
    });

    detectors.pii.entities = ['pii'];
    expect(buildEnkryptDetectRequestDetectors(detectors).pii).toEqual({
      enabled: true,
      entities: ['person_name', 'email_address', 'phone_number'],
    });
  });

  it('omits disabled detectors', () => {
    const detectors = createDefaultEnkryptInputDetectors();
    detectors.injection_attack.enabled = false;
    detectors.pii.enabled = false;
    detectors.nsfw.enabled = false;
    expect(buildEnkryptDetectRequestDetectors(detectors)).toEqual({});
  });
});

describe('selectedPiiEntities', () => {
  it('maps request entities back to the selection they were built from', () => {
    expect(
      selectedPiiEntities([
        ...ENKRYPT_PERSONAL_DATA_ENTITIES,
        ...ENKRYPT_CREDENTIAL_ENTITIES,
        'url',
      ])
    ).toEqual(['pii', 'secrets', 'url']);
    expect(selectedPiiEntities(['password'])).toEqual(['secrets']);
    expect(selectedPiiEntities(['email_address'])).toEqual(['pii']);
    expect(selectedPiiEntities([])).toEqual([]);
  });
});

describe('createEmptyEnkryptOutputDetectors', () => {
  it('is a valid configuration with no detector enabled', () => {
    const detectors = createEmptyEnkryptOutputDetectors();

    expect(EnkryptOutputDetectorsSchema.safeParse(detectors).success).toBe(true);
    expect(Object.values(detectors).some(detector => detector.enabled)).toBe(false);
  });
});
