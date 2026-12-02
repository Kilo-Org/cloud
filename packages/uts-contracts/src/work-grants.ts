import { z } from 'zod';

export const UTS_WORK_GRANT_TOKEN_TYPE = 'urn:kilocode:params:oauth:token-type:work-grant';
export const UTS_WORK_GRANT_REVOKE_PATH = '/internal/work-grants/revoke';
export const UTS_WORK_GRANT_REVOKE_SCOPE = 'uts:work-grant.revoke';
export const UTS_WORK_GRANT_DERIVE_PATH = '/internal/work-grants/derive';
export const UTS_WORK_GRANT_DERIVE_SCOPE = 'uts:work-grant.derive';
export const UTS_WORK_GRANT_LINK_PATH = '/api/internal/work-grants/validate-link';
export const UTS_WORK_GRANT_LINK_SCOPE = 'web:work-grant-link.validate';
export const UTS_SECURITY_PRINCIPAL_PATH = '/api/internal/security-analysis/resolve-principal';
export const UTS_SECURITY_PRINCIPAL_SCOPE = 'web:security-analysis.principal.resolve';

/** The receiver compares the signed target with its own persisted resource identifier. */
export const UtsWorkGrantTargetSchema = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[^\s\p{Cc}]+$/u);
export const UtsFindingTargetSchema = z.templateLiteral(['finding:', z.uuid()]);
export const UtsInstallationTargetSchema = z.templateLiteral(['installation:', z.uuid()]);
export const UtsSecurityConfigTargetSchema = z.templateLiteral(['security-config:', z.uuid()]);
export const UtsReviewInstallationTargetSchema = z.templateLiteral([
  'review-installation:',
  z.uuid(),
  ':',
  z.union([z.string().regex(/^[1-9][0-9]{0,19}$/), z.uuid()]),
]);
export const UtsReviewAttemptTargetSchema = z.templateLiteral(['review-attempt:', z.uuid()]);

export const UtsWorkGrantRootTargetSchema = z.union([
  UtsSecurityConfigTargetSchema,
  UtsReviewInstallationTargetSchema,
]);

const SecurityRunInput = z.strictObject({
  grant_id: z.uuid(),
  target: UtsFindingTargetSchema,
  scope: z.enum([
    'cloud-agent-next:security-analysis.control',
    'kilo-gateway:security-analysis.inference',
  ]),
});
const ReviewRunInput = z.strictObject({
  grant_id: z.uuid(),
  target: UtsReviewAttemptTargetSchema,
  scope: z.enum([
    'cloud-agent-next:review-session.start',
    'cloud-agent-next:review-session.resume',
  ]),
});
export const WorkGrantDeriveSchema = z.union([SecurityRunInput, ReviewRunInput]);
export const WorkGrantLinkSchema = z.union([
  SecurityRunInput.extend({ root: UtsSecurityConfigTargetSchema, org: z.uuid().nullable() }),
  ReviewRunInput.extend({ root: UtsReviewInstallationTargetSchema, org: z.uuid().nullable() }),
]);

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
