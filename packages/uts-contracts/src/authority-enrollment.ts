import { z } from 'zod';
import {
  AccountImportRequestSchema,
  type AccountImportRequest,
  OrgRoleSchema,
  SourceVersionSchema,
  SsoDomainSchema,
  SubjectSchema,
  UTS_AUTHORITY_PATH_PREFIX,
} from './subjects';

export const UTS_AUTHORITY_ENROLLMENT_PATH = `${UTS_AUTHORITY_PATH_PREFIX}enrollment/checkpoint`;
export const UTS_AUTHORITY_BOOTSTRAP_PATH = `${UTS_AUTHORITY_PATH_PREFIX}enrollment/bootstrap`;
export const UTS_AUTHORITY_BOOTSTRAP_SCOPE = 'uts:authority.bootstrap';
export const UTS_AUTHORITY_ENROLLMENT_MAX_AGE_MS = 15_000;
export const AuthorityEnrollmentSubjectSchema = SubjectSchema.refine(
  subject => !subject.startsWith('uts_') && !subject.includes('\0')
);
const Digest = z.string().regex(/^[a-f0-9]{64}$/);

/**
 * The same strict shape is the request's expected authority and the receiver's confirmed answer.
 * Digests use lower-case hex SHA-256 of compact JSON. Membership hashes [[orgId, role], ...].
 * Policy hashes [primaryMailboxDomain, [[orgId, version, workosOrgId, enforcement,
 * activeConnectionIds, verifiedDomains], ...]]. Sort tuples by canonical UUID and the nested
 * lists by JS string order. The domain comes from the authoritative lower-case primary mailbox.
 * A receipt is a point-in-time read, not a lease. The operator measures age from before sending
 * through its locked recheck of the cohort, versions, subject and organization work, and the
 * mailbox domain's authority fence.
 */
export const AuthorityEnrollmentCheckpointSchema = z.strictObject({
  epoch: z.uuid(),
  subject: AuthorityEnrollmentSubjectSchema,
  sourceVersion: SourceVersionSchema,
  membershipDigest: Digest,
  policyDigest: Digest,
});
export type AuthorityEnrollmentCheckpoint = z.infer<typeof AuthorityEnrollmentCheckpointSchema>;

export const AuthorityEnrollmentCohortSchema = z.strictObject({
  epoch: AuthorityEnrollmentCheckpointSchema.shape.epoch,
  subjects: z
    .array(AuthorityEnrollmentSubjectSchema)
    .min(1)
    .max(64)
    .refine(subjects => new Set(subjects).size === subjects.length),
});

const OrgId = z.uuid().refine(id => id === id.toLowerCase());
const WorkosId = z.string().min(1).max(255);
function strictlyIncreasing<T>(values: readonly T[], key: (value: T) => string) {
  let previous: string | undefined;
  for (const value of values) {
    const id = key(value);
    if (previous !== undefined && previous >= id) return false;
    previous = id;
  }
  return true;
}

export const AuthorityMembershipsSchema = z
  .array(z.tuple([OrgId, OrgRoleSchema]))
  .max(64)
  .refine(memberships => strictlyIncreasing(memberships, ([org]) => org));
export const AuthorityPoliciesSchema = z
  .array(
    z.tuple([
      OrgId,
      SourceVersionSchema,
      WorkosId.nullable(),
      z.enum(['off', 'optional', 'required']),
      z
        .array(WorkosId)
        .max(16)
        .refine(ids => strictlyIncreasing(ids, id => id)),
      z
        .array(SsoDomainSchema)
        .max(100)
        .refine(domains => strictlyIncreasing(domains, domain => domain)),
    ])
  )
  .max(64)
  .refine(policies => strictlyIncreasing(policies, ([org]) => org));

const bootstrapReference = AuthorityEnrollmentCheckpointSchema.extend({
  environment: z.enum(['production', 'staging']),
  requestId: z.uuid(),
  issuedAt: z
    .number()
    .int()
    .min(0)
    .max(Number.MAX_SAFE_INTEGER - UTS_AUTHORITY_ENROLLMENT_MAX_AGE_MS),
});

export const AuthorityBootstrapRequestSchema = bootstrapReference.extend({
  mailboxDomain: SsoDomainSchema,
  memberships: AuthorityMembershipsSchema,
  policies: AuthorityPoliciesSchema,
});
export type AuthorityBootstrapRequest = z.infer<typeof AuthorityBootstrapRequestSchema>;

