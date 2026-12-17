import {
  CreatedPatSchema,
  KILO_GATEWAY_INFERENCE_SCOPE,
  SANDBOX_V1_SCOPES,
  UTS_CREDENTIAL_MAX_LIFETIME_DAYS,
} from '@kilocode/uts-contracts';
import { z } from 'zod';

export const CREDENTIAL_SESSION_HEADER = 'x-kilo-credential-session';

/**
 * The one scope a personal access token may carry from this page. Inference is the default, and
 * the three `/v1` Sandbox capabilities are requested explicitly; the server still gates each
 * sandbox scope on its own rollout allowlist before it calls UTS.
 */
export const CREDENTIAL_SCOPE_OPTIONS = [
  KILO_GATEWAY_INFERENCE_SCOPE,
  SANDBOX_V1_SCOPES.read,
  SANDBOX_V1_SCOPES.use,
  SANDBOX_V1_SCOPES.config,
] as const;

export type CredentialScope = (typeof CREDENTIAL_SCOPE_OPTIONS)[number];

export type SandboxCredentialAccess = {
  personal: boolean;
  organizations: Array<{ id: string; name: string; sandboxEnabled?: boolean }>;
  organizationsUnavailable?: true;
};

export const CreateCredentialSchema = z.strictObject({
  name: z.string().trim().min(1).max(100),
  expires_in_days: z.int().min(1).max(UTS_CREDENTIAL_MAX_LIFETIME_DAYS).optional(),
  scope: z.enum(CREDENTIAL_SCOPE_OPTIONS).optional(),
  scopes: z.array(z.enum(CREDENTIAL_SCOPE_OPTIONS)).min(1).optional(),
  org: z.uuid().optional(),
  bot_user_id: z
    .string()
    .regex(/^bot-sa-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    .optional(),
});

export const CredentialSecretSchema = z.strictObject({ token: CreatedPatSchema.shape.token });

export const CredentialRowSchema = CreatedPatSchema.pick({
  id: true,
  name: true,
  scope: true,
  scopes: true,
  org: true,
  sso_org: true,
  last_four: true,
  expires_at: true,
}).extend({
  stops_at: z.iso.datetime({ offset: true }).optional(),
  last_used_at: z.iso.datetime({ offset: true }).nullable(),
  bot_user_id: z.string().nullable().optional(),
});

export const CredentialListSchema = z.strictObject({ keys: z.array(CredentialRowSchema) });
export type CredentialRow = z.infer<typeof CredentialRowSchema>;

export const CredentialErrorSchema = z.strictObject({
  error: z.enum(['uts_session_stale', 'insufficient_user_authentication', 'org_sso_required']),
});
