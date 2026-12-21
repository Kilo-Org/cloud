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
export const BotRuntimePurposeSchema = z.enum(['slack-bot', 'github-bot', 'discord-bot']);
export type BotRuntimePurpose = z.infer<typeof BotRuntimePurposeSchema>;
export const BotRuntimePlatformSchema = z.enum(['slack', 'github', 'discord']);
export type BotRuntimePlatform = z.infer<typeof BotRuntimePlatformSchema>;

/** The bot work-grant scope audience: `<audience>:<application>.<operation>`. */
export const BOT_WORK_GRANT_AUDIENCE = 'cloud-agent-next';
export const BOT_SESSION_OPERATIONS = ['session.launch', 'session.continue'] as const;
export type BotSessionOperation = (typeof BOT_SESSION_OPERATIONS)[number];

/**
 * The canonical bot work-grant applications: each application's platform and persisted purpose.
 * The scope registry, exchange policy, and Cloud Agent runtime all derive from this table.
 */
export const BOT_SESSION_APPLICATIONS = {
  slack: {
    platform: 'slack',
    purpose: 'slack-bot',
    inferenceScope: 'kilo-gateway:slack.inference',
  },
  'github-bot': {
    platform: 'github',
    purpose: 'github-bot',
    inferenceScope: 'kilo-gateway:github-bot.inference',
  },
  discord: { platform: 'discord', purpose: 'discord-bot' },
} as const satisfies Record<
  string,
  { platform: BotRuntimePlatform; purpose: BotRuntimePurpose; inferenceScope?: string }
>;
export type BotSessionApplication = keyof typeof BOT_SESSION_APPLICATIONS;
export const BOT_SESSION_APPLICATION_KEYS = Object.keys(
  BOT_SESSION_APPLICATIONS
) as BotSessionApplication[];

function inferenceScopeOf(application: BotSessionApplication): string | undefined {
  const entry = BOT_SESSION_APPLICATIONS[application];
  return 'inferenceScope' in entry ? entry.inferenceScope : undefined;
}

export const BOT_APPLICATION_BY_PLATFORM = Object.fromEntries(
  BOT_SESSION_APPLICATION_KEYS.map(application => [
    BOT_SESSION_APPLICATIONS[application].platform,
    application,
  ])
) as Record<BotRuntimePlatform, BotSessionApplication>;

type BotInferenceApplication = {
  [A in BotSessionApplication]: (typeof BOT_SESSION_APPLICATIONS)[A] extends {
    inferenceScope: string;
  }
    ? A
    : never;
}[BotSessionApplication];

function hasInferenceScope(
  application: BotSessionApplication
): application is BotInferenceApplication {
  return inferenceScopeOf(application) !== undefined;
}

export const BOT_INFERENCE_SCOPES = BOT_SESSION_APPLICATION_KEYS.flatMap(application => {
  const scope = inferenceScopeOf(application);
  if (scope === undefined || !hasInferenceScope(application)) return [];
  const entry = BOT_SESSION_APPLICATIONS[application];
  return [{ scope, application, platform: entry.platform, purpose: entry.purpose }];
});
type BotInferenceScopeEntry = (typeof BOT_INFERENCE_SCOPES)[number];

export function botSessionApplicationForPlatform(platform: string): BotSessionApplication | null {
  const parsed = BotRuntimePlatformSchema.safeParse(platform);
  return parsed.success ? BOT_APPLICATION_BY_PLATFORM[parsed.data] : null;
}

export function botSessionScopeForPlatform(
  platform: string,
  operation: 'launch' | 'continue'
): string | null {
  const application = botSessionApplicationForPlatform(platform);
  return application === null
    ? null
    : botSessionScope(application, operation === 'launch' ? 'session.launch' : 'session.continue');
}

export function botInferenceScopeForPlatform(platform: string): string | null {
  const parsed = BotRuntimePlatformSchema.safeParse(platform);
  if (!parsed.success) return null;
  return BOT_INFERENCE_SCOPES.find(entry => entry.platform === parsed.data)?.scope ?? null;
}

export function parseBotInferenceScope(scope: string): {
  application: BotInferenceScopeEntry['application'];
  platform: BotInferenceScopeEntry['platform'];
  purpose: BotInferenceScopeEntry['purpose'];
} | null {
  const entry = BOT_INFERENCE_SCOPES.find(candidate => candidate.scope === scope);
  return entry === undefined
    ? null
    : { application: entry.application, platform: entry.platform, purpose: entry.purpose };
}

export function botSessionGrantConsent(platform: BotRuntimePlatform): {
  purpose: BotRuntimePurpose;
  scopes: string[];
} {
  const application = BOT_APPLICATION_BY_PLATFORM[platform];
  const inferenceScope = inferenceScopeOf(application);
  return {
    purpose: BOT_SESSION_APPLICATIONS[application].purpose,
    scopes: [
      ...(inferenceScope === undefined ? [] : [inferenceScope]),
      ...BOT_SESSION_SCOPES.filter(entry => entry.application === application).map(
        entry => entry.scope
      ),
    ],
  };
}

export function isBotRuntimePurpose(purpose: string): purpose is BotRuntimePurpose {
  return BotRuntimePurposeSchema.safeParse(purpose).success;
}

export function botSessionScope(
  application: BotSessionApplication,
  operation: BotSessionOperation
): string {
  return `${BOT_WORK_GRANT_AUDIENCE}:${application}.${operation}`;
}

export const BOT_SESSION_SCOPES = BOT_SESSION_APPLICATION_KEYS.flatMap(application =>
  BOT_SESSION_OPERATIONS.map(operation => ({
    scope: botSessionScope(application, operation),
    application,
    operation,
    platform: BOT_SESSION_APPLICATIONS[application].platform,
    purpose: BOT_SESSION_APPLICATIONS[application].purpose,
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
  BOT_SESSION_APPLICATION_KEYS.map(application => [
    botSessionScope(application, 'session.launch'),
    BOT_SESSION_APPLICATIONS[application].purpose,
  ])
) as BotLaunchPurposes;
export const BOT_RUNTIME_PROVIDER_BY_PURPOSE = Object.fromEntries(
  BOT_SESSION_APPLICATION_KEYS.map(application => [
    BOT_SESSION_APPLICATIONS[application].purpose,
    BOT_SESSION_APPLICATIONS[application].platform,
  ])
) as Record<BotRuntimePurpose, BotRuntimePlatform>;
export const BotRuntimePurposePairSchema = z.union([
  z
    .strictObject({ purpose: z.undefined().optional(), provider: z.undefined().optional() })
    .transform((): undefined => undefined),
  ...Object.entries(BOT_RUNTIME_PROVIDER_BY_PURPOSE).map(([purpose, provider]) =>
    z
      .strictObject({ purpose: z.literal(purpose), provider: z.literal(provider) })
      .transform((): BotRuntimePurpose => purpose as BotRuntimePurpose)
  ),
]);
export type BotRuntimePurposePair = z.infer<typeof BotRuntimePurposePairSchema>;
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
