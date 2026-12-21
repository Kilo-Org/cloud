import * as z from 'zod';
import { captureMessage } from '@sentry/nextjs';
import { isKiloEncryptEnabled } from '@kilocode/app-shared/organizations';
import {
  ENKRYPT_DETECTOR_IDS,
  EnkryptInputDetectorsSchema,
  EnkryptInputGuardrailSettingsSchema,
  type EnkryptDetectorId,
  type EnkryptInputDetectors,
  type OrganizationSettings,
} from '@kilocode/db/schema-types';
import {
  blockingEnkryptDetectorIds,
  buildEnkryptDetectRequestDetectors,
  createDefaultEnkryptInputDetectors,
  enabledEnkryptDetectorIds,
  enforcedEnkryptInputDetectors,
  type EnkryptDetectRequestDetectors,
} from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/detectors';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { claimReportWindow } from '@kilocode/web-shared/lib/ai-gateway/report-window';

/**
 * `invalid`: the organization enabled the guardrail but its saved detectors do not match the
 * schema, so every scanned request is rejected rather than falling back to a weaker policy. Unlike
 * an Enkrypt failure, this does not fail open.
 */
export type EnkryptGuardrailConfig =
  | {
      status: 'ready';
      detectors: EnkryptDetectRequestDetectors;
      blockingDetectors: EnkryptDetectorId[];
    }
  | { status: 'invalid' };

type StoredEnkryptDetectors =
  | { status: 'missing' }
  | { status: 'invalid' }
  | { status: 'found'; detectors: EnkryptInputDetectors };

/** The dotted paths of a schema failure, for a log that never carries the invalid value. */
function issuePaths(error: z.ZodError): string[] {
  return error.issues.map(issue => issue.path.join('.'));
}

/** The saved detectors of `settings.enkrypt.input_guardrail`, validated. */
export function readStoredEnkryptDetectors(
  organizationId: string,
  detectors: unknown
): StoredEnkryptDetectors {
  if (detectors === undefined) return { status: 'missing' };
  const parsed = EnkryptInputDetectorsSchema.safeParse(detectors);
  if (parsed.success) return { status: 'found', detectors: parsed.data };
  warnExceptInTest('[enkrypt-guardrail] saved detectors are invalid', {
    guardrail: 'input',
    organization_id: organizationId,
    issues: issuePaths(parsed.error),
  });
  return { status: 'invalid' };
}

/**
 * The enabled settings of the input guardrail, or null when Kilo admins have not granted the
 * feature (`kilo_encrypt`), or the section is absent, invalid, or disabled. A section that does not
 * match its schema is logged and reported to error monitoring with its issue paths, so on-call can
 * repair the stored settings.
 *
 * The output guardrail (`settings.enkrypt.output_guardrail`), which scanned model responses, is no
 * longer supported and never resolved, whatever is saved for it. Support may be re-added in the
 * future.
 */
function resolveInputGuardrailSettings(
  organizationId: string,
  settings: OrganizationSettings | undefined
): { detectors: unknown } | null {
  if (!isKiloEncryptEnabled(settings)) return null;
  const section: unknown = settings?.enkrypt?.input_guardrail;
  if (section === undefined) return null;
  const parsed = EnkryptInputGuardrailSettingsSchema.safeParse(section);
  if (!parsed.success) {
    // The request keeps being served and the report tells on-call what to repair. Both halves are
    // the intended policy for this branch: reading organization settings must not take the
    // organization's traffic down. The report is bounded per organization so a request loop
    // cannot flood the event quota.
    const issues = issuePaths(parsed.error);
    warnExceptInTest('[enkrypt-guardrail] invalid organization settings; guardrail disabled', {
      guardrail: 'input',
      organization_id: organizationId,
      issues,
    });
    if (claimReportWindow(`enkrypt-guardrail-settings:${organizationId}:input`, Date.now())) {
      captureMessage('[enkrypt-guardrail] invalid organization settings; guardrail disabled', {
        level: 'error',
        tags: { source: 'enkrypt_guardrail_settings', guardrail: 'input' },
        extra: { organization_id: organizationId, issues },
      });
    }
    return null;
  }
  if (!parsed.data.enabled) return null;
  return { detectors: parsed.data.detectors };
}

