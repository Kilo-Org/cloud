import {
  DEPENDABOT_ALERT_STATES,
  SECURITY_DISMISSAL_REASONS,
  SECURITY_FINDING_DB_STATUSES,
  SECURITY_FINDING_STATUSES,
  SECURITY_SEVERITIES,
  SecuritySeveritySchema,
  SECURITY_FINDING_SUPERSEDED_REASON_PREFIX,
  SECURITY_FINDING_SUPERSEDED_REASON_LIKE_PATTERN,
  SecurityFindingStatus,
  buildSecurityFindingSupersededReason,
  hasSupersededFindingIgnoredReason,
  mapDependabotAlertStateToFindingStatus,
  parseSupersededFindingId,
} from '@kilocode/app-shared/security-agent';
import { security_audit_log } from '@kilocode/db/schema';
import type { SecurityAuditLogEntry } from '@kilocode/db/schema';
import {
  SecurityAuditLogAction,
  SecurityAuditLogActorType,
  SecurityFindingAuditSourceContext,
} from '@kilocode/db/schema-types';
import * as z from 'zod';

export {
  DEPENDABOT_ALERT_STATES,
  SECURITY_DISMISSAL_REASONS,
  SECURITY_FINDING_DB_STATUSES,
  SECURITY_FINDING_STATUSES,
  SECURITY_SEVERITIES,
  SecuritySeveritySchema,
  SECURITY_FINDING_SUPERSEDED_REASON_PREFIX,
  SECURITY_FINDING_SUPERSEDED_REASON_LIKE_PATTERN,
  SecurityFindingStatus,
  buildSecurityFindingSupersededReason,
  hasSupersededFindingIgnoredReason,
  mapDependabotAlertStateToFindingStatus,
  parseSupersededFindingId,
};

export const SECURITY_FINDING_AUDIT_SCHEMA_VERSION = 1;
export const SECURITY_FINDING_AUDIT_EVENT_KEY_PREFIX = 'security_finding_audit:v1';

export const REPORTABLE_SECURITY_FINDING_AUDIT_ACTIONS = [
  SecurityAuditLogAction.FindingCreated,
  SecurityAuditLogAction.FindingSeverityChanged,
  SecurityAuditLogAction.FindingStatusChange,
  SecurityAuditLogAction.FindingDismissed,
  SecurityAuditLogAction.FindingAutoDismissed,
  SecurityAuditLogAction.FindingSuperseded,
  SecurityAuditLogAction.FindingAnalysisCompleted,
  SecurityAuditLogAction.FindingAnalysisFailed,
  SecurityAuditLogAction.RemediationQueued,
  SecurityAuditLogAction.RemediationPrOpened,
  SecurityAuditLogAction.RemediationFailed,
  SecurityAuditLogAction.RemediationBlocked,
  SecurityAuditLogAction.RemediationNoChangesNeeded,
  SecurityAuditLogAction.RemediationCancelled,
  SecurityAuditLogAction.FindingDeleted,
] as const;

const ReportableSecurityFindingAuditActionSchema = z
  .nativeEnum(SecurityAuditLogAction)
  .refine(
    (action): action is (typeof REPORTABLE_SECURITY_FINDING_AUDIT_ACTIONS)[number] =>
      REPORTABLE_SECURITY_FINDING_AUDIT_ACTIONS.includes(
        action as (typeof REPORTABLE_SECURITY_FINDING_AUDIT_ACTIONS)[number]
      ),
    'Action is not reportable Security Finding activity'
  );

const IsoTimestampSchema = z.string().datetime({ offset: true });
const NonEmptyStringSchema = z.string().trim().min(1);
const UuidSchema = z.string().uuid();

export const SecurityFindingAuditOwnerSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('user'), userId: NonEmptyStringSchema }),
  z.object({ type: z.literal('organization'), organizationId: UuidSchema }),
]);

export type SecurityFindingAuditOwner = z.infer<typeof SecurityFindingAuditOwnerSchema>;

export const SECURITY_FINDING_AUDIT_OWNER_REQUIRED_MESSAGE =
  'Security finding audit owner requires either an organization or user';

