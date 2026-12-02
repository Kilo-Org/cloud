import { z } from 'zod';

export const UTS_WORK_GRANT_TOKEN_TYPE = 'urn:kilocode:params:oauth:token-type:work-grant';
export const UTS_WORK_GRANT_REVOKE_PATH = '/internal/work-grants/revoke';
export const UTS_WORK_GRANT_REVOKE_SCOPE = 'uts:work-grant.revoke';
export const UTS_WORK_GRANT_DERIVE_PATH = '/internal/work-grants/derive';
export const UTS_WORK_GRANT_DERIVE_SCOPE = 'uts:work-grant.derive';
export const UTS_WORK_GRANT_LINK_PATH = '/api/internal/work-grants/validate-link';
export const UTS_WORK_GRANT_LINK_SCOPE = 'web:work-grant-link.validate';
export const UTS_BOT_RUNTIME_ISSUE_PATH = '/internal/work-grants/runtime';
export const UTS_BOT_RUNTIME_ISSUE_SCOPE = 'uts:work-grant.runtime';
export const UTS_BOT_LINK_PATH = '/api/internal/work-grants/validate-bot-link';
export const UTS_BOT_LINK_SCOPE = 'web:bot-link.validate';
export const UTS_SECURITY_PRINCIPAL_PATH = '/api/internal/security-analysis/resolve-principal';
export const UTS_SECURITY_PRINCIPAL_SCOPE = 'web:security-analysis.principal.resolve';

/** The receiver compares the signed target with its own persisted resource identifier. */
export const UtsWorkGrantTargetSchema = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[^\s\p{Cc}]+$/u);
export const UtsFindingTargetSchema = z.templateLiteral(['finding:', z.uuid()]);
const SecurityAttemptTargetSchema = z
  .templateLiteral(['finding:', z.uuid(), ':', z.string().regex(/^[0-9a-f]{64}$/)])
  .refine(target => target === target.toLowerCase());
export const UtsInstallationTargetSchema = z.templateLiteral(['installation:', z.uuid()]);
export const BotRuntimeSessionIdSchema = z.templateLiteral(['workspace_', z.uuid()]);
export const BotRuntimeIssueSchema = z.strictObject({
  launch_token: z.string().min(1).max(4096),
  session_id: BotRuntimeSessionIdSchema.refine(id => id === id.toLowerCase()),
  session_deadline: z.number().int().positive().max(253402300799),
  request_id: z.uuid().optional(),
});
export const BOT_LAUNCH_PURPOSES = {
  'cloud-agent-next:slack.session.launch': 'slack-bot',
  'cloud-agent-next:github-bot.session.launch': 'github-bot',
  'cloud-agent-next:discord.session.launch': 'discord-bot',
} as const;
export const BotRuntimeLinkSchema = z.strictObject({
  grantId: z.uuid(),
  subject: z.string().min(1).max(255),
  purpose: z.enum(['slack-bot', 'github-bot', 'discord-bot']),
  target: UtsInstallationTargetSchema,
  organizationId: z.uuid().nullable(),
});
export type BotRuntimeLink = z.infer<typeof BotRuntimeLinkSchema>;
export const BotRuntimeLinkResultSchema = z.strictObject({ valid: z.boolean() });
export const UtsSecurityConfigTargetSchema = z.templateLiteral(['security-config:', z.uuid()]);
export const UtsReviewInstallationTargetSchema = z.templateLiteral([
  'review-installation:',
  z.uuid(),
  ':',
  z.union([
    z.string().regex(/^[1-9][0-9]{0,19}$/),
    z.uuid(),
    z.string().regex(/^https:\/\/\S+\/-\/projects\/[1-9][0-9]*$/),
  ]),
]);
export const UtsReviewAttemptTargetSchema = z.templateLiteral(['review-attempt:', z.uuid()]);

export const UtsWorkGrantRootTargetSchema = z.union([
  UtsSecurityConfigTargetSchema,
  UtsReviewInstallationTargetSchema,
]);

const SecurityRunInput = z.strictObject({
  grant_id: z.uuid(),
  target: SecurityAttemptTargetSchema,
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
