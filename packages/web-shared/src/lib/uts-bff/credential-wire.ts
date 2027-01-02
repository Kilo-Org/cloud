import {
  CreateBotKeyRequestSchema,
  CreatePatRequestSchema,
  CreatedPatSchema,
  KILO_API_UTS_SCOPES,
  KILO_GATEWAY_INFERENCE_SCOPE,
  SANDBOX_V1_SCOPE_VALUES,
  StoredServiceAccountUserIdSchema,
} from '@kilocode/uts-contracts';
import { z } from 'zod';

export const CREDENTIAL_SESSION_HEADER = 'x-kilo-credential-session';

/**
 * The scopes a personal access token may carry from this page. Inference is the default, the
 * three `/v1` Sandbox capabilities are requested explicitly (the server still gates each
 * sandbox scope on its own rollout allowlist before it calls UTS), and `kilo-api:exa.search`
 * admits the token to the billed Exa web-search proxy (`POST /api/exa/search`).
 */
export const CREDENTIAL_SCOPE_OPTIONS = [
  KILO_GATEWAY_INFERENCE_SCOPE,
  KILO_API_UTS_SCOPES.exaSearch,
  ...SANDBOX_V1_SCOPE_VALUES,
] as const;

export type CredentialScope = (typeof CREDENTIAL_SCOPE_OPTIONS)[number];

export type SandboxCredentialAccess = {
  personal: boolean;
  organizations: Array<{ id: string; name: string; sandboxEnabled?: boolean }>;
  organizationsUnavailable?: true;
};

const CredentialScopeSchema = z.enum(CREDENTIAL_SCOPE_OPTIONS);

export const CreateCredentialSchema = z.strictObject({
  name: CreatePatRequestSchema.shape.name,
  expires_in_days: CreatePatRequestSchema.shape.expires_in_days,
  scope: z
    .intersection(CreatePatRequestSchema.shape.scope.unwrap(), CredentialScopeSchema)
    .optional(),
  scopes: z
    .intersection(CreatePatRequestSchema.shape.scopes.unwrap(), z.array(CredentialScopeSchema))
    .optional(),
  org: CreatePatRequestSchema.shape.org,
  bot_user_id: CreateBotKeyRequestSchema.shape.bot_user_id,
});

/** Whether a creation failure is solely the canonical control-character name refusal. */
export function isControlCharacterNameError(error: z.ZodError): boolean {
  const [issue] = error.issues;
  return (
    error.issues.length === 1 &&
    issue !== undefined &&
    issue.path.length === 1 &&
    issue.path[0] === 'name' &&
    issue.message === 'no control characters'
  );
}

export const CredentialSecretSchema = z.object({ token: CreatedPatSchema.shape.token });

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
  bot_user_id: StoredServiceAccountUserIdSchema.nullable().optional(),
});

export const CredentialListSchema = z.object({ keys: z.array(CredentialRowSchema) });
export type CredentialRow = z.infer<typeof CredentialRowSchema>;

export const CredentialErrorSchema = z.object({
  error: z.enum(['uts_session_stale', 'insufficient_user_authentication', 'org_sso_required']),
});