/**
 * Any shape that identifies the owning organization or user: a scope owner,
 * a finding row, or an already-derived audit owner. Organization wins whenever
 * both columns are present, matching the database ownership invariant.
 */
export type SecurityFindingAuditOwnerSource = {
  organizationId?: string | null;
  userId?: string | null;
  owned_by_organization_id?: string | null;
  owned_by_user_id?: string | null;
};

function normalizeAuditOwnerId(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function toSecurityFindingAuditOwner(
  source: SecurityFindingAuditOwnerSource
): SecurityFindingAuditOwner {
  const organizationId =
    normalizeAuditOwnerId(source.organizationId) ??
    normalizeAuditOwnerId(source.owned_by_organization_id);
  if (organizationId) return { type: 'organization', organizationId };
  const userId =
    normalizeAuditOwnerId(source.userId) ?? normalizeAuditOwnerId(source.owned_by_user_id);
  if (userId) return { type: 'user', userId };
  throw new Error(SECURITY_FINDING_AUDIT_OWNER_REQUIRED_MESSAGE);
}

/** Canonical `organization:<id>` / `user:<id>` prefix for audit event keys. */
export function securityFindingAuditOwnerKeyPart(source: SecurityFindingAuditOwnerSource): string {
  const owner = toSecurityFindingAuditOwner(source);
  return owner.type === 'organization'
    ? `organization:${owner.organizationId}`
    : `user:${owner.userId}`;
}

const SecurityFindingAuditCustomerActorSchema = z
  .object({
    type: z.literal(SecurityAuditLogActorType.CustomerUser),
    id: NonEmptyStringSchema,
    email: z.string().email().nullable(),
    name: NonEmptyStringSchema.nullable(),
  })
  .strict();

const SecurityFindingAuditAdminActorSchema = z
  .object({
    type: z.literal(SecurityAuditLogActorType.KiloAdmin),
    id: NonEmptyStringSchema,
    email: z.string().email().nullable(),
    name: NonEmptyStringSchema.nullable(),
  })
  .strict();

const SecurityFindingAuditSystemActorSchema = z
  .object({ type: z.literal(SecurityAuditLogActorType.System) })
  .strict();

export const SecurityFindingAuditHumanActorSchema = z.discriminatedUnion('type', [
  SecurityFindingAuditCustomerActorSchema,
  SecurityFindingAuditAdminActorSchema,
]);

export const SecurityFindingAuditActorSchema = z.discriminatedUnion('type', [
  SecurityFindingAuditCustomerActorSchema,
  SecurityFindingAuditAdminActorSchema,
  SecurityFindingAuditSystemActorSchema,
]);

export type SecurityFindingAuditActor = z.infer<typeof SecurityFindingAuditActorSchema>;
export type SecurityFindingAuditHumanActor = z.infer<typeof SecurityFindingAuditHumanActorSchema>;

export const SECURITY_FINDING_AUDIT_SYSTEM_ACTOR = {
  type: SecurityAuditLogActorType.System,
} satisfies SecurityFindingAuditActor;

export function buildSecurityFindingAuditHumanActor(params: {
  id: string;
  email?: string | null;
  name?: string | null;
  isAdmin: boolean;
}): SecurityFindingAuditHumanActor {
  return SecurityFindingAuditHumanActorSchema.parse({
    type: params.isAdmin
      ? SecurityAuditLogActorType.KiloAdmin
      : SecurityAuditLogActorType.CustomerUser,
    id: params.id,
    email: params.email ?? null,
    name: params.name ?? null,
  });
}

type SanitizedJsonValue =
  | string
  | number
  | boolean
  | null
  | SanitizedJsonValue[]
  | { [key: string]: SanitizedJsonValue };

const SanitizedJsonValueSchema: z.ZodType<SanitizedJsonValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number().finite(),
    z.boolean(),
    z.null(),
    z.array(SanitizedJsonValueSchema),
    z.record(z.string(), SanitizedJsonValueSchema),
  ])
);

const SanitizedJsonObjectSchema = z
  .record(z.string(), SanitizedJsonValueSchema)
  .superRefine((value, ctx) => {
    validateSafeAuditJson(value, ctx);
  });