/**
 * The organization's input guardrail, or null when Kilo admins have not granted the feature
 * (`kilo_encrypt`), or the guardrail is absent, disabled, invalid in settings, or selects no
 * detector. Organizations that never saved detectors get `createDefaultEnkryptInputDetectors`.
 * Only the configurable detectors run, as saved; see `enforcedEnkryptInputDetectors`. Every input
 * is checked, including tool results. It applies only to members of `enkryptInputGuardrailGroupId`,
 * when that is set.
 */
export function resolveEnkryptInputGuardrail(
  organizationId: string,
  settings: OrganizationSettings | undefined
): EnkryptGuardrailConfig | null {
  const resolved = resolveInputGuardrailSettings(organizationId, settings);
  if (resolved === null) return null;
  const stored = readStoredEnkryptDetectors(organizationId, resolved.detectors);
  if (stored.status === 'invalid') return { status: 'invalid' };
  const detectors = enforcedEnkryptInputDetectors(
    stored.status === 'found' ? stored.detectors : createDefaultEnkryptInputDetectors()
  );
  if (enabledEnkryptDetectorIds(detectors).length === 0) return null;
  return {
    status: 'ready',
    detectors: buildEnkryptDetectRequestDetectors(detectors),
    blockingDetectors: blockingEnkryptDetectorIds(detectors),
  };
}

/**
 * The organization group the input guardrail is limited to, or null when it applies to every
 * member. Only meaningful while `resolveEnkryptInputGuardrail` returns a guardrail. A stored value
 * that is not a group ID cannot name a group, so the guardrail applies to every member instead of
 * to nobody.
 */
export function enkryptInputGuardrailGroupId(
  settings: OrganizationSettings | undefined
): string | null {
  const parsed = EnkryptInputGuardrailSettingsSchema.safeParse(settings?.enkrypt?.input_guardrail);
  if (!parsed.success) return null;
  const groupId = z.uuid().safeParse(parsed.data.group_id);
  return groupId.success ? groupId.data : null;
}

/** Whether the input guardrail applies to a member who belongs to `memberGroupIds`. */
export function enkryptInputGuardrailAppliesTo(
  settings: OrganizationSettings | undefined,
  memberGroupIds: readonly string[]
): boolean {
  const groupId = enkryptInputGuardrailGroupId(settings);
  return groupId === null || memberGroupIds.includes(groupId);
}

type EnkryptInputGuardrailSplit = {
  blocking: EnkryptGuardrailConfig | null;
  logOnly: EnkryptGuardrailConfig | null;
};

function selectDetectors(
  detectors: EnkryptDetectRequestDetectors,
  ids: readonly EnkryptDetectorId[]
): EnkryptDetectRequestDetectors {
  const selected: EnkryptDetectRequestDetectors = {};
  const select = <Id extends EnkryptDetectorId>(id: Id) => {
    selected[id] = detectors[id];
  };
  ids.forEach(select);
  return selected;
}

/**
 * Log-only detectors never gate a request, so they are scanned in their own Enkrypt call that the
 * request does not wait for. Enkrypt bills each enabled detector per call, so the extra call only
 * adds the per-call minimums of its detectors. An invalid configuration stays blocking, so it keeps
 * failing closed.
 */
export function splitEnkryptInputGuardrail(
  config: EnkryptGuardrailConfig
): EnkryptInputGuardrailSplit {
  if (config.status === 'invalid') return { blocking: config, logOnly: null };
  const logOnlyDetectors = ENKRYPT_DETECTOR_IDS.filter(
    id => config.detectors[id] !== undefined && !config.blockingDetectors.includes(id)
  );
  return {
    blocking:
      config.blockingDetectors.length === 0
        ? null
        : { ...config, detectors: selectDetectors(config.detectors, config.blockingDetectors) },
    logOnly:
      logOnlyDetectors.length === 0
        ? null
        : {
            ...config,
            detectors: selectDetectors(config.detectors, logOnlyDetectors),
            blockingDetectors: [],
          },
  };
}
