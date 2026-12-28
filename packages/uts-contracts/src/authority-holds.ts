import { z } from 'zod';
import {
  CredentialRemovalRequestSchema,
  CredentialResetRequestSchema,
  EmailSyncRequestSchema,
  MembershipRemovedRequestSchema,
  SourceVersionSchema,
  SubjectOperationRequestSchema,
  SubjectOperationSchema,
  SubjectSchema,
  UTS_AUTHORITY_KIND_CREDENTIAL_REMOVAL,
  UTS_AUTHORITY_KIND_CREDENTIAL_RESET,
  UTS_AUTHORITY_KIND_EMAIL,
  UTS_AUTHORITY_KIND_MEMBERSHIP_REMOVED,
  UTS_AUTHORITY_KIND_WORKOS_RELINK,
  UTS_AUTHORITY_KINDS,
  UTS_REFUSAL_CREDENTIAL_RECOVERY_REQUIRED,
  UTS_SUBJECT_OPERATION_KINDS,
  WorkosRelinkRequestSchema,
  reasonAllowed,
} from './subjects';

/** Every kind a prepared authority hold can apply: subject operations and authority syncs. */
export const UTS_AUTHORITY_HOLD_EFFECT_KINDS = [
  ...UTS_SUBJECT_OPERATION_KINDS,
  ...UTS_AUTHORITY_KINDS,
] as const;
export type AuthorityHoldEffectKind = (typeof UTS_AUTHORITY_HOLD_EFFECT_KINDS)[number];

export const UTS_AUTHORITY_HOLD_PATH_PREFIX = '/internal/authority/hold/';
export const AuthorityHoldActionSchema = z.enum(['prepare', 'status', 'commit', 'abort']);
export type AuthorityHoldAction = z.infer<typeof AuthorityHoldActionSchema>;
export const AUTHORITY_HOLD_CHUNK_SIZE = 64;
export const AUTHORITY_HOLD_MAX_EFFECTS = 4096;

const AppSubject = SubjectSchema.refine(subject => !subject.startsWith('uts_'));
const Digest = z.string().regex(/^[0-9a-f]{64}$/);
const Effect = z.union([
  z
    .strictObject({ kind: SubjectOperationSchema, body: SubjectOperationRequestSchema })
    .refine(effect => reasonAllowed(effect.kind, effect.body.reason)),
  z.strictObject({ kind: z.literal(UTS_AUTHORITY_KIND_EMAIL), body: EmailSyncRequestSchema }),
  z.strictObject({
    kind: z.literal(UTS_AUTHORITY_KIND_CREDENTIAL_REMOVAL),
    body: CredentialRemovalRequestSchema,
  }),
  z.strictObject({
    kind: z.literal(UTS_AUTHORITY_KIND_CREDENTIAL_RESET),
    body: CredentialResetRequestSchema,
  }),
  z.strictObject({
    kind: z.literal(UTS_AUTHORITY_KIND_WORKOS_RELINK),
    body: WorkosRelinkRequestSchema,
  }),
  z.strictObject({
    kind: z.literal(UTS_AUTHORITY_KIND_MEMBERSHIP_REMOVED),
    body: MembershipRemovedRequestSchema,
  }),
]);

/** Ordered effects with the exact subjects and versions Web reserved before its mutation. */
export const AuthorityHoldPrepareSchema = z
  .strictObject({
    intent_id: z.uuid(),
    subject: AppSubject,
    predecessor_version: SourceVersionSchema,
    mutation_digest: Digest,
    effects: z.array(Effect).min(1).max(AUTHORITY_HOLD_CHUNK_SIZE),
  })
  .refine(
    request =>
      new Set(request.effects.map(effect => effect.body.operation_id)).size ===
        request.effects.length &&
      request.effects.every(
        (effect, index) =>
          effect.body.subject === request.subject &&
          effect.body.operation_id === effect.body.operation_id.toLowerCase() &&
          effect.body.source_version === request.predecessor_version + index + 1
      ),
    'each effect names this subject, its own operation id, and the next ordered version'
  );
export type AuthorityHoldPrepare = z.infer<typeof AuthorityHoldPrepareSchema>;

/** Status and terminal actions must name the exact prepared intent, never just a subject. */
export const AuthorityHoldReferenceSchema = z.strictObject({
  intent_id: z.uuid(),
  subject: AppSubject,
  batch_digest: Digest,
});
export type AuthorityHoldReference = z.infer<typeof AuthorityHoldReferenceSchema>;

export const AuthorityHoldStateSchema = z.strictObject({
  outcome: z.enum(['prepared', 'committed', 'aborted']),
  intent_id: z.uuid(),
  batch_digest: AuthorityHoldReferenceSchema.shape.batch_digest,
  applied_count: z.number().int().min(0).max(AUTHORITY_HOLD_MAX_EFFECTS),
});
export const AuthorityHoldRefusalSchema = z.strictObject({
  outcome: z.literal('refused'),
  error: z.enum([
    'heartbeat_stale',
    'intent_conflict',
    'version_conflict',
    'intent_unknown',
    'effects_pending',
    'effects_started',
    'already_resolved',
    UTS_REFUSAL_CREDENTIAL_RECOVERY_REQUIRED,
  ]),
});
export const AuthorityHoldAnswerSchema = z.union([
  AuthorityHoldStateSchema,
  AuthorityHoldRefusalSchema,
]);
export type AuthorityHoldAnswer = z.infer<typeof AuthorityHoldAnswerSchema>;

export const AuthorityHoldCancelRequestSchema = AuthorityHoldReferenceSchema.omit({
  batch_digest: true,
});
export type AuthorityHoldCancelRequest = z.infer<typeof AuthorityHoldCancelRequestSchema>;

export const AuthorityHoldCancelAnswerSchema = z.union([
  AuthorityHoldCancelRequestSchema.extend({ outcome: z.literal('canceled') }),
  AuthorityHoldStateSchema.extend({ subject: AppSubject }),
  AuthorityHoldRefusalSchema,
]);
export type AuthorityHoldCancelAnswer = z.infer<typeof AuthorityHoldCancelAnswerSchema>;