export const SecurityFindingAuditSnapshotSchema = z
  .object({
    finding_id: UuidSchema,
    source: NonEmptyStringSchema,
    source_id: NonEmptyStringSchema,
    repo_full_name: NonEmptyStringSchema,
    title: NonEmptyStringSchema,
    severity: SecuritySeveritySchema,
    status: NonEmptyStringSchema,
    package_name: NonEmptyStringSchema.optional(),
    package_ecosystem: NonEmptyStringSchema.optional(),
    manifest_path: NonEmptyStringSchema.optional(),
    patched_version: NonEmptyStringSchema.optional(),
    ghsa_id: NonEmptyStringSchema.optional(),
    cve_id: NonEmptyStringSchema.optional(),
    cwe_ids: z.array(NonEmptyStringSchema).optional(),
    cvss_score: z.union([z.string(), z.number().finite()]).optional(),
    dependabot_html_url: z.string().url().optional(),
    first_detected_at: IsoTimestampSchema,
    fixed_at: IsoTimestampSchema.nullable(),
    sla_due_at: IsoTimestampSchema.nullable(),
    canonical_finding_id: UuidSchema.optional(),
    remediation_attempt_id: UuidSchema.optional(),
    session_id: NonEmptyStringSchema.optional(),
    notification_id: UuidSchema.optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    validateSafeAuditJson(value, ctx);
  });

export type SecurityFindingAuditSnapshot = z.infer<typeof SecurityFindingAuditSnapshotSchema>;

export type SecurityFindingAuditSnapshotSource = {
  id: string;
  source: string;
  source_id: string;
  repo_full_name: string;
  title: string;
  severity: string;
  status: string;
  package_name?: string | null;
  package_ecosystem?: string | null;
  manifest_path?: string | null;
  patched_version?: string | null;
  ghsa_id?: string | null;
  cve_id?: string | null;
  cwe_ids?: string[] | null;
  cvss_score?: string | number | null;
  dependabot_html_url?: string | null;
  first_detected_at: string | Date;
  fixed_at: string | Date | null;
  sla_due_at: string | Date | null;
  session_id?: string | null;
};

export type SecurityFindingAuditSnapshotExtras = {
  canonical_finding_id?: string | null;
  remediation_attempt_id?: string | null;
  session_id?: string | null;
  notification_id?: string | null;
};

export type SecurityFindingAuditEventFinding = SecurityFindingAuditSnapshotSource & {
  owned_by_user_id: string | null;
  owned_by_organization_id: string | null;
};

export const SecurityFindingAuditEventSchema = z.object({
  owner: SecurityFindingAuditOwnerSchema,
  finding: z.object({
    id: UuidSchema,
    owned_by_user_id: z.string().min(1).nullable(),
    owned_by_organization_id: UuidSchema.nullable(),
  }),
  actor: SecurityFindingAuditActorSchema,
  action: ReportableSecurityFindingAuditActionSchema,
  occurredAt: IsoTimestampSchema,
  sourceOccurredAt: IsoTimestampSchema.nullable().optional(),
  eventKey: NonEmptyStringSchema,
  sourceContext: z.nativeEnum(SecurityFindingAuditSourceContext),
  snapshot: SecurityFindingAuditSnapshotSchema,
  beforeState: SanitizedJsonObjectSchema.optional(),
  afterState: SanitizedJsonObjectSchema.optional(),
  metadata: SanitizedJsonObjectSchema.optional(),
});

export type SecurityFindingAuditEventInput = {
  owner: SecurityFindingAuditOwner;
  finding: SecurityFindingAuditEventFinding;
  actor: SecurityFindingAuditActor;
  action: SecurityAuditLogAction;
  occurredAt: string | Date;
  sourceOccurredAt?: string | Date | null;
  eventKey: string;
  sourceContext: SecurityFindingAuditSourceContext;
  snapshot?: SecurityFindingAuditSnapshot;
  snapshotExtras?: SecurityFindingAuditSnapshotExtras;
  beforeState?: Record<string, SanitizedJsonValue>;
  afterState?: Record<string, SanitizedJsonValue>;
  metadata?: Record<string, SanitizedJsonValue>;
};

export type NewSecurityFindingAuditLogValues = typeof security_audit_log.$inferInsert;

