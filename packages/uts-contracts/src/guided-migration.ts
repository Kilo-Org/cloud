import { z } from 'zod';
import { AccountImportRequestSchema, SsoAuthoritySchema, SubjectSchema } from './subjects';

export const UTS_GUIDED_START_PATH = '/internal/accounts/guided/start';
export const UTS_GUIDED_CLAIM_PATH = '/internal/accounts/guided/claim';
export const UTS_GUIDED_RESUME_PREPARE_PATH = '/internal/accounts/guided/resume';
export const UTS_GUIDED_LAUNCH_PATH = '/signin/guided/start';
export const UTS_GUIDED_PREVIOUS_PATH = '/signin/guided/previous';
export const UTS_GUIDED_RESUME_PATH = '/signin/guided/resume';
export const UTS_GUIDED_WEB_PATH = '/users/move-account';
export const UTS_GUIDED_WEB_RETURN_PATH = '/users/move-account/return';
export const UTS_GUIDED_START_SCOPE = 'uts:accounts.guided.start';
export const UTS_GUIDED_CLAIM_SCOPE = 'uts:accounts.guided.claim';
export const UTS_GUIDED_RESUME_SCOPE = 'uts:accounts.guided.resume';

export const UtsGuidedProviderSchema = z.enum([
  'anaconda',
  'anthropic',
  'apple',
  'gitlab',
  'linkedin',
  'openai',
  'workos',
]);
export type UtsGuidedProvider = z.infer<typeof UtsGuidedProviderSchema>;

const CredentialSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const IntentSchema = z.strictObject({ intent_id: z.uuid() });
export const GuidedClaimRequestSchema = IntentSchema.extend({ completion_token: CredentialSchema });
const GuidedSsoAuthoritySchema = SsoAuthoritySchema.pick({
  app_organization_id: true,
  workos_organization_id: true,
});
export type GuidedSsoAuthority = z.infer<typeof GuidedSsoAuthoritySchema>;

const LegacyProviderSubjectSchema = z.string().min(1).max(512);
export const GuidedImportBindingSchema = z.strictObject({
  app_user_id: AccountImportRequestSchema.shape.app_user_id,
  web_flow_id: z.uuid(),
  legacy_provider_subject: LegacyProviderSubjectSchema,
});
export type GuidedImportBinding = z.infer<typeof GuidedImportBindingSchema>;

export const GuidedStartRequestSchema = z.discriminatedUnion('provider', [
  IntentSchema.extend({
    provider: UtsGuidedProviderSchema.exclude(['workos']),
    flow_id: z.uuid().optional(),
    import_binding: GuidedImportBindingSchema.optional(),
    expires_at: z.iso.datetime({ precision: 3 }),
  }),
  IntentSchema.extend({
    provider: z.literal('workos'),
    flow_id: z.uuid().optional(),
    expires_at: z.iso.datetime({ precision: 3 }),
    import_binding: GuidedImportBindingSchema.optional(),
    sso_authority: GuidedSsoAuthoritySchema,
  }),
]);

export const GuidedResumeFormSchema = IntentSchema.extend({
  flow_id: z.uuid(),
  resume_token: CredentialSchema,
});

export const GuidedResumePrepareRequestSchema = GuidedResumeFormSchema.extend({
  app_user_id: SubjectSchema,
  kind: z.enum(['provider', 'mailbox']),
});
export type GuidedResumePrepareRequest = z.infer<typeof GuidedResumePrepareRequestSchema>;

export const GuidedResumePrepareAnswerSchema = z.strictObject({
  status: z.enum(['prepared', 'denied', 'unavailable']),
  /**
   * The `state` of the `kilo-web` authorization this guided continuation will resume, present
   * only when the move interrupted the Web app's own sign-in. The Web app uses it to carry that
   * one pending sign-in across the generation its previous-method proof published.
   */
  web_authorization_state: CredentialSchema.optional(),
});

export const GuidedLaunchFormSchema = z.strictObject({
  launch_token: CredentialSchema,
  flow_id: z.uuid().optional(),
});

const RegistrationSchema = z.string().min(1).max(512);

export const GuidedImportEvidenceSchema = z.strictObject({
  web_flow_id: z.uuid(),
  attempts: z
    .array(
      IntentSchema.extend({
        provider: UtsGuidedProviderSchema,
        legacy_provider_subject: LegacyProviderSubjectSchema,
        registration: RegistrationSchema,
        issuer: z.url(),
      })
    )
    .min(1)
    .max(32),
});
export type GuidedImportEvidence = z.infer<typeof GuidedImportEvidenceSchema>;

export const GuidedAccountImportRequestSchema = AccountImportRequestSchema.safeExtend({
  guided_import: GuidedImportEvidenceSchema,
});
export type GuidedAccountImportRequest = z.infer<typeof GuidedAccountImportRequestSchema>;

export const GuidedStartAnswerSchema = z.strictObject({
  launch_url: z.url(),
  launch_token: CredentialSchema,
  registration: RegistrationSchema,
  workos_connection_id: SsoAuthoritySchema.shape.workos_connection_id.optional(),
});

export const GuidedObservationSchema = z.strictObject({
  provider: UtsGuidedProviderSchema,
  subject: z.string().min(1).max(512),
  registration: RegistrationSchema,
  issuer: z.url(),
  verified_email: z.string().max(320).nullable(),
  workos_connection_id: SsoAuthoritySchema.shape.workos_connection_id.optional(),
  workos_organization_id: GuidedSsoAuthoritySchema.shape.workos_organization_id.optional(),
  observed_at: z.iso.datetime({ precision: 3 }),
});
export type GuidedObservation = z.infer<typeof GuidedObservationSchema>;

export const GuidedClaimAnswerSchema = z.discriminatedUnion('status', [
  GuidedObservationSchema.extend({ status: z.literal('verified') }),
  z.strictObject({ status: z.enum(['denied', 'invalid_receipt', 'pending', 'unavailable']) }),
]);
export type GuidedClaimAnswer = z.infer<typeof GuidedClaimAnswerSchema>;
