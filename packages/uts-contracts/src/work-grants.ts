import { z } from 'zod';

export const UTS_WORK_GRANT_TOKEN_TYPE = 'urn:kilocode:params:oauth:token-type:work-grant';
export const UTS_WORK_GRANT_REVOKE_PATH = '/internal/work-grants/revoke';
export const UTS_WORK_GRANT_REVOKE_SCOPE = 'uts:work-grant.revoke';
export const UTS_SECURITY_PRINCIPAL_PATH = '/api/internal/security-analysis/resolve-principal';
export const UTS_SECURITY_PRINCIPAL_SCOPE = 'web:security-analysis.principal.resolve';

/** The receiver compares the signed target with its own persisted resource identifier. */
export const UtsWorkGrantTargetSchema = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[^\s\p{Cc}]+$/u);
export const UtsFindingTargetSchema = z.templateLiteral(['finding:', z.uuid()]);

export const WorkGrantRevokeSchema = z.strictObject({
  grant_id: z.uuid(),
  target: UtsWorkGrantTargetSchema,
});

export const SecurityPrincipalRequestSchema = z.strictObject({
  org: z.uuid(),
  target: UtsFindingTargetSchema,
  grant_id: z.uuid(),
});
export const SecurityPrincipalResponseSchema = z.strictObject({
  subject: z.string().min(1).max(255),
});
