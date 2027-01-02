/* eslint-disable max-lines -- the guardrails draft's round-trip, detector helpers, issues, and equality checks share one fixture. */
import {
  detectorChoice as APP_SHARED_DETECTOR_CHOICE,
  ENKRYPT_CONFIGURABLE_INPUT_DETECTOR_IDS as APP_SHARED_ENKRYPT_CONFIGURABLE_INPUT_DETECTOR_IDS,
  ENKRYPT_DETECTOR_LIMITS as APP_SHARED_ENKRYPT_DETECTOR_LIMITS,
  ENKRYPT_PII_GROUPS as APP_SHARED_ENKRYPT_PII_GROUPS,
  hasBlockingDetector as APP_SHARED_HAS_BLOCKING_DETECTOR,
  withInputDetectorChoice as APP_SHARED_WITH_INPUT_DETECTOR_CHOICE,
} from '@kilocode/app-shared/organizations';
import { describe, expect, it, vi } from 'vitest';

import { configKey, draftsEqual } from '@/lib/organization/guardrails-config-key';
import {
  buildUpdateInput,
  detectorChoice,
  fromDraft,
  type GuardrailsDraft,
  hasBlockingDetector,
  INPUT_DETECTOR_IDS,
  isGuardrailsFormDraft,
  type OrgGuardrailsConfig,
  PII_GROUPS,
  toDraft,
  withInputDetectorChoice,
} from '@/lib/organization/guardrails-draft';
import { guardrailsIssues } from '@/lib/organization/guardrails-issues';

function config(overrides: Partial<OrgGuardrailsConfig> = {}): OrgGuardrailsConfig {
  return {
    enabled: false,
    group_id: null,
    detectors: {
      injection_attack: { enabled: false, action: 'block' },
      pii: { enabled: false, action: 'log', groups: ['api_key', 'credentials'] },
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
      bias: { enabled: false, action: 'block' },
      sponge_attack: { enabled: false },
    },
    ...overrides,
  };
}

describe('shared guardrail constants', () => {
  it('aliases the canonical input detectors and PII groups by reference', () => {
    expect(INPUT_DETECTOR_IDS).toBe(APP_SHARED_ENKRYPT_CONFIGURABLE_INPUT_DETECTOR_IDS);
    expect(PII_GROUPS).toBe(APP_SHARED_ENKRYPT_PII_GROUPS);
  });

  it('re-exports the shared detector choice helpers by reference', () => {
    expect(detectorChoice).toBe(APP_SHARED_DETECTOR_CHOICE);
    expect(withInputDetectorChoice).toBe(APP_SHARED_WITH_INPUT_DETECTOR_CHOICE);
    expect(hasBlockingDetector).toBe(APP_SHARED_HAS_BLOCKING_DETECTOR);
  });
});