type SecurityFindingAuditInsertReturning = {
  returning(selection: { id: typeof security_audit_log.id }): Promise<Array<{ id: string }>>;
};

type SecurityFindingAuditInsertConflict = {
  onConflictDoNothing(): SecurityFindingAuditInsertReturning;
};

type SecurityFindingAuditInsertValues = {
  values(values: NewSecurityFindingAuditLogValues): SecurityFindingAuditInsertConflict;
};

type SecurityFindingAuditBatchInsertValues = {
  values(values: NewSecurityFindingAuditLogValues[]): SecurityFindingAuditInsertConflict;
};

export type SecurityFindingAuditWriterDb = {
  insert(table: typeof security_audit_log): SecurityFindingAuditInsertValues;
};

export type SecurityFindingAuditBatchWriterDb = {
  insert(table: typeof security_audit_log): SecurityFindingAuditBatchInsertValues;
};

export function buildSecurityFindingAuditSnapshot(
  finding: SecurityFindingAuditSnapshotSource,
  extras: SecurityFindingAuditSnapshotExtras = {}
): SecurityFindingAuditSnapshot {
  const snapshot = {
    finding_id: finding.id,
    source: auditText(finding.source),
    source_id: auditText(finding.source_id),
    repo_full_name: auditText(finding.repo_full_name),
    title: auditText(finding.title),
    severity: finding.severity,
    status: auditText(finding.status),
    first_detected_at: normalizeAuditTimestamp(finding.first_detected_at),
    fixed_at: normalizeAuditTimestamp(finding.fixed_at) ?? null,
    sla_due_at: normalizeAuditTimestamp(finding.sla_due_at) ?? null,
    ...pickPresent({
      package_name: optionalAuditText(finding.package_name),
      package_ecosystem: optionalAuditText(finding.package_ecosystem),
      manifest_path: optionalAuditText(finding.manifest_path),
      patched_version: optionalAuditText(finding.patched_version),
      ghsa_id: optionalAuditText(finding.ghsa_id),
      cve_id: optionalAuditText(finding.cve_id),
      cwe_ids: finding.cwe_ids?.map(auditText),
      cvss_score: auditCvssScore(finding.cvss_score),
      dependabot_html_url: auditUrl(finding.dependabot_html_url),
      canonical_finding_id: extras.canonical_finding_id,
      remediation_attempt_id: extras.remediation_attempt_id,
      session_id: optionalAuditText(extras.session_id ?? finding.session_id),
      notification_id: extras.notification_id,
    }),
  };

  return SecurityFindingAuditSnapshotSchema.parse(snapshot);
}

export function buildSecurityFindingAuditLogValues(
  input: SecurityFindingAuditEventInput
): NewSecurityFindingAuditLogValues {
  const snapshot =
    input.snapshot ?? buildSecurityFindingAuditSnapshot(input.finding, input.snapshotExtras);
  const occurredAt = normalizeAuditTimestamp(input.occurredAt);
  if (!occurredAt) throw new Error('occurredAt is required');

  const sourceOccurredAt = normalizeAuditTimestamp(input.sourceOccurredAt);
  const parsed = SecurityFindingAuditEventSchema.parse({
    owner: input.owner,
    finding: {
      id: input.finding.id,
      owned_by_user_id: input.finding.owned_by_user_id,
      owned_by_organization_id: input.finding.owned_by_organization_id,
    },
    actor: input.actor,
    action: input.action,
    occurredAt,
    sourceOccurredAt,
    eventKey: input.eventKey,
    sourceContext: input.sourceContext,
    snapshot,
    beforeState: input.beforeState,
    afterState: input.afterState,
    metadata: input.metadata,
  });

  assertFindingOwnerMatchesEventOwner(parsed.owner, input.finding);
  if (parsed.snapshot.finding_id !== input.finding.id) {
    throw new Error('Security Finding audit snapshot finding_id must match finding_id');
  }

  const ownerColumns = getAuditOwnerColumns(parsed.owner);
  const humanActor = parsed.actor.type === SecurityAuditLogActorType.System ? null : parsed.actor;

  return {
    ...ownerColumns,
    actor_id: humanActor?.id ?? null,
    actor_email: humanActor?.email ?? null,
    actor_name: humanActor?.name ?? null,
    actor_type: parsed.actor.type,
    action: parsed.action,
    resource_type: 'security_finding',
    resource_id: input.finding.id,
    before_state: parsed.beforeState,
    after_state: parsed.afterState,
    metadata: parsed.metadata,
    finding_id: input.finding.id,
    occurred_at: parsed.occurredAt,
    source_occurred_at: parsed.sourceOccurredAt ?? null,
    event_key: parsed.eventKey,
    schema_version: SECURITY_FINDING_AUDIT_SCHEMA_VERSION,
    finding_snapshot: parsed.snapshot,
    source_context: parsed.sourceContext,
  };
}

