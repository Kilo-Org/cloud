import {
  STS_UTS_WORK_GRANT_DERIVE,
  STS_UTS_WORK_GRANT_REVOKE,
  STS_UTS_WORK_GRANT_RUNTIME,
  STS_WEB_BOT_LINK_VALIDATE,
  STS_WEB_SECURITY_ANALYSIS_PRINCIPAL_RESOLVE,
  STS_WEB_WORK_GRANT_LINK_VALIDATE,
} from '@kilocode/sts-contracts/service-names';
import { z } from 'zod';

export const UTS_WORK_GRANT_TOKEN_TYPE = 'urn:kilocode:params:oauth:token-type:work-grant';
export const UTS_WORK_GRANT_REVOKE_PATH = '/internal/work-grants/revoke';
export const UTS_WORK_GRANT_REVOKE_SCOPE = STS_UTS_WORK_GRANT_REVOKE.scope;
export const UTS_WORK_GRANT_DERIVE_PATH = '/internal/work-grants/derive';
export const UTS_WORK_GRANT_DERIVE_SCOPE = STS_UTS_WORK_GRANT_DERIVE.scope;
export const UTS_WORK_GRANT_LINK_PATH = '/api/internal/work-grants/validate-link';
export const UTS_WORK_GRANT_LINK_SCOPE = STS_WEB_WORK_GRANT_LINK_VALIDATE.scope;
export const UTS_BOT_RUNTIME_ISSUE_PATH = '/internal/work-grants/runtime';
export const UTS_BOT_RUNTIME_ISSUE_SCOPE = STS_UTS_WORK_GRANT_RUNTIME.scope;
export const UTS_BOT_LINK_PATH = '/api/internal/work-grants/validate-bot-link';
export const UTS_BOT_LINK_SCOPE = STS_WEB_BOT_LINK_VALIDATE.scope;
export const UTS_SECURITY_PRINCIPAL_PATH = '/api/internal/security-analysis/resolve-principal';
export const UTS_SECURITY_PRINCIPAL_SCOPE = STS_WEB_SECURITY_ANALYSIS_PRINCIPAL_RESOLVE.scope;

/** The receiver compares the signed target with its own persisted resource identifier. */
export const UtsWorkGrantTargetSchema = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[^\s\p{Cc}]+$/u);
/**
 * A resource target names its row in lowercase: UTS matches a target by exact text, while Web's
 * Postgres uuid comparison ignores case, so a case variant would look like a fresh resource.
 */
const lowercase = (target: string) => target === target.toLowerCase();
export const UtsFindingTargetSchema = z.templateLiteral(['finding:', z.uuid()]).refine(lowercase);
const SecurityAttemptTargetSchema = z
  .templateLiteral(['finding:', z.uuid(), ':', z.string().regex(/^[0-9a-f]{64}$/)])
  .refine(lowercase);
export const UtsInstallationTargetSchema = z
  .templateLiteral(['installation:', z.uuid()])
  .refine(lowercase);
export const BotRuntimeSessionIdSchema = z
  .templateLiteral(['workspace_', z.uuid()])
  .refine(lowercase);
export const BotRuntimeIssueSchema = z.strictObject({
  launch_token: z.string().min(1).max(4096),
  session_id: BotRuntimeSessionIdSchema,
  session_deadline: z.number().int().positive().max(253402300799),
  request_id: z.uuid().optional(),
});
export const BOT_LAUNCH_PURPOSES = {
  'cloud-agent-next:slack.session.launch': 'slack-bot',
  'cloud-agent-next:github-bot.session.launch': 'github-bot',
  'cloud-agent-next:discord.session.launch': 'discord-bot',
} as const;
export const BOT_RUNTIME_PROVIDER_BY_PURPOSE = {
  'slack-bot': 'slack',
  'github-bot': 'github',
  'discord-bot': 'discord',
} as const;
export const BotRuntimePurposeSchema = z.enum(['slack-bot', 'github-bot', 'discord-bot']);
export const BotRuntimeClaimFields = {
  bot_purpose: BotRuntimePurposeSchema.optional(),
  bot_provider: z.enum(['slack', 'github', 'discord']).optional(),
};

export function isValidBotRuntimeBinding(claims: {
  bot_purpose?: z.infer<typeof BotRuntimePurposeSchema> | undefined;
  bot_provider?: string | undefined;
  scope: string;
  req?: string | undefined;
  workflow_root?: string | undefined;
  target?: string | undefined;
}) {
  if (claims.bot_purpose === undefined) return claims.bot_provider === undefined;
  return (
    claims.bot_provider === BOT_RUNTIME_PROVIDER_BY_PURPOSE[claims.bot_purpose] &&
    claims.scope === 'kilo-gateway:inference' &&
    claims.req === 'cloud-agent-next' &&
    claims.workflow_root !== undefined &&
    BotRuntimeSessionIdSchema.safeParse(claims.target).success
  );
}
export const BotRuntimeLinkSchema = z.strictObject({
  grantId: z.uuid(),
  subject: z.string().min(1).max(255),
  purpose: BotRuntimePurposeSchema,
  target: UtsInstallationTargetSchema,
  organizationId: z.uuid().nullable(),
});
export type BotRuntimeLink = z.infer<typeof BotRuntimeLinkSchema>;
export const BotRuntimeLinkResultSchema = z.strictObject({ valid: z.boolean() });
export const UtsSecurityConfigTargetSchema = z
  .templateLiteral(['security-config:', z.uuid()])
  .refine(lowercase);
export const UtsReviewInstallationTargetSchema = z
  .templateLiteral(['review-installation:', z.uuid()])
  .refine(lowercase);
export const UtsReviewAttemptTargetSchema = z
  .templateLiteral(['review-attempt:', z.uuid()])
  .refine(lowercase);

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
export const WorkGrantRootRevokeSchema = WorkGrantRevokeSchema.extend({
  target: UtsWorkGrantRootTargetSchema,
});
export const UtsGitHubForgeRetirementTargetSchema = z
  .templateLiteral(['github-user-authorization:', z.uuid()])
  .refine(lowercase);
export const WebWorkGrantRevokeSchema = WorkGrantRevokeSchema.extend({
  target: UtsWorkGrantRootTargetSchema.or(UtsInstallationTargetSchema).or(
    UtsGitHubForgeRetirementTargetSchema
  ),
});

export const SecurityPrincipalRequestSchema = z.strictObject({
  org: z.uuid(),
  target: UtsFindingTargetSchema,
  grant_id: z.uuid(),
});
export const SecurityPrincipalResponseSchema = z.strictObject({
  subject: z.string().min(1).max(255),
});