describe('draft round trip', () => {
  it('keeps a saved configuration intact through the draft', () => {
    const saved = config();
    saved.detectors.pii = { enabled: true, action: 'log', groups: ['contact_info', 'credentials'] };
    expect(fromDraft(toDraft(saved))).toEqual(saved);
  });

  it('saves all four PII groups without rewriting them', () => {
    const saved = config();
    saved.detectors.pii = {
      enabled: true,
      action: 'block',
      groups: ['contact_info', 'api_key', 'personal_info', 'credentials'],
    };
    expect(buildUpdateInput(toDraft(saved)).detectors.pii).toEqual(saved.detectors.pii);
  });

  it('identifies a configuration by content, not by key order', () => {
    const a = config();
    // jsonb reorders the keys it stores, so a refetch arrives in another order.
    const reordered: OrgGuardrailsConfig = {
      ...a,
      detectors: {
        sponge_attack: a.detectors.sponge_attack,
        bias: a.detectors.bias,
        nsfw: a.detectors.nsfw,
        toxicity: a.detectors.toxicity,
        policy_violation: a.detectors.policy_violation,
        topic_detector: a.detectors.topic_detector,
        keyword_detector: a.detectors.keyword_detector,
        pii: a.detectors.pii,
        injection_attack: a.detectors.injection_attack,
      },
    };
    expect(configKey(a)).toBe(configKey(reordered));
    expect(configKey(a)).not.toBe(configKey({ ...reordered, enabled: true }));
  });

  it('reports a dirty draft only while it differs from the baseline', () => {
    const baseline = toDraft(config());
    expect(draftsEqual(baseline, toDraft(config()))).toBe(true);
    const changed = { ...baseline, inputEnabled: true };
    expect(draftsEqual(changed, baseline)).toBe(false);
  });

  it('treats a detector action or group change as an edit', () => {
    const saved = config();
    saved.detectors.pii = { enabled: true, action: 'log', groups: ['credentials'] };
    const baseline = toDraft(saved);

    const blocked = structuredClone(baseline);
    blocked.detectors.pii.action = 'block';
    expect(draftsEqual(blocked, baseline)).toBe(false);

    const wider = structuredClone(baseline);
    wider.detectors.pii.groups = ['personal_info', 'credentials'];
    expect(draftsEqual(wider, baseline)).toBe(false);
  });

  it('does not treat reselecting PII groups in a different order as an edit', () => {
    const baseline = toDraft(config());
    const reordered = structuredClone(baseline);
    reordered.detectors.pii.groups.reverse();
    expect(draftsEqual(reordered, baseline)).toBe(true);
  });

  it('agrees with the serialized key across every editable field', () => {
    const baseline = toDraft(richConfig());
    const variants: [string, (draft: GuardrailsDraft) => void][] = [
      [
        'inputEnabled',
        draft => {
          draft.inputEnabled = !draft.inputEnabled;
        },
      ],
      [
        'groupId',
        draft => {
          draft.groupId = 'group-2';
        },
      ],
      [
        'injection enabled',
        draft => {
          draft.detectors.injection_attack.enabled = !draft.detectors.injection_attack.enabled;
        },
      ],
      [
        'injection action',
        draft => {
          draft.detectors.injection_attack.action = 'block';
        },
      ],
      [
        'pii enabled',
        draft => {
          draft.detectors.pii.enabled = !draft.detectors.pii.enabled;
        },
      ],
      [
        'pii action',
        draft => {
          draft.detectors.pii.action = 'log';
        },
      ],
      [
        'pii groups',
        draft => {
          draft.detectors.pii.groups = ['api_key'];
        },
      ],
      [
        'keyword enabled',
        draft => {
          draft.detectors.keyword_detector.enabled = !draft.detectors.keyword_detector.enabled;
        },
      ],
      [
        'keyword action',
        draft => {
          draft.detectors.keyword_detector.action = 'log';
        },
      ],
      [
        'keyword banned keywords',
        draft => {
          draft.detectors.keyword_detector.banned_keywords.push('other');
        },
      ],
      [
        'topic enabled',
        draft => {
          draft.detectors.topic_detector.enabled = !draft.detectors.topic_detector.enabled;
        },
      ],
      [
        'topic words',
        draft => {
          draft.detectors.topic_detector.topic.push('billing');
        },
      ],
      [
        'policy enabled',
        draft => {
          draft.detectors.policy_violation.enabled = !draft.detectors.policy_violation.enabled;
        },
      ],
      [
        'policy action',
        draft => {
          draft.detectors.policy_violation.action = 'log';
        },
      ],
      [
        'policy format',
        draft => {
          draft.detectors.policy_violation.format = 'policy_text';
        },
      ],
      [
        'policy text',
        draft => {
          draft.detectors.policy_violation.policy_text = 'changed';
        },
      ],
      [
        'rule id',
        draft => {
          mutateFirstRule(draft, rule => {
            rule.id = 'rule-3';
          });
        },
      ],
      [
        'rule display text',
        draft => {
          mutateFirstRule(draft, rule => {
            rule.display_text = 'Other';
          });
        },
      ],
      [
        'rule text',
        draft => {
          mutateFirstRule(draft, rule => {
            rule.text = 'Other text';
          });
        },
      ],
      [
        'rule risk category',
        draft => {
          mutateFirstRule(draft, rule => {
            rule.risk_category = 'security_fraud';
          });
        },
      ],
      [
        'rule applicability',
        draft => {
          mutateFirstRule(draft, rule => {
            rule.applicability = 'user_assistant';
          });
        },
      ],
      [
        'rule severity',
        draft => {
          mutateFirstRule(draft, rule => {
            rule.severity = 'low';
          });
        },
      ],
      [
        'rule frameworks',
        draft => {
          mutateFirstRule(draft, rule => {
            rule.frameworks.push('nist_ai_rmf');
          });
        },
      ],
      [
        'rule order',
        draft => {
          draft.detectors.policy_violation.rules.reverse();
        },
      ],
      [
        'rule count',
        draft => {
          draft.detectors.policy_violation.rules.pop();
        },
      ],
      [
        'toxicity enabled',
        draft => {
          draft.detectors.toxicity.enabled = !draft.detectors.toxicity.enabled;
        },
      ],
      [
        'nsfw enabled',
        draft => {
          draft.detectors.nsfw.enabled = !draft.detectors.nsfw.enabled;
        },
      ],
      [
        'bias enabled',
        draft => {
          draft.detectors.bias.enabled = !draft.detectors.bias.enabled;
        },
      ],
      [
        'bias action',
        draft => {
          draft.detectors.bias.action = 'log';
        },
      ],
      [
        'sponge attack enabled',
        draft => {
          draft.detectors.sponge_attack.enabled = !draft.detectors.sponge_attack.enabled;
        },
      ],
    ];

    for (const [field, mutate] of variants) {
      const changed = structuredClone(baseline);
      mutate(changed);
      const serializedEqual = configKey(fromDraft(changed)) === configKey(fromDraft(baseline));
      expect(draftsEqual(changed, baseline), field).toBe(serializedEqual);
      expect(draftsEqual(changed, baseline), field).toBe(false);
    }
  });

  it('matches the serialized key for equivalent drafts with reordered keys and PII groups', () => {
    const saved = config({ group_id: null });
    saved.detectors.pii = { enabled: true, action: 'log', groups: ['api_key', 'credentials'] };
    const baseline = toDraft(saved);
    const equivalent: GuardrailsDraft = {
      inputEnabled: baseline.inputEnabled,
      groupId: '',
      detectors: {
        sponge_attack: baseline.detectors.sponge_attack,
        bias: baseline.detectors.bias,
        nsfw: baseline.detectors.nsfw,
        toxicity: baseline.detectors.toxicity,
        policy_violation: baseline.detectors.policy_violation,
        topic_detector: baseline.detectors.topic_detector,
        keyword_detector: baseline.detectors.keyword_detector,
        pii: {
          enabled: true,
          action: 'log',
          groups: ['credentials', 'api_key'],
        },
        injection_attack: baseline.detectors.injection_attack,
      },
    };

    expect(configKey(fromDraft(equivalent))).toBe(configKey(fromDraft(baseline)));
    expect(draftsEqual(equivalent, baseline)).toBe(true);
  });

  it('compares policy rules without serializing or rebuilding the rules array', () => {
    const baseline = toDraft(richConfig());
    const other = structuredClone(baseline);
    const changed = structuredClone(baseline);
    mutateFirstRule(changed, rule => {
      rule.text = 'changed';
    });
    for (const draft of [baseline, other, changed]) {
      Object.defineProperty(draft.detectors.policy_violation.rules, 'map', {
        value: () => {
          throw new Error('policy rules were rebuilt');
        },
        configurable: true,
      });
    }

    const stringify = vi.spyOn(JSON, 'stringify');
    try {
      expect(draftsEqual(baseline, other)).toBe(true);
      expect(draftsEqual(baseline, changed)).toBe(false);
      expect(stringify).not.toHaveBeenCalled();
    } finally {
      stringify.mockRestore();
    }
  });
});