export async function insertSecurityFindingAuditEvent(
  db: SecurityFindingAuditWriterDb,
  input: SecurityFindingAuditEventInput
): Promise<{ inserted: boolean; id: string | null }> {
  const values = buildSecurityFindingAuditLogValues(input);
  const inserted = await db
    .insert(security_audit_log)
    .values(values)
    .onConflictDoNothing()
    .returning({ id: security_audit_log.id });

  return { inserted: inserted.length > 0, id: inserted[0]?.id ?? null };
}

/**
 * Write several audit events in one statement. Callers batch a bounded slice of
 * findings so a bulk operation does not pay one round trip per row; every row is
 * still built by buildSecurityFindingAuditLogValues, so payloads are identical to
 * the single-event path. Duplicate event keys are skipped.
 */
export async function insertSecurityFindingAuditEvents(
  db: SecurityFindingAuditBatchWriterDb,
  inputs: readonly SecurityFindingAuditEventInput[]
): Promise<{ insertedCount: number }> {
  if (inputs.length === 0) return { insertedCount: 0 };

  const values = inputs.map(input => buildSecurityFindingAuditLogValues(input));
  const inserted = await db
    .insert(security_audit_log)
    .values(values)
    .onConflictDoNothing()
    .returning({ id: security_audit_log.id });

  return { insertedCount: inserted.length };
}

export function deriveSecurityFindingAuditEventKey(parts: readonly string[]): string {
  if (parts.length === 0) throw new Error('Security Finding audit event key requires parts');
  return [
    SECURITY_FINDING_AUDIT_EVENT_KEY_PREFIX,
    ...parts.map(part => encodeURIComponent(part)),
  ].join(':');
}

function assertFindingOwnerMatchesEventOwner(
  owner: SecurityFindingAuditOwner,
  finding: Pick<
    SecurityFindingAuditEventFinding,
    'owned_by_user_id' | 'owned_by_organization_id' | 'id'
  >
): void {
  if (owner.type === 'user') {
    if (finding.owned_by_user_id !== owner.userId || finding.owned_by_organization_id !== null) {
      throw new Error('Security Finding audit event owner does not match finding owner');
    }
    return;
  }

  if (
    finding.owned_by_organization_id !== owner.organizationId ||
    finding.owned_by_user_id !== null
  ) {
    throw new Error('Security Finding audit event owner does not match finding owner');
  }
}

function getAuditOwnerColumns(owner: SecurityFindingAuditOwner): {
  owned_by_user_id: string | null;
  owned_by_organization_id: string | null;
} {
  if (owner.type === 'user') {
    return { owned_by_user_id: owner.userId, owned_by_organization_id: null };
  }
  return { owned_by_user_id: null, owned_by_organization_id: owner.organizationId };
}

function normalizeAuditTimestamp(value: string | Date | null | undefined): string | undefined {
  if (value === null || value === undefined) return undefined;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) throw new Error(`Invalid audit timestamp: ${String(value)}`);
  return date.toISOString();
}

function pickPresent<T extends Record<string, unknown>>(values: T): Partial<T> {
  const entries = Object.entries(values).filter(([, value]) => {
    if (value === null || value === undefined) return false;
    if (Array.isArray(value) && value.length === 0) return false;
    return value !== '';
  });
  return Object.fromEntries(entries) as Partial<T>;
}

