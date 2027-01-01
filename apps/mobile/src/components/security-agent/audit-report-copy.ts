import {
  AutoDismissConfidenceThresholdSchema,
  SECURITY_SEVERITIES,
  SecurityAuditLogAction,
  type SecuritySeverity,
} from '@kilocode/app-shared/security-agent';
import { type TFunction } from 'i18next';
import { z } from 'zod';

import { DISMISSAL_REASON_LABEL_KEYS } from '@/components/security-agent/dismissal-reason-keys';
import {
  SECURITY_CONFIDENCE_LABEL_KEYS,
  SECURITY_FINDING_STATUS_LABEL_KEYS,
  SECURITY_SEVERITY_LABEL_KEYS,
} from '@/components/security-agent/finding-label-keys';
import { i18n } from '@/i18n';

// The report keeps only the evidence fields a reader can act on
// (ACTION_EVIDENCE_FIELDS in the API), so each action is described by the
// fields it records.
type AuditReportEventEvidence = {
  action: string;
  beforeState: Record<string, unknown> | null;
  afterState: Record<string, unknown> | null;
  metadata: Record<string, unknown> | null;
};

// The evidence is JSON the server assembled; validate only the string fields
// the event action actually renders and drop anything else it carries.
const EVIDENCE_STRING_SCHEMA = z.string();

function readEvidenceString(
  record: Record<string, unknown> | null,
  key: string
): string | undefined {
  if (record === null || !Object.hasOwn(record, key)) {
    return undefined;
  }
  const value = record[key];
  if (value === undefined) {
    return undefined;
  }
  return EVIDENCE_STRING_SCHEMA.safeParse(value).data;
}

// Only the two actions whose reason is a dismissal reason. A status change or
// a supersession records a code too, but neither explains a dismissal.
const DISMISSAL_EVENT_ACTIONS = {
  [SecurityAuditLogAction.FindingDismissed]: true,
  [SecurityAuditLogAction.FindingAutoDismissed]: true,
} satisfies Record<string, true>;

export const SEVERITY_ORDER = SECURITY_SEVERITIES;

// Literal keys, never a template: the catalog check scans the source for the
// keys a lookup passes on, and a computed key is invisible to it.
export const SEVERITY_LABEL_KEYS = {
  ...SECURITY_SEVERITY_LABEL_KEYS,
  // A finding whose severity the scanner never reported. The SLA policy has no
  // row for it, so reuse the finding-details word.
  unknown: 'common.unknown',
} as const satisfies Record<SecuritySeverity | 'unknown', string>;

/**
 * The catalog key a stored status or severity code names, or null when this app
 * has no word for it. The server can record a code before the app learns it,
 * and a raw code never reaches translated copy.
 */
function labelKey(
  dictionary: Readonly<Record<string, string>>,
  code: string | undefined
): string | null {
  if (code === undefined || !Object.hasOwn(dictionary, code)) {
    return null;
  }
  return dictionary[code] ?? null;
}

function confidenceLine(confidence: string | undefined, t: TFunction): string | null {
  const parsed = AutoDismissConfidenceThresholdSchema.safeParse(confidence);
  if (!parsed.success) {
    return null;
  }
  return t('securityAgent.auditReport.eventConfidence', {
    confidence: t(SECURITY_CONFIDENCE_LABEL_KEYS[parsed.data]),
  });
}

/**
 * The evidence lines an audit event adds under its action label: the previous
 * and new value of a status or severity change, the dismissal reason for a
 * dismissal, the confidence for an auto-dismiss that met the threshold or for a
 * finished analysis. Every other action has none.
 */
export function eventEvidenceLines(event: AuditReportEventEvidence, t: TFunction): string[] {
  if (Object.hasOwn(DISMISSAL_EVENT_ACTIONS, event.action)) {
    const lines: string[] = [];
    const recorded =
      readEvidenceString(event.afterState, 'reason_code') ??
      readEvidenceString(event.metadata, 'reason_code');
    if (recorded) {
      // A code the app does not know yet still reads as a reason; the recorded
      // code itself stays in the API response, not in translated copy.
      const reasonKey = Object.hasOwn(DISMISSAL_REASON_LABEL_KEYS, recorded)
        ? DISMISSAL_REASON_LABEL_KEYS[recorded as keyof typeof DISMISSAL_REASON_LABEL_KEYS]
        : undefined;
      lines.push(
        t('securityAgent.auditReport.eventReason', {
          reason:
            reasonKey === undefined ? t('securityAgent.auditReport.reasonUnknown') : t(reasonKey),
        })
      );
    }
    // A triage auto-dismiss records the confidence that met the threshold; the
    // sandbox policy path records none.
    const confidence = confidenceLine(readEvidenceString(event.metadata, 'confidence'), t);
    if (confidence !== null) {
      lines.push(confidence);
    }
    return lines;
  }

  // A change event records both values. A missing or unknown one leaves the row
  // as it was before the app knew how to read the change, rather than printing a
  // raw code or half a comparison.
  if (event.action === SecurityAuditLogAction.FindingStatusChange) {
    const previous = labelKey(
      SECURITY_FINDING_STATUS_LABEL_KEYS,
      readEvidenceString(event.beforeState, 'status')
    );
    if (previous === null) {
      return [];
    }
    const next = labelKey(
      SECURITY_FINDING_STATUS_LABEL_KEYS,
      readEvidenceString(event.afterState, 'status')
    );
    if (next === null) {
      return [];
    }
    return [
      t('securityAgent.auditReport.eventStatusChange', {
        previous: t(previous),
        next: t(next),
      }),
    ];
  }

  if (event.action === SecurityAuditLogAction.FindingSeverityChanged) {
    const previous = labelKey(
      SEVERITY_LABEL_KEYS,
      readEvidenceString(event.beforeState, 'severity')
    );
    if (previous === null) {
      return [];
    }
    const next = labelKey(SEVERITY_LABEL_KEYS, readEvidenceString(event.afterState, 'severity'));
    if (next === null) {
      return [];
    }
    return [
      t('securityAgent.auditReport.eventSeverityChange', {
        previous: t(previous),
        next: t(next),
      }),
    ];
  }

  if (event.action !== SecurityAuditLogAction.FindingAnalysisCompleted) {
    return [];
  }
  const confidence = confidenceLine(readEvidenceString(event.afterState, 'confidence'), t);
  return confidence === null ? [] : [confidence];
}

export type SummaryFigureKind = 'findings' | 'events' | 'severity';

type SummaryFigure = {
  kind: SummaryFigureKind;
  value: number;
  displayCount: string;
  label: string;
};

/**
 * The one accessible label a summary figure exposes, so a screen reader hears
 * the count with what it counts. Findings and events inflect with the count; a
 * severity figure passes its count too, so the catalog selects the form that
 * agrees with the number, and still carries the caller's formatted
 * `displayCount`.
 */
export function summaryCountLabel(figure: SummaryFigure): string {
  if (figure.kind === 'severity') {
    return i18n.t('securityAgent.auditReport.severityCount', {
      count: figure.value,
      displayCount: figure.displayCount,
      label: figure.label,
    });
  }
  if (figure.kind === 'findings') {
    return i18n.t('securityAgent.dashboard.findingsCount', {
      count: figure.value,
      displayCount: figure.displayCount,
    });
  }
  return i18n.t('securityAgent.auditReport.eventsCount', {
    count: figure.value,
    displayCount: figure.displayCount,
  });
}
