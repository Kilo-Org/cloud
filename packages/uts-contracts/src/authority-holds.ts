import { z } from 'zod';
import {
  CredentialRemovalRequestSchema,
  EmailSyncRequestSchema,
  MembershipSyncRequestSchema,
  SourceVersionSchema,
  SubjectOperationRequestSchema,
  SubjectOperationSchema,
  SubjectSchema,
  reasonAllowed,
} from './subjects';

export const UTS_AUTHORITY_HOLD_PATH_PREFIX = '/internal/authority/hold/';
export const AuthorityHoldActionSchema = z.enum(['prepare', 'status', 'commit', 'abort']);
export type AuthorityHoldAction = z.infer<typeof AuthorityHoldActionSchema>;
export const AUTHORITY_HOLD_CHUNK_SIZE = 64;
export const AUTHORITY_HOLD_MAX_EFFECTS = 4096;
export const AUTHORITY_HOLD_CHUNK_MAX_BYTES = 131_072;

const AppSubject = SubjectSchema.refine(subject => !subject.startsWith('uts_'));
const Digest = z.string().regex(/^[0-9a-f]{64}$/);
const Effect = z.union([
  z
    .strictObject({ kind: SubjectOperationSchema, body: SubjectOperationRequestSchema })
    .refine(effect => reasonAllowed(effect.kind, effect.body.reason)),
  z.strictObject({ kind: z.literal('email'), body: EmailSyncRequestSchema }),
  z.strictObject({ kind: z.literal('membership'), body: MembershipSyncRequestSchema }),
  z.strictObject({ kind: z.literal('credential-removal'), body: CredentialRemovalRequestSchema }),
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
          (effect.kind !== 'membership' ||
            effect.body.app_organization_id === effect.body.app_organization_id.toLowerCase()) &&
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
    'membership_not_ready',
    'intent_unknown',
    'effects_pending',
    'effects_started',
    'already_resolved',
    'credential_recovery_required',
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

const MembershipRevocations = z
  .array(
    z.strictObject({
      kind: z.literal('membership'),
      body: MembershipSyncRequestSchema.extend({ role: z.null() }),
    })
  )
  .max(AUTHORITY_HOLD_CHUNK_SIZE);

function membershipRevocations(text: string) {
  try {
    return MembershipRevocations.safeParse(JSON.parse(text)).data;
  } catch {
    return undefined;
  }
}

export const AuthorityHoldChunkRequestSchema = AuthorityHoldCancelRequestSchema.extend({
  predecessor_version: SourceVersionSchema,
  mutation_digest: Digest,
  offset: z
    .number()
    .int()
    .nonnegative()
    .max(AUTHORITY_HOLD_MAX_EFFECTS - 1),
  total_effects: z
    .number()
    .int()
    .min(AUTHORITY_HOLD_CHUNK_SIZE + 1)
    .max(AUTHORITY_HOLD_MAX_EFFECTS),
  plan_digest: Digest,
  effects_json: z.string().max(AUTHORITY_HOLD_CHUNK_MAX_BYTES),
}).refine(request => {
  const { offset, total_effects: total, predecessor_version: predecessor } = request;
  if (
    offset >= total ||
    offset % AUTHORITY_HOLD_CHUNK_SIZE !== 0 ||
    predecessor > Number.MAX_SAFE_INTEGER - total
  )
    return false;
  const effects = membershipRevocations(request.effects_json);
  return (
    effects !== undefined &&
    effects.length === Math.min(AUTHORITY_HOLD_CHUNK_SIZE, total - offset) &&
    effects.every(
      ({ body }, index) =>
        body.subject === request.subject &&
        body.operation_id === body.operation_id.toLowerCase() &&
        body.app_organization_id === body.app_organization_id.toLowerCase() &&
        body.source_version === predecessor + offset + index + 1
    )
  );
});
export type AuthorityHoldChunkRequest = z.infer<typeof AuthorityHoldChunkRequestSchema>;

export const AuthorityHoldChunkAnswerSchema = z.union([
  AuthorityHoldCancelRequestSchema.extend({
    outcome: z.literal('staged'),
    plan_digest: Digest,
    next_offset: z
      .number()
      .int()
      .min(AUTHORITY_HOLD_CHUNK_SIZE)
      .max(AUTHORITY_HOLD_MAX_EFFECTS - 1),
  }),
  AuthorityHoldAnswerSchema,
]);
export type AuthorityHoldChunkAnswer = z.infer<typeof AuthorityHoldChunkAnswerSchema>;

export async function authorityHoldPlanDigest(parts: readonly string[]): Promise<string> {
  const bytes = new TextEncoder().encode(parts.join('\n'));
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  let hex = '';
  for (const byte of hash) hex += byte.toString(16).padStart(2, '0');
  return hex;
}