function mutateFirstRule(
  draft: GuardrailsDraft,
  mutate: (rule: GuardrailsDraft['detectors']['policy_violation']['rules'][number]) => void
): void {
  const [rule] = draft.detectors.policy_violation.rules;
  if (rule) {
    mutate(rule);
  }
}

function richConfig(): OrgGuardrailsConfig {
  const saved = config({ enabled: true, group_id: 'group-1' });
  saved.detectors.injection_attack = { enabled: true, action: 'log' };
  saved.detectors.pii = {
    enabled: true,
    action: 'block',
    groups: ['api_key', 'credentials'],
  };
  saved.detectors.keyword_detector = {
    enabled: true,
    action: 'block',
    banned_keywords: ['alpha'],
  };
  saved.detectors.topic_detector = { enabled: true, topic: ['support'] };
  saved.detectors.policy_violation = {
    enabled: true,
    action: 'block',
    format: 'rules',
    policy_text: 'policy',
    rules: [
      {
        id: 'rule-1',
        display_text: 'Rule one',
        text: 'First rule text',
        risk_category: 'privacy_data_protection',
        applicability: 'user',
        severity: 'high',
        frameworks: ['gdpr'],
      },
      {
        id: 'rule-2',
        display_text: 'Rule two',
        text: 'Second rule text',
        risk_category: 'privacy_data_protection',
        applicability: 'user',
        severity: 'low',
        frameworks: ['hipaa'],
      },
    ],
  };
  saved.detectors.toxicity = { enabled: true };
  saved.detectors.nsfw = { enabled: true };
  saved.detectors.bias = { enabled: true, action: 'block' };
  saved.detectors.sponge_attack = { enabled: true };
  return saved;
}

