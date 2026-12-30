import {
  createDefaultEnkryptInputDetectors,
  storableEnkryptInputDetectors,
} from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/detectors';
import {
  configKey,
  draftsEqual,
  fromDraft,
  fromDraftDetectors,
  getEnkryptGuardrailsIssues,
  hasBlockingDetector,
  issueAt,
  parseLineList,
  toDraft,
  toDraftDetectors,
  type EnkryptGuardrailsDraft,
} from './enkrypt-guardrails-draft';

function enabledDraft(): EnkryptGuardrailsDraft {
  return toDraft({
    enabled: true,
    group_id: null,
    detectors: createDefaultEnkryptInputDetectors(),
  });
}

describe('parseLineList', () => {
  it('trims, drops blank lines, and removes duplicates', () => {
    expect(parseLineList(' Acme \n\nGlobal Enterprises\nAcme\n')).toEqual([
      'Acme',
      'Global Enterprises',
    ]);
  });
});

describe('draft conversion', () => {
  it('round-trips keyword and topic lists through editable text', () => {
    const detectors = createDefaultEnkryptInputDetectors();
    detectors.keyword_detector = {
      enabled: true,
      action: 'block',
      banned_keywords: ['Project Phoenix', 'Acme'],
    };
    detectors.topic_detector.topic = ['weapons'];

    const draft = toDraftDetectors(detectors);
    expect(draft.keyword_detector.banned_keywords).toBe('Project Phoenix\nAcme');
    expect(fromDraftDetectors(draft)).toEqual(detectors);
  });

  it('round-trips the whole configuration', () => {
    const config = {
      enabled: true,
      group_id: 'bbbbbbbb-2222-4222-8222-222222222222',
      detectors: createDefaultEnkryptInputDetectors(),
    };
    const draft = toDraft(config);
    expect(draft.group_id).toBe(config.group_id);
    expect(fromDraft(draft)).toEqual(config);
  });

  it('round-trips selected PII groups unchanged', () => {
    const detectors = createDefaultEnkryptInputDetectors();
    detectors.pii = { enabled: true, action: 'block', groups: ['api_key', 'contact_info'] };
    const draft = toDraftDetectors(detectors);

    expect(draft.pii).toEqual(detectors.pii);
    expect(fromDraftDetectors(draft)).toEqual(detectors);
  });
});

describe('a policy saved on before its support was removed', () => {
  it('reads as off, matching what the next save stores, so autosave does not loop', () => {
    const detectors = createDefaultEnkryptInputDetectors();
    detectors.policy_violation = { ...detectors.policy_violation, enabled: true };
    const draft = toDraft({ enabled: true, group_id: null, detectors });
    const savedResponse = toDraft({
      enabled: true,
      group_id: null,
      detectors: {
        ...detectors,
        policy_violation: { ...detectors.policy_violation, enabled: false },
      },
    });

    expect(draft.detectors.policy_violation.enabled).toBe(false);
    expect(draftsEqual(draft, savedResponse)).toBe(true);
  });

  it('matches the stored policy normalization while preserving injection_attack', () => {
    const detectors = createDefaultEnkryptInputDetectors();
    detectors.injection_attack = { enabled: true, action: 'log' };
    detectors.policy_violation = { ...detectors.policy_violation, enabled: true };

    const draft = toDraftDetectors(detectors);

    expect(draft.policy_violation).toEqual(
      storableEnkryptInputDetectors(detectors).policy_violation
    );
    expect(draft.injection_attack).toEqual(detectors.injection_attack);
  });
});

