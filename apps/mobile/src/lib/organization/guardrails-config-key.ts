import {
  type GuardrailsDraft,
  type OrgGuardrailsConfig,
  type OrgGuardrailsInputDetectors,
} from '@/lib/organization/guardrails-draft';

type PolicyRule = OrgGuardrailsInputDetectors['policy_violation']['rules'][number];

function ruleKey(rule: PolicyRule) {
  return [
    rule.id,
    rule.display_text,
    rule.text,
    rule.risk_category,
    rule.applicability,
    rule.severity,
    rule.frameworks,
  ];
}

function inputDetectorsKey(detectors: OrgGuardrailsInputDetectors) {
  return {
    injection_attack: [detectors.injection_attack.enabled, detectors.injection_attack.action],
    pii: [detectors.pii.enabled, detectors.pii.action, [...detectors.pii.groups].sort()],
    keyword_detector: [
      detectors.keyword_detector.enabled,
      detectors.keyword_detector.action,
      detectors.keyword_detector.banned_keywords,
    ],
    topic_detector: [detectors.topic_detector.enabled, detectors.topic_detector.topic],
    policy_violation: [
      detectors.policy_violation.enabled,
      detectors.policy_violation.action,
      detectors.policy_violation.format,
      detectors.policy_violation.policy_text,
      detectors.policy_violation.rules.map(rule => ruleKey(rule)),
    ],
    toxicity: [detectors.toxicity.enabled],
    nsfw: [detectors.nsfw.enabled],
    bias: [detectors.bias.enabled, detectors.bias.action],
    sponge_attack: [detectors.sponge_attack.enabled],
  };
}

/**
 * A configuration's identity by content, for the dirty check and for noticing a
 * refetch that moved the baseline. Every field is serialized in its schema
 * order, so two readings of the same settings agree even though PostgreSQL
 * `jsonb` reorders the keys it stores. The order of PII group selections is immaterial.
 */
export function configKey(config: OrgGuardrailsConfig): string {
  return JSON.stringify([
    config.enabled,
    config.group_id ?? '',
    inputDetectorsKey(config.detectors),
  ]);
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) {
    return true;
  }
  if (a.length !== b.length) {
    return false;
  }
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) {
      return false;
    }
  }
  return true;
}

/** Order-independent comparison of the PII groups, matching the sorted key. */
function sameUnorderedGroups(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) {
    return true;
  }
  if (a.length !== b.length) {
    return false;
  }
  for (const group of a) {
    let inA = 0;
    let inB = 0;
    for (const candidate of a) {
      if (candidate === group) {
        inA += 1;
      }
    }
    for (const candidate of b) {
      if (candidate === group) {
        inB += 1;
      }
    }
    if (inA !== inB) {
      return false;
    }
  }
  return true;
}

function sameRule(a: PolicyRule, b: PolicyRule): boolean {
  if (a === b) {
    return true;
  }
  return (
    a.id === b.id &&
    a.display_text === b.display_text &&
    a.text === b.text &&
    a.risk_category === b.risk_category &&
    a.applicability === b.applicability &&
    a.severity === b.severity &&
    sameList(a.frameworks, b.frameworks)
  );
}

function sameRules(a: readonly PolicyRule[], b: readonly PolicyRule[]): boolean {
  if (a === b) {
    return true;
  }
  if (a.length !== b.length) {
    return false;
  }
  for (let index = 0; index < a.length; index += 1) {
    const left = a[index];
    const right = b[index];
    if (left === undefined || right === undefined || !sameRule(left, right)) {
      return false;
    }
  }
  return true;
}

function sameAction(
  a: { enabled: boolean; action: string },
  b: { enabled: boolean; action: string }
): boolean {
  return a === b || (a.enabled === b.enabled && a.action === b.action);
}

function sameEnabled(a: { enabled: boolean }, b: { enabled: boolean }): boolean {
  return a === b || a.enabled === b.enabled;
}

function samePii(
  a: OrgGuardrailsInputDetectors['pii'],
  b: OrgGuardrailsInputDetectors['pii']
): boolean {
  return (
    a === b ||
    (a.enabled === b.enabled && a.action === b.action && sameUnorderedGroups(a.groups, b.groups))
  );
}

function sameKeyword(
  a: OrgGuardrailsInputDetectors['keyword_detector'],
  b: OrgGuardrailsInputDetectors['keyword_detector']
): boolean {
  return (
    a === b ||
    (a.enabled === b.enabled &&
      a.action === b.action &&
      sameList(a.banned_keywords, b.banned_keywords))
  );
}

function sameTopic(
  a: OrgGuardrailsInputDetectors['topic_detector'],
  b: OrgGuardrailsInputDetectors['topic_detector']
): boolean {
  return a === b || (a.enabled === b.enabled && sameList(a.topic, b.topic));
}

function samePolicy(
  a: OrgGuardrailsInputDetectors['policy_violation'],
  b: OrgGuardrailsInputDetectors['policy_violation']
): boolean {
  return (
    a === b ||
    (a.enabled === b.enabled &&
      a.action === b.action &&
      a.format === b.format &&
      a.policy_text === b.policy_text &&
      sameRules(a.rules, b.rules))
  );
}

function sameDetectors(a: OrgGuardrailsInputDetectors, b: OrgGuardrailsInputDetectors): boolean {
  if (a === b) {
    return true;
  }
  return (
    sameAction(a.injection_attack, b.injection_attack) &&
    samePii(a.pii, b.pii) &&
    sameKeyword(a.keyword_detector, b.keyword_detector) &&
    sameTopic(a.topic_detector, b.topic_detector) &&
    samePolicy(a.policy_violation, b.policy_violation) &&
    sameEnabled(a.toxicity, b.toxicity) &&
    sameEnabled(a.nsfw, b.nsfw) &&
    sameAction(a.bias, b.bias) &&
    sameEnabled(a.sponge_attack, b.sponge_attack)
  );
}

export function draftsEqual(a: GuardrailsDraft, b: GuardrailsDraft): boolean {
  if (a === b) {
    return true;
  }
  return (
    a.inputEnabled === b.inputEnabled &&
    (a.groupId ?? '') === (b.groupId ?? '') &&
    sameDetectors(a.detectors, b.detectors)
  );
}
