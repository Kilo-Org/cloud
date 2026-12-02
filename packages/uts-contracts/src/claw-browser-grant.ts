import { z } from 'zod';
import { UtsEnvironmentSchema } from './environment';

export const CLAW_BROWSER_GRANT_PATH = '/account/browser-sessions/claw-grant';
export const CLAW_STATUS_READ_SCOPE = 'kilo-api:claw.status.read';
export const CLAW_WORKSPACE_EXPORT_SCOPE = 'kilo-api:claw.workspace.export';
export const CLAW_BROWSER_GRANT_TTL_SECONDS = 30;

export const ClawBrowserGrantTargetSchema = z.strictObject({
  scope: z.enum([CLAW_STATUS_READ_SCOPE, CLAW_WORKSPACE_EXPORT_SCOPE]),
  claw_instance: z.uuid(),
  org: z.uuid().optional(),
});

export type ClawBrowserGrantTarget = z.infer<typeof ClawBrowserGrantTargetSchema>;

export const ClawBrowserGrantClaimsSchema = ClawBrowserGrantTargetSchema.extend({
  iss: z.url(),
  aud: z.literal('kilo-api'),
  client_id: z.literal('kilo-web'),
  sub: z.string().min(1).max(255),
  sid: z.uuid(),
  jti: z.uuid(),
  iat: z.number().int().positive(),
  exp: z.number().int().positive(),
  env: UtsEnvironmentSchema,
}).refine(({ exp, iat }) => exp > iat && exp - iat <= CLAW_BROWSER_GRANT_TTL_SECONDS);
