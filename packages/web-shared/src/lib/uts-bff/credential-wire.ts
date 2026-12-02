import { CreatedPatSchema, UTS_CREDENTIAL_MAX_LIFETIME_DAYS } from '@kilocode/uts-contracts';
import { z } from 'zod';

export const CREDENTIAL_SESSION_HEADER = 'x-kilo-credential-session';

export const CreateCredentialSchema = z.strictObject({
  name: z.string().trim().min(1).max(100),
  expires_in_days: z.int().min(1).max(UTS_CREDENTIAL_MAX_LIFETIME_DAYS).optional(),
});

export const CredentialSecretSchema = z.strictObject({ token: CreatedPatSchema.shape.token });

export const CredentialRowSchema = CreatedPatSchema.pick({
  id: true,
  name: true,
  scope: true,
  org: true,
  last_four: true,
  expires_at: true,
}).extend({
  stops_at: z.iso.datetime({ offset: true }).optional(),
  last_used_at: z.iso.datetime({ offset: true }).nullable(),
});

export const CredentialListSchema = z.strictObject({ keys: z.array(CredentialRowSchema) });
export type CredentialRow = z.infer<typeof CredentialRowSchema>;

export const CredentialErrorSchema = z.strictObject({
  error: z.enum(['uts_session_stale', 'insufficient_user_authentication']),
});