describe('detector choices', () => {
  it('reads an off detector as off and an on one by its action', () => {
    expect(detectorChoice({ enabled: false, action: 'block' })).toBe('off');
    expect(detectorChoice({ enabled: true, action: 'log' })).toBe('log');
    expect(detectorChoice({ enabled: true, action: 'block' })).toBe('block');
  });

  it('saves a detector off at Block, the action it resumes with', () => {
    const on = withInputDetectorChoice(config().detectors, 'injection_attack', 'log');
    expect(on.injection_attack).toEqual({ enabled: true, action: 'log' });
    const off = withInputDetectorChoice(on, 'injection_attack', 'off');
    expect(off.injection_attack).toEqual({ enabled: false, action: 'block' });
  });

  it('turns PII detection on at the chosen action and keeps its groups', () => {
    const detectors = config().detectors;
    detectors.pii = { enabled: false, action: 'block', groups: ['api_key', 'personal_info'] };
    const on = withInputDetectorChoice(detectors, 'pii', 'log');
    expect(on.pii).toEqual({ enabled: true, action: 'log', groups: ['api_key', 'personal_info'] });
    const off = withInputDetectorChoice(on, 'pii', 'off');
    expect(off.pii).toEqual({
      enabled: false,
      action: 'log',
      groups: ['api_key', 'personal_info'],
    });
  });
});

describe('hasBlockingDetector', () => {
  it('is false while no configured detector is set to Block', () => {
    const detectors = config().detectors;
    detectors.injection_attack = { enabled: true, action: 'log' };
    detectors.pii = { enabled: false, action: 'block', groups: ['credentials'] };
    expect(hasBlockingDetector(detectors)).toBe(false);
  });

  it('is true while prompt injection or PII detection is set to Block', () => {
    const injection = config().detectors;
    injection.injection_attack = { enabled: true, action: 'block' };
    expect(hasBlockingDetector(injection)).toBe(true);

    const pii = config().detectors;
    pii.pii = { enabled: true, action: 'block', groups: ['credentials'] };
    expect(hasBlockingDetector(pii)).toBe(true);
  });

  it('ignores detectors the screen does not configure', () => {
    const detectors = config().detectors;
    detectors.injection_attack = { enabled: false, action: 'block' };
    detectors.keyword_detector = { enabled: true, action: 'block', banned_keywords: ['x'] };
    expect(hasBlockingDetector(detectors)).toBe(false);
  });
});

describe('guardrailsIssues', () => {
  it('requires a detector while the input guardrail is on', () => {
    expect(guardrailsIssues(toDraft(config()))).toEqual([]);
    expect(guardrailsIssues(toDraft(config({ enabled: true })))).toEqual(['inputDetectorRequired']);
    // Only the two gateway-enforced input detectors satisfy the rule.
    const keywords = config({ enabled: true });
    keywords.detectors.keyword_detector = {
      enabled: true,
      action: 'block',
      banned_keywords: ['x'],
    };
    expect(guardrailsIssues(toDraft(keywords))).toEqual(['inputDetectorRequired']);
    const injection = config({ enabled: true });
    injection.detectors.injection_attack = { enabled: true, action: 'log' };
    expect(guardrailsIssues(toDraft(injection))).toEqual([]);
    const pii = config({ enabled: true });
    pii.detectors.pii = { enabled: true, action: 'block', groups: ['credentials'] };
    expect(guardrailsIssues(toDraft(pii))).toEqual([]);
  });

  it('requires a group while PII detection is on', () => {
    const saved = config();
    saved.detectors.pii = { enabled: true, action: 'block', groups: [] };
    expect(guardrailsIssues(toDraft(saved))).toEqual(['piiGroupRequired']);
    saved.detectors.pii = { enabled: false, action: 'block', groups: [] };
    expect(guardrailsIssues(toDraft(saved))).toEqual([]);
  });
});

