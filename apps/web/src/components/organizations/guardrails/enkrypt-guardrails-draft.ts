import {
  ENKRYPT_CONFIGURABLE_PII_ENTITIES,
  EnkryptInputDetectorsUpdateSchema,
  type EnkryptInputDetectors,
} from '@kilocode/db/schema-types';
import type * as z from 'zod';
import {
  createKiloDefaultEnkryptInputDetectors,
  ENKRYPT_CONFIGURABLE_INPUT_DETECTOR_IDS,
} from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/detectors';

export type EnkryptInputDetectorsDraft = Omit<
  EnkryptInputDetectors,
  'keyword_detector' | 'topic_detector'
> & {
  keyword_detector: Omit<EnkryptInputDetectors['keyword_detector'], 'banned_keywords'> & {
    banned_keywords: string;
  };
  topic_detector: { enabled: boolean; topic: string };
};

export type GuardrailGroup = { id: string; name: string };

export type EnkryptGuardrailsConfig = {
  enabled: boolean;
  group_id: string | null;
  detectors: EnkryptInputDetectors;
};

export type EnkryptGuardrailsDraft = Omit<EnkryptGuardrailsConfig, 'detectors'> & {
  detectors: EnkryptInputDetectorsDraft;
};

export type EnkryptGuardrailsIssues = ReadonlyMap<string, string>;

export function parseLineList(text: string): string[] {
  const items = text
    .split('\n')
    .map(item => item.trim())
    .filter(item => item.length > 0);
  return [...new Set(items)];
}

/**
 * The old form also offered IP addresses and URLs, which saves now reject and the gateway no longer
 * detects, so the draft drops them; otherwise the form could not save at all. The draft also holds
 * policy violation off, as every save stores it: a draft that kept a policy saved on would never
 * match the saved response, and the page would autosave in a loop.
 */
function configurablePiiEntities(
  entities: EnkryptInputDetectors['pii']['entities']
): EnkryptInputDetectors['pii']['entities'] {
  return entities.filter(entity =>
    ENKRYPT_CONFIGURABLE_PII_ENTITIES.some(configurable => configurable === entity)
  );
}

export function toDraftDetectors(detectors: EnkryptInputDetectors): EnkryptInputDetectorsDraft {
  return {
    ...detectors,
    pii: { ...detectors.pii, entities: configurablePiiEntities(detectors.pii.entities) },
    policy_violation: { ...detectors.policy_violation, enabled: false },
    keyword_detector: {
      ...detectors.keyword_detector,
      banned_keywords: detectors.keyword_detector.banned_keywords.join('\n'),
    },
    topic_detector: {
      enabled: detectors.topic_detector.enabled,
      topic: detectors.topic_detector.topic.join('\n'),
    },
  };
}

export function fromDraftDetectors(draft: EnkryptInputDetectorsDraft): EnkryptInputDetectors {
  return {
    ...draft,
    keyword_detector: {
      ...draft.keyword_detector,
      banned_keywords: parseLineList(draft.keyword_detector.banned_keywords),
    },
    topic_detector: {
      enabled: draft.topic_detector.enabled,
      topic: parseLineList(draft.topic_detector.topic),
    },
  };
}

export function toDraft(config: EnkryptGuardrailsConfig): EnkryptGuardrailsDraft {
  return {
    enabled: config.enabled,
    group_id: config.group_id,
    detectors: toDraftDetectors(config.detectors),
  };
}

export function fromDraft(draft: EnkryptGuardrailsDraft): EnkryptGuardrailsConfig {
  return {
    enabled: draft.enabled,
    group_id: draft.group_id,
    detectors: fromDraftDetectors(draft.detectors),
  };
}

/**
 * Applies Kilo Default's selection and actions for the configurable detectors, keeping the settings
 * of the detectors the page does not show.
 */
export function applyKiloDefaultPreset(
  detectors: EnkryptInputDetectorsDraft
): EnkryptInputDetectorsDraft {
  const preset = toDraftDetectors(createKiloDefaultEnkryptInputDetectors());
  return { ...detectors, injection_attack: preset.injection_attack, pii: preset.pii };
}

function addSchemaIssues(issues: Map<string, string>, result: z.ZodSafeParseResult<unknown>) {
  if (result.success) return;
  for (const issue of result.error.issues) {
    const path = issue.path.join('.');
    if (!issues.has(path)) issues.set(path, issue.message);
  }
}

/**
 * Issues keyed by the dotted path of the field that caused them; `''` is the whole configuration.
 * Detector settings are validated even while guardrails are off because they are saved either way.
 */
export function getEnkryptGuardrailsIssues(draft: EnkryptGuardrailsDraft): EnkryptGuardrailsIssues {
  const issues = new Map<string, string>();
  if (
    draft.enabled &&
    !ENKRYPT_CONFIGURABLE_INPUT_DETECTOR_IDS.some(id => draft.detectors[id].enabled)
  ) {
    issues.set('detectors', 'Turn on at least one input detector.');
  }
  addSchemaIssues(
    issues,
    EnkryptInputDetectorsUpdateSchema.safeParse(fromDraftDetectors(draft.detectors))
  );
  return issues;
}

export function issueAt(issues: EnkryptGuardrailsIssues, path: string): string | undefined {
  for (const [issuePath, message] of issues) {
    if (issuePath === path || issuePath.startsWith(`${path}.`)) return message;
  }
  return undefined;
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, entry]) => [key, sortKeys(entry)])
    );
  }
  return value;
}

/** Identifies a configuration by content; PostgreSQL `jsonb` does not preserve key order. */
export function configKey(config: EnkryptGuardrailsConfig): string {
  return JSON.stringify(sortKeys(config));
}

export function draftsEqual(a: EnkryptGuardrailsDraft, b: EnkryptGuardrailsDraft): boolean {
  return configKey(fromDraft(a)) === configKey(fromDraft(b));
}
