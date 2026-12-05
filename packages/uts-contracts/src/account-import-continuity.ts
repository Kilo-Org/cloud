import { z } from 'zod';

export const UTS_ACCOUNT_IMPORT_CONTINUITY_PATH = '/internal/accounts/import-continuity';

export const ImportContinuityProviderSchema = z.enum([
  'apple',
  'anthropic',
  'openai',
  'anaconda',
  'gitlab',
  'linkedin',
]);
export type ImportContinuityProvider = z.infer<typeof ImportContinuityProviderSchema>;

const RegistrationSchema = z.strictObject({
  issuer: z.url({ protocol: /^https$/ }).max(512),
  clientId: z.string().min(1).max(512),
  teamId: z.string().min(1).max(512).nullable(),
});
export type ImportRegistration = z.infer<typeof RegistrationSchema>;

export const ImportRegistrationVersionSchema = z.string().regex(/^sha256:[0-9a-f]{64}$/);

export const ImportContinuityAttestationSchema = z.strictObject({
  sourceEnvironment: z.literal('production'),
  basis: z.enum(['same_registration', 'public_oidc_subject', 'gitlab_rest_id_equals_oidc_sub']),
  legacy: RegistrationSchema,
  uts: RegistrationSchema,
  utsRegistrationVersion: ImportRegistrationVersionSchema,
  // Reference to the approved owned-account evidence for this exact pair, not a subject or token.
  evidence: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/),
});
export type ImportContinuityAttestation = z.infer<typeof ImportContinuityAttestationSchema>;

const RegistrationResultSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('attested'), pair: ImportContinuityAttestationSchema }),
  z.strictObject({ status: z.enum(['unattested', 'invalid', 'unavailable', 'mismatch']) }),
]);
export const AccountImportContinuitySchema = z.partialRecord(
  ImportContinuityProviderSchema,
  RegistrationResultSchema
);
export type AccountImportContinuity = z.infer<typeof AccountImportContinuitySchema>;

export type AccountImportContinuityRead =
  | { status: 'read'; registrations: AccountImportContinuity }
  | { status: 'unavailable'; retryAfterMs: number }
  | { status: 'invalid' }
  // The caller's deadline ended the readback; the receiver was never answered.
  | { status: 'budget_exhausted' };

export function sameImportRegistration(a: ImportRegistration, b: ImportRegistration): boolean {
  return a.issuer === b.issuer && a.clientId === b.clientId && a.teamId === b.teamId;
}

export function importContinuityProvider(provider: string): ImportContinuityProvider | undefined {
  return ImportContinuityProviderSchema.safeParse(provider).data;
}

export function isGitLabRestSubject(subject: string): boolean {
  return /^[1-9][0-9]*$/.test(subject);
}
