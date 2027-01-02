import {
  CLOUD_AGENT_NEXT_AUDIENCE,
  STS_UTS_WORK_GRANT_DERIVE,
  STS_UTS_WORK_GRANT_REVOKE,
  STS_UTS_WORK_GRANT_RUNTIME,
  STS_WEB_BOT_LINK_VALIDATE,
  STS_WEB_SECURITY_ANALYSIS_PRINCIPAL_RESOLVE,
  STS_WEB_WORK_GRANT_LINK_VALIDATE,
} from '@kilocode/sts-contracts/service-names';
import { z } from 'zod';
import { KILO_GATEWAY_INFERENCE_SCOPE } from './gateway-scopes';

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
export const SecurityAttemptTargetSchema = z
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
/** The audience of the Cloud Agent Next service and its UTS resource server. */
export { CLOUD_AGENT_NEXT_AUDIENCE };
/** The bot work-grant scope audience: `<audience>:<application>.<operation>`. */
export const BOT_WORK_GRANT_AUDIENCE = CLOUD_AGENT_NEXT_AUDIENCE;
export const BOT_SESSION_OPERATIONS = ['session.launch', 'session.continue'] as const;
export type BotSessionOperation = (typeof BOT_SESSION_OPERATIONS)[number];

/**
 * The canonical bot work-grant applications: each application's platform and persisted purpose.
 * The scope registry, exchange policy, and Cloud Agent runtime all derive from this table.
 */
export const BOT_SESSION_APPLICATIONS = {
  slack: { platform: 'slack', purpose: 'slack-bot' },
  'github-bot': { platform: 'github', purpose: 'github-bot' },
  discord: { platform: 'discord', purpose: 'discord-bot' },
} as const;
export type BotSessionApplication = keyof typeof BOT_SESSION_APPLICATIONS;

type BotSessionApplicationPurpose =
  (typeof BOT_SESSION_APPLICATIONS)[BotSessionApplication]['purpose'];
type BotSessionApplicationPlatform =
  (typeof BOT_SESSION_APPLICATIONS)[BotSessionApplication]['platform'];

export const BOT_RUNTIME_PURPOSES = [
  ...new Set(Object.values(BOT_SESSION_APPLICATIONS).map(({ purpose }) => purpose)),
] as [BotSessionApplicationPurpose, ...BotSessionApplicationPurpose[]];
export type BotRuntimePurpose = (typeof BOT_RUNTIME_PURPOSES)[number];
export const BotRuntimePurposeSchema = z.enum(BOT_RUNTIME_PURPOSES);
export const BOT_RUNTIME_PLATFORMS = [
  ...new Set(Object.values(BOT_SESSION_APPLICATIONS).map(({ platform }) => platform)),
] as [BotSessionApplicationPlatform, ...BotSessionApplicationPlatform[]];
export type BotRuntimePlatform = (typeof BOT_RUNTIME_PLATFORMS)[number];
export const BotRuntimePlatformSchema = z.enum(BOT_RUNTIME_PLATFORMS);

/**
 * The gateway inference scope each bot application carries, or null when the platform has none.
 * Bot consent, the scope registry and the exchange policy all derive from this table.
 */
export const BOT_INFERENCE_SCOPES = {
  slack: 'kilo-gateway:slack.inference',
  'github-bot': 'kilo-gateway:github-bot.inference',
  discord: null,
} as const satisfies Record<BotSessionApplication, string | null>;

export function botSessionScope(
  application: BotSessionApplication,
  operation: BotSessionOperation
): string {
  return `${BOT_WORK_GRANT_AUDIENCE}:${application}.${operation}`;
}

export const BOT_SESSION_SCOPES = (
  Object.keys(BOT_SESSION_APPLICATIONS) as BotSessionApplication[]
).flatMap(application =>
  BOT_SESSION_OPERATIONS.map(operation => ({
    scope: botSessionScope(application, operation),
    application,
    operation,
    ...BOT_SESSION_APPLICATIONS[application],
  }))
);