describe('draftsEqual', () => {
  it('ignores key order and list formatting that would save the same configuration', () => {
    const draft = enabledDraft();
    const reordered: EnkryptGuardrailsDraft = {
      detectors: Object.fromEntries(
        Object.entries(draft.detectors).reverse()
      ) as EnkryptGuardrailsDraft['detectors'],
      enabled: draft.enabled,
      group_id: draft.group_id,
    };
    expect(draftsEqual(draft, reordered)).toBe(true);

    const edited = enabledDraft();
    edited.detectors.keyword_detector.banned_keywords = '\n';
    expect(draftsEqual(draft, edited)).toBe(true);

    edited.detectors.keyword_detector.banned_keywords = 'Acme';
    expect(draftsEqual(draft, edited)).toBe(false);
  });

  it('treats a different group as a change', () => {
    const saved = enabledDraft();
    const edited = { ...enabledDraft(), group_id: 'bbbbbbbb-2222-4222-8222-222222222222' };

    expect(draftsEqual(saved, edited)).toBe(false);
    expect(configKey(fromDraft(saved))).not.toBe(configKey(fromDraft(edited)));
    expect(configKey(fromDraft(edited))).toContain(
      '"group_id":"bbbbbbbb-2222-4222-8222-222222222222"'
    );

    expect(draftsEqual(edited, { ...enabledDraft(), group_id: edited.group_id })).toBe(true);
  });

  it('treats reordered PII groups as the same configuration', () => {
    const saved = enabledDraft();
    saved.detectors.pii = { enabled: true, action: 'log', groups: ['api_key', 'credentials'] };
    const reordered = structuredClone(saved);
    reordered.detectors.pii.groups = ['credentials', 'api_key'];

    expect(configKey(fromDraft(reordered))).toBe(configKey(fromDraft(saved)));
    expect(draftsEqual(reordered, saved)).toBe(true);
  });

  it('treats null and empty group ids as the same configuration', () => {
    const saved = enabledDraft();
    const withoutGroup = { ...saved, group_id: '' };

    expect(configKey(fromDraft(withoutGroup))).toBe(configKey(fromDraft(saved)));
    expect(draftsEqual(withoutGroup, saved)).toBe(true);
  });
});

describe('hasBlockingDetector', () => {
  it('is false for the default detectors, which log prompt injection and turn PII off', () => {
    expect(hasBlockingDetector(enabledDraft().detectors)).toBe(false);
  });

  it('is true while prompt injection or PII detection is on and set to Block', () => {
    const { detectors } = enabledDraft();
    detectors.injection_attack = { enabled: true, action: 'block' };
    expect(hasBlockingDetector(detectors)).toBe(true);

    detectors.injection_attack = { enabled: false, action: 'block' };
    expect(hasBlockingDetector(detectors)).toBe(false);

    detectors.pii = { enabled: true, action: 'block', groups: ['credentials'] };
    expect(hasBlockingDetector(detectors)).toBe(true);
  });

  it('ignores detectors the page does not configure', () => {
    const { detectors } = enabledDraft();
    detectors.keyword_detector = { enabled: true, action: 'block', banned_keywords: 'Acme' };
    detectors.policy_violation = { ...detectors.policy_violation, enabled: true, action: 'block' };
    expect(hasBlockingDetector(detectors)).toBe(false);
  });
});

describe('getEnkryptGuardrailsIssues', () => {
  it('reports nothing for the default detectors, on or off', () => {
    expect(getEnkryptGuardrailsIssues(enabledDraft()).size).toBe(0);
    expect(getEnkryptGuardrailsIssues({ ...enabledDraft(), enabled: false }).size).toBe(0);
  });

  it('reports when no configurable detector is on, counting log only, only while guardrails are on', () => {
    const draft = enabledDraft();
    draft.detectors.injection_attack.enabled = false;
    draft.detectors.toxicity.enabled = true;
    draft.detectors.policy_violation = {
      enabled: true,
      action: 'log',
      format: 'policy_text',
      policy_text: 'No customer data.',
      rules: [],
    };
    expect(issueAt(getEnkryptGuardrailsIssues(draft), 'detectors')).toBe(
      'Turn on at least one input detector.'
    );
    expect(getEnkryptGuardrailsIssues({ ...draft, enabled: false }).size).toBe(0);

    draft.detectors.pii = { enabled: true, action: 'log', groups: ['credentials'] };
    expect(getEnkryptGuardrailsIssues(draft).size).toBe(0);
  });

  it('keeps reporting invalid detector settings while guardrails are off, since they are saved', () => {
    const draft = { ...enabledDraft(), enabled: false };
    draft.detectors.keyword_detector = { enabled: true, action: 'block', banned_keywords: '' };
    expect(issueAt(getEnkryptGuardrailsIssues(draft), 'keyword_detector')).toBe(
      'Add at least one keyword.'
    );
  });

  it('reports PII detection with no group on the groups field', () => {
    const draft = enabledDraft();
    draft.detectors.pii = { enabled: true, action: 'block', groups: [] };

    expect(issueAt(getEnkryptGuardrailsIssues(draft), 'pii.groups')).toBe(
      'Select at least one type of data to detect.'
    );

    draft.detectors.pii.enabled = false;
    expect(getEnkryptGuardrailsIssues(draft).size).toBe(0);
  });

  it('accepts each PII group on its own', () => {
    const draft = enabledDraft();
    for (const group of ['api_key', 'credentials', 'personal_info', 'contact_info'] as const) {
      draft.detectors.pii = { enabled: true, action: 'block', groups: [group] };
      expect(getEnkryptGuardrailsIssues(draft).size).toBe(0);
    }
  });
});
