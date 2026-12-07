import { z } from 'zod';
import { SourceVersionSchema, SsoDomainSchema, SsoOrganizationSyncRequestSchema } from './subjects';

export const UTS_ORGANIZATION_AUTHORITY_HOLD_PATH = '/internal/authority/organization-hold';

const Digest = z.string().regex(/^[0-9a-f]{64}$/);
const Reference = {
  intent_id: z.uuid(),
  app_organization_id: z.uuid(),
};
export const OrganizationAuthorityEffectSchema = z.discriminatedUnion('kind', [
  SsoOrganizationSyncRequestSchema.omit({
    operation_id: true,
    source_version: true,
    app_organization_id: true,
  }).extend({ kind: z.literal('sync') }),
  z.strictObject({
    kind: z.literal('bootstrap'),
    actor: SsoOrganizationSyncRequestSchema.shape.actor,
  }),
]);
export type OrganizationAuthorityEffect = z.infer<typeof OrganizationAuthorityEffectSchema>;

export const OrganizationAuthorityHoldRequestSchema = z.discriminatedUnion('action', [
  z
    .strictObject({
      ...Reference,
      action: z.literal('prepare'),
      predecessor_version: SourceVersionSchema.max(Number.MAX_SAFE_INTEGER - 1),
      mutation_digest: Digest,
      domains: z
        .array(SsoDomainSchema)
        .max(100)
        .refine(domains => new Set(domains).size === domains.length),
      effect: OrganizationAuthorityEffectSchema,
    })
    .refine(
      request =>
        request.effect.kind === 'bootstrap' ||
        request.effect.verified_domains.every(domain => request.domains.includes(domain))
    ),
  z.strictObject({ ...Reference, action: z.literal('status') }),
  z.strictObject({ ...Reference, action: z.literal('abort'), batch_digest: Digest }),
  z.strictObject({
    ...Reference,
    action: z.literal('commit'),
    batch_digest: Digest,
  }),
]);
export type OrganizationAuthorityHoldRequest = z.infer<
  typeof OrganizationAuthorityHoldRequestSchema
>;

export const OrganizationAuthorityHoldAnswerSchema = z.union([
  z.strictObject({
    ...Reference,
    outcome: z.enum(['prepared', 'committed', 'aborted']),
    batch_digest: Digest,
  }),
  z.strictObject({
    outcome: z.literal('refused'),
    error: z.enum([
      'heartbeat_stale',
      'intent_conflict',
      'version_conflict',
      'scope_conflict',
      'domain_conflict',
      'intent_unknown',
      'already_resolved',
      'effect_mismatch',
      'policy_conflict',
    ]),
  }),
]);
export type OrganizationAuthorityHoldAnswer = z.infer<typeof OrganizationAuthorityHoldAnswerSchema>;

export const OrganizationAuthorityHoldCancelRequestSchema = z.strictObject({
  ...Reference,
  action: z.literal('cancel'),
});
export type OrganizationAuthorityHoldCancelRequest = z.infer<
  typeof OrganizationAuthorityHoldCancelRequestSchema
>;

export const OrganizationAuthorityHoldCancelAnswerSchema = z.union([
  z.strictObject({ ...Reference, outcome: z.literal('canceled') }),
  OrganizationAuthorityHoldAnswerSchema,
]);
export type OrganizationAuthorityHoldCancelAnswer = z.infer<
  typeof OrganizationAuthorityHoldCancelAnswerSchema
>;