const DISALLOWED_AUDIT_JSON_KEY_PHRASES = [
  'actor',
  'recipient',
  'email',
  'prompt',
  'rawmarkdown',
  'raw_markdown',
  'transcript',
  'assistant',
  'provider_response',
  'authorization',
  'auth_header',
  'cookie',
  'token',
  'secret',
  'password',
  'credential',
  'headers',
  'raw_error',
  'passphrase',
  'api_key',
  'api_keys',
  'private_key',
  'private_keys',
  'access_key',
  'access_keys',
  'signing_key',
  'signing_keys',
  'encryption_key',
  'encryption_keys',
  'pat',
] as const;

const DISALLOWED_AUDIT_JSON_KEY_PATTERN = new RegExp(
  `(^|_)(${DISALLOWED_AUDIT_JSON_KEY_PHRASES.join('|')})(_|$)`,
  'i'
);

const DISALLOWED_AUDIT_JSON_KEY_TOKEN_PAIRS: Record<string, true> = {};
for (const phrase of DISALLOWED_AUDIT_JSON_KEY_PHRASES) {
  DISALLOWED_AUDIT_JSON_KEY_TOKEN_PAIRS[phrase.replace(/_/g, '')] = true;
}

// A key built only from these tokens carries no qualifier. A qualified name
// such as `dedupeKey` states what the key identifies and stays accepted.
const BARE_AUDIT_JSON_KEY_TOKENS: Record<string, true> = { key: true, keys: true };

function auditJsonKeyTokens(key: string): string[] {
  return key
    .replace(
      /([A-Z]+)(?=[A-Z][a-z])|([a-z0-9])(?=[A-Z])|([A-Za-z])(?=[0-9])|([0-9])(?=[A-Za-z])/g,
      '$1$2$3$4 '
    )
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map(token => token.toLowerCase());
}

export function isDisallowedAuditJsonKey(key: string): boolean {
  if (DISALLOWED_AUDIT_JSON_KEY_PATTERN.test(key)) return true;

  // A digit run is not a qualifier: `key2` stays a bare name, and `api2Key`
  // still states the same thing as `apiKey`. Strip digit runs once, then read
  // both rules from the remaining words.
  const tokens = auditJsonKeyTokens(key).filter(token => !/^[0-9]+$/.test(token));
  if (tokens.length > 0 && tokens.every(token => BARE_AUDIT_JSON_KEY_TOKENS[token] === true)) {
    return true;
  }
  for (let index = 0; index < tokens.length; index += 1) {
    const single = DISALLOWED_AUDIT_JSON_KEY_TOKEN_PAIRS[tokens[index]] === true;
    const pair =
      index + 1 < tokens.length &&
      DISALLOWED_AUDIT_JSON_KEY_TOKEN_PAIRS[tokens[index] + tokens[index + 1]] === true;
    if (single || pair) return true;
  }
  return false;
}

const EMAIL_VALUE_PATTERN = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i;
const EMAIL_VALUE_REPLACEMENT_PATTERN = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;

function auditText(value: string): string {
  return value.replace(EMAIL_VALUE_REPLACEMENT_PATTERN, '[redacted-email]');
}

function optionalAuditText(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  return auditText(value);
}

function auditCvssScore(value: string | number | null | undefined): string | number | undefined {
  if (value === null || value === undefined || value === '') return undefined;
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  return auditText(value);
}

function auditUrl(value: string | null | undefined): string | undefined {
  if (!value || EMAIL_VALUE_PATTERN.test(value)) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;
    return url.toString();
  } catch {
    return undefined;
  }
}

function validateSafeAuditJson(
  value: unknown,
  ctx: z.RefinementCtx,
  path: (string | number)[] = []
) {
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      validateSafeAuditJson(item, ctx, [...path, index]);
    }
    return;
  }

  if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      const childPath = [...path, key];
      if (isDisallowedAuditJsonKey(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Audit JSON field is not allowed: ${childPath.join('.')}`,
          path: childPath,
        });
      }
      validateSafeAuditJson(child, ctx, childPath);
    }
    return;
  }

  if (typeof value === 'string' && EMAIL_VALUE_PATTERN.test(value)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `Audit JSON value appears to contain an email address: ${path.join('.')}`,
      path,
    });
  }
}

export type SecurityFindingAuditLogEntry = SecurityAuditLogEntry;