export const AuthorityBootstrapReceiptSchema = bootstrapReference.extend({
  kind: z.literal('web_authority_bootstrap_v1'),
  expiresAt: bootstrapReference.shape.issuedAt,
  receiptDigest: Digest,
});
export type AuthorityBootstrapReceipt = z.infer<typeof AuthorityBootstrapReceiptSchema>;

export async function authorityEvidenceDigest(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  let hex = '';
  for (const byte of hash) hex += byte.toString(16).padStart(2, '0');
  return hex;
}

export function bootstrapReceiptDigest(receipt: Omit<AuthorityBootstrapReceipt, 'receiptDigest'>) {
  return authorityEvidenceDigest([
    receipt.kind,
    receipt.environment,
    receipt.epoch,
    receipt.subject,
    receipt.sourceVersion,
    receipt.membershipDigest,
    receipt.policyDigest,
    receipt.requestId,
    receipt.issuedAt,
    receipt.expiresAt,
  ]);
}

/** Negative responses intentionally do not distinguish absent, stale or held authority. */
export const AuthorityEnrollmentRefusalSchema = z.strictObject({
  error: z.literal('checkpoint_not_attested'),
});
export type AuthorityEnrollmentRefusal = z.infer<typeof AuthorityEnrollmentRefusalSchema>;

export const UTS_AUTHORITY_IMPORT_ADMISSION_PATH = `${UTS_AUTHORITY_PATH_PREFIX}enrollment/import-admission`;
export const UTS_AUTHORITY_IMPORT_FINALIZATION_PATH = `${UTS_AUTHORITY_PATH_PREFIX}enrollment/import-finalization`;
export const UTS_AUTHORITY_IMPORT_RECEIPT_PATH = `${UTS_AUTHORITY_PATH_PREFIX}enrollment/import-receipt`;
export const AuthorityImportReceiptRequestSchema = z.strictObject({
  subject: AuthorityEnrollmentSubjectSchema,
});
export const AuthorityImportReceiptSchema = z.strictObject({
  subject: AuthorityEnrollmentSubjectSchema,
  epoch: z.uuid(),
  sourceVersion: SourceVersionSchema,
  snapshotDigest: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .nullable(),
  applied: z.boolean(),
});
export type AuthorityImportReceipt = z.infer<typeof AuthorityImportReceiptSchema>;

export const AuthorityImportReceiptAnswerSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('present'), receipt: AuthorityImportReceiptSchema }),
  z.strictObject({ kind: z.literal('absent') }),
]);
export type AuthorityImportReceiptAnswer = z.infer<typeof AuthorityImportReceiptAnswerSchema>;

const ImportAdmissionReference = z.strictObject({
  epoch: z.uuid(),
  subject: AuthorityEnrollmentSubjectSchema,
  sourceVersion: SourceVersionSchema,
  snapshotDigest: Digest,
});
export const AuthorityImportAdmissionRequestSchema = z
  .strictObject({
    admissions: z.array(ImportAdmissionReference).min(1).max(50),
  })
  .refine(
    ({ admissions }) => new Set(admissions.map(({ subject }) => subject)).size === admissions.length
  );
export const AuthorityImportAdmissionAnswerSchema = z.strictObject({
  results: z
    .array(ImportAdmissionReference.extend({ outcome: z.enum(['admitted', 'refused']) }))
    .min(1)
    .max(50),
});
export const AuthorityImportFinalizationSchema = AuthorityBootstrapReceiptSchema.pick({
  epoch: true,
  subject: true,
  sourceVersion: true,
  requestId: true,
  receiptDigest: true,
});
export const AccountImportEnrollmentSchema = ImportAdmissionReference.pick({
  epoch: true,
  snapshotDigest: true,
});
export type AccountImportEnrollment = z.infer<typeof AccountImportEnrollmentSchema>;
export const EnrolledAccountImportRequestSchema = AccountImportRequestSchema.safeExtend({
  enrollment: AccountImportEnrollmentSchema.optional(),
});

export function accountImportSnapshotDigest(request: AccountImportRequest): Promise<string> {
  const snapshot = AccountImportRequestSchema.parse(request);
  snapshot.verified_identities.sort((a, b) => {
    if (a.provider !== b.provider) return a.provider < b.provider ? -1 : 1;
    return a.provider_subject < b.provider_subject
      ? -1
      : Number(a.provider_subject > b.provider_subject);
  });
  snapshot.passkeys.sort((a, b) =>
    a.credential_id < b.credential_id ? -1 : Number(a.credential_id > b.credential_id)
  );
  return authorityEvidenceDigest(snapshot);
}
