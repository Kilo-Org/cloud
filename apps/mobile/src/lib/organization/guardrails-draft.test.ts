import {
  detectorChoice as APP_SHARED_DETECTOR_CHOICE,
  ENKRYPT_CONFIGURABLE_INPUT_DETECTOR_IDS as APP_SHARED_ENKRYPT_CONFIGURABLE_INPUT_DETECTOR_IDS,
  ENKRYPT_PII_GROUPS as APP_SHARED_ENKRYPT_PII_GROUPS,
  hasBlockingDetector as APP_SHARED_HAS_BLOCKING_DETECTOR,
  withInputDetectorChoice as APP_SHARED_WITH_INPUT_DETECTOR_CHOICE,
} from '@kilocode/app-shared/organizations';
import { describe, expect, it } from 'vitest';

import { configKey, draftsEqual } from '@/lib/organization/guardrails-config-key';
import {
  buildUpdateInput,
  detectorChoice,
  fromDraft,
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
});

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
});