export function parseBotSessionScope(scope: string): {
  application: BotSessionApplication;
  operation: BotSessionOperation;
  platform: BotRuntimePlatform;
  purpose: BotRuntimePurpose;
} | null {
  for (const entry of BOT_SESSION_SCOPES) {
    if (entry.scope === scope)
      return {
        application: entry.application,
        operation: entry.operation,
        platform: entry.platform,
        purpose: entry.purpose,
      };
  }
  return null;
}

export function isBotSessionScope(scope: string): boolean {
  return parseBotSessionScope(scope) !== null;
}

type BotLaunchScope<A extends BotSessionApplication> =
  `${typeof BOT_WORK_GRANT_AUDIENCE}:${A}.session.launch`;
type BotApplicationPurpose<A extends BotSessionApplication> =
  (typeof BOT_SESSION_APPLICATIONS)[A]['purpose'];
type BotLaunchPurposes = {
  [A in BotSessionApplication as BotLaunchScope<A>]: BotApplicationPurpose<A>;
};
export const BOT_LAUNCH_PURPOSES = Object.fromEntries(
  (Object.keys(BOT_SESSION_APPLICATIONS) as BotSessionApplication[]).map(application => [
    botSessionScope(application, 'session.launch'),
    BOT_SESSION_APPLICATIONS[application].purpose,
  ])
) as BotLaunchPurposes;
export const BOT_RUNTIME_PROVIDER_BY_PURPOSE = Object.fromEntries(
  (Object.keys(BOT_SESSION_APPLICATIONS) as BotSessionApplication[]).map(application => [
    BOT_SESSION_APPLICATIONS[application].purpose,
    BOT_SESSION_APPLICATIONS[application].platform,
  ])
) as Record<BotRuntimePurpose, BotRuntimePlatform>;
export const BotRuntimeClaimFields = {
  bot_purpose: BotRuntimePurposeSchema.optional(),
  bot_provider: BotRuntimePlatformSchema.optional(),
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
    claims.scope === KILO_GATEWAY_INFERENCE_SCOPE &&
    claims.req === CLOUD_AGENT_NEXT_AUDIENCE &&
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

/** The canonical wire scopes of the Security Analysis work-grant schemas and registry. */
export const UTS_SECURITY_ANALYSIS_CONTROL_SCOPE = 'cloud-agent-next:security-analysis.control';
export const UTS_SECURITY_ANALYSIS_INFERENCE_SCOPE = 'kilo-gateway:security-analysis.inference';
/** The canonical wire scopes of the Review Session work-grant schemas and registry. */
export const UTS_REVIEW_SESSION_START_SCOPE = 'cloud-agent-next:review-session.start';
export const UTS_REVIEW_SESSION_RESUME_SCOPE = 'cloud-agent-next:review-session.resume';
/** The canonical wire scopes of the webhook automation work-grant schemas and registry. */
export const UTS_WEBHOOK_PERSONAL_EXECUTE_SCOPE = 'cloud-agent-next:webhook.personal.execute';
export const UTS_WEBHOOK_CREATOR_EXECUTE_SCOPE = 'cloud-agent-next:webhook.creator.execute';
export const UTS_WEBHOOK_ORG_BOT_EXECUTE_SCOPE = 'cloud-agent-next:webhook.org-bot.execute';

const SecurityRunInput = z.strictObject({
  grant_id: z.uuid(),
  target: SecurityAttemptTargetSchema,
  scope: z.enum([UTS_SECURITY_ANALYSIS_CONTROL_SCOPE, UTS_SECURITY_ANALYSIS_INFERENCE_SCOPE]),
});
const ReviewRunInput = z.strictObject({
  grant_id: z.uuid(),
  target: UtsReviewAttemptTargetSchema,
  scope: z.enum([UTS_REVIEW_SESSION_START_SCOPE, UTS_REVIEW_SESSION_RESUME_SCOPE]),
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