describe('buildUpdateInput', () => {
  it('never carries the output guardrail', () => {
    const update = buildUpdateInput(toDraft(config()));
    expect(update).not.toHaveProperty('output');
    expect(update).toEqual(fromDraft(toDraft(config())));
  });

  it('sends the version the draft was based on', () => {
    const version = 'a'.repeat(64);
    const update = buildUpdateInput(toDraft(config(), version));
    expect(update).toEqual({ ...fromDraft(toDraft(config())), expected_version: version });
  });

  it('keeps a stored version across the draft round trip', () => {
    const version = 'b'.repeat(64);
    const draft = toDraft(config(), version);
    expect(draft.version).toBe(version);
    expect(isGuardrailsFormDraft(draft)).toBe(true);
    expect(fromDraft(draft)).toEqual(config());
  });
});

describe('isGuardrailsFormDraft', () => {
  it('accepts the draft the form produces', () => {
    const saved = config();
    saved.detectors.keyword_detector = { enabled: false, action: 'block', banned_keywords: ['a'] };
    expect(isGuardrailsFormDraft(toDraft(saved))).toBe(true);
  });

  it('accepts a draft stored by a build that still had output guardrails', () => {
    expect(isGuardrailsFormDraft({ ...toDraft(config()), outputEnabled: false })).toBe(true);
  });

  it('accepts an older stored draft without a version but rejects a malformed version', () => {
    const draft = toDraft(config());
    expect(isGuardrailsFormDraft(draft)).toBe(true);
    expect(isGuardrailsFormDraft({ ...draft, version: 'short' })).toBe(false);
    expect(isGuardrailsFormDraft({ ...draft, version: 7 })).toBe(false);
  });

  it('accepts a draft that breaks a limit, which Save reports instead', () => {
    const saved = config();
    saved.detectors.pii = { enabled: true, action: 'block', groups: [] };
    expect(guardrailsIssues(toDraft(saved))).toContain('piiGroupRequired');
    expect(isGuardrailsFormDraft(toDraft(saved))).toBe(true);
  });

  it('rejects drafts with missing or invalid PII group selections', () => {
    const draft = toDraft(config());
    for (const groups of [undefined, ['url'], ['api_key', 'api_key']]) {
      const invalid = {
        ...draft,
        detectors: { ...draft.detectors, pii: { ...draft.detectors.pii, groups } },
      };
      expect(isGuardrailsFormDraft(invalid)).toBe(false);
    }
  });

  it('rejects a foreign shape, a missing detector, and an unknown action', () => {
    const draft = toDraft(config());
    expect(isGuardrailsFormDraft('draft')).toBe(false);
    expect(isGuardrailsFormDraft(null)).toBe(false);
    expect(isGuardrailsFormDraft({ ...draft, inputEnabled: 'yes' })).toBe(false);
    expect(isGuardrailsFormDraft({ ...draft, groupId: 7 })).toBe(false);
    expect(
      isGuardrailsFormDraft({ ...draft, detectors: { injection_attack: { enabled: true } } })
    ).toBe(false);
    expect(
      isGuardrailsFormDraft({
        ...draft,
        detectors: { ...draft.detectors, injection_attack: { enabled: true, action: 'warn' } },
      })
    ).toBe(false);
  });

  it('rejects invalid policy rule values, formats, and over-limit fields', () => {
    const valid = toDraft(richConfig());
    expect(isGuardrailsFormDraft(valid)).toBe(true);

    const invalidRule = toDraft(richConfig());
    mutateFirstRule(invalidRule, rule => {
      (rule as { risk_category: string }).risk_category = 'unknown';
    });
    expect(isGuardrailsFormDraft(invalidRule)).toBe(false);

    const invalidFormat = toDraft(richConfig());
    (invalidFormat.detectors.policy_violation as { format: string }).format = 'unknown';
    expect(isGuardrailsFormDraft(invalidFormat)).toBe(false);

    const overLimit = toDraft(richConfig());
    overLimit.detectors.keyword_detector.banned_keywords = Array.from(
      { length: APP_SHARED_ENKRYPT_DETECTOR_LIMITS.keywords + 1 },
      (_, index) => `keyword-${index}`
    );
    expect(isGuardrailsFormDraft(overLimit)).toBe(false);
  });
});
