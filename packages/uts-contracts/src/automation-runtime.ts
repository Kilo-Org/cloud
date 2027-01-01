import { ORGANIZATION_SESSION_ACCESS_ROLES } from '@kilocode/app-shared/organizations';
import { STS_WEB_CLOUD_AGENT_AUTOMATION_AUTHORIZE } from '@kilocode/sts-contracts/service-names';
import { z } from 'zod';
import { webhookBotUserId } from './bot-identities';
import { INTERNAL_BOT_ORGANIZATION_ROLES, utsWorkGrantActorForScope } from './scopes';
import type { UtsOrgRole } from './subjects';
import {
  BotRuntimeSessionIdSchema,
  UTS_REVIEW_SESSION_RESUME_SCOPE,
  UTS_REVIEW_SESSION_START_SCOPE,
  UTS_SECURITY_ANALYSIS_CONTROL_SCOPE,
  UTS_WEBHOOK_CREATOR_EXECUTE_SCOPE,
  UTS_WEBHOOK_ORG_BOT_EXECUTE_SCOPE,
  UTS_WEBHOOK_PERSONAL_EXECUTE_SCOPE,
  UtsReviewAttemptTargetSchema,
  UtsWorkGrantTargetSchema,
  SecurityAttemptTargetSchema,
} from './work-grants';

export const UTS_AUTOMATION_RUNTIME_ADMISSION_PATH =
  '/api/internal/work-grants/authorize-cloud-agent-automation';
export const UTS_AUTOMATION_RUNTIME_ADMISSION_SCOPE =
  STS_WEB_CLOUD_AGENT_AUTOMATION_AUTHORIZE.scope;
export const UTS_AUTOMATION_REQUEST_HEADER = 'x-kilo-automation-request-id';

const targetSlug = /^[A-Za-z0-9_-]+$/;
const subject = z.string().min(1).max(255);
const scope = z.enum([
  UTS_SECURITY_ANALYSIS_CONTROL_SCOPE,
  UTS_REVIEW_SESSION_START_SCOPE,
  UTS_REVIEW_SESSION_RESUME_SCOPE,
  UTS_WEBHOOK_PERSONAL_EXECUTE_SCOPE,
  UTS_WEBHOOK_CREATOR_EXECUTE_SCOPE,
  UTS_WEBHOOK_ORG_BOT_EXECUTE_SCOPE,
]);

const binding = z.strictObject({ grantId: z.uuid(), subject, organizationId: z.uuid().nullable() });
const webhookBinding = binding.extend({ requestId: z.uuid(), target: UtsWorkGrantTargetSchema });
export const AutomationRuntimeSourceSchema = z
  .discriminatedUnion('scope', [
    binding.extend({
      scope: z.literal(scope.enum[UTS_SECURITY_ANALYSIS_CONTROL_SCOPE]),
      rootGrantId: z.uuid(),
      target: z.string().refine(value => SecurityAttemptTargetSchema.safeParse(value).success),
    }),
    binding.extend({
      scope: z.enum([
        scope.enum[UTS_REVIEW_SESSION_START_SCOPE],
        scope.enum[UTS_REVIEW_SESSION_RESUME_SCOPE],
      ]),
      rootGrantId: z.uuid(),
      target: UtsReviewAttemptTargetSchema,
    }),
    webhookBinding.extend({
      scope: z.literal(scope.enum[UTS_WEBHOOK_PERSONAL_EXECUTE_SCOPE]),
      organizationId: z.null(),
    }),
    webhookBinding.extend({
      scope: z.enum([
        scope.enum[UTS_WEBHOOK_CREATOR_EXECUTE_SCOPE],
        scope.enum[UTS_WEBHOOK_ORG_BOT_EXECUTE_SCOPE],
      ]),
      organizationId: z.uuid(),
    }),
  ])
  .refine(source => {
    if ('rootGrantId' in source) return source.rootGrantId !== source.grantId;
    const prefix =
      source.organizationId === null ? `user/${source.subject}/` : `org/${source.organizationId}/`;
    return (
      source.target.startsWith(prefix) &&
      targetSlug.test(source.target.slice(prefix.length)) &&
      (source.scope !== UTS_WEBHOOK_ORG_BOT_EXECUTE_SCOPE ||
        source.subject === webhookBotUserId(source.organizationId))
    );
  });
export type AutomationRuntimeSource = z.infer<typeof AutomationRuntimeSourceSchema>;

/**
 * The organization roles a principal must hold for each automation runtime source scope, or
 * undefined when the source has no principal organization-role requirement. Web admission and UTS
 * runtime authority both derive their membership policy from this exhaustive table.
 */
export const AUTOMATION_RUNTIME_PRINCIPAL_ROLES = {
  [UTS_SECURITY_ANALYSIS_CONTROL_SCOPE]: INTERNAL_BOT_ORGANIZATION_ROLES,
  [UTS_REVIEW_SESSION_START_SCOPE]: undefined,
  [UTS_REVIEW_SESSION_RESUME_SCOPE]: undefined,
  [UTS_WEBHOOK_PERSONAL_EXECUTE_SCOPE]: undefined,
  [UTS_WEBHOOK_CREATOR_EXECUTE_SCOPE]: ORGANIZATION_SESSION_ACCESS_ROLES,
  [UTS_WEBHOOK_ORG_BOT_EXECUTE_SCOPE]: INTERNAL_BOT_ORGANIZATION_ROLES,
} as const satisfies Record<AutomationRuntimeSource['scope'], readonly UtsOrgRole[] | undefined>;

export const AutomationRepositorySchema = z.strictObject({
  platform: z.enum(['github', 'gitlab', 'bitbucket']),
  identity: z.string().min(1).max(1024),
  cloneUrl: z.url().optional(),
});
export type AutomationRepository = z.infer<typeof AutomationRepositorySchema>;

export const AutomationRuntimeAdmissionSchema = z.strictObject({
  source: AutomationRuntimeSourceSchema,
  cloudAgentSessionId: BotRuntimeSessionIdSchema,
  phase: z.enum(['credit', 'prepare', 'initiate', 'continue', 'health', 'lease', 'renew']),
  modelId: z.string().min(1).max(255).optional(),
  repository: AutomationRepositorySchema.optional(),
});

export type AutomationRuntimeAdmission = z.infer<typeof AutomationRuntimeAdmissionSchema>;
export type WebhookRuntimeAdmissionBinding = {
  authorizeDispatch(input: AutomationRuntimeAdmission, auth?: unknown): Promise<boolean>;
};

const workflowClaims = z.object({
  client_id: z.literal('kilo-web'),
  workflow_grant: z.literal(true),
  workflow_root: z.uuid().optional(),
  scope,
  req: z.string(),
  act: z.strictObject({ sub: z.string() }),
  sid: z.uuid(),
  sub: subject,
  org: z.uuid().optional(),
  target: UtsWorkGrantTargetSchema,
  bot_user: z.literal(true).optional(),
  iat: z.number().int().positive(),
});

// Only call with claims from the Cloud Agent audience/signature and revocation verifier.
export function readAutomationRuntimeSource(claims: unknown, requestId: string | undefined) {
  const parsed = workflowClaims.safeParse(claims);
  if (!parsed.success) return null;
  const token = parsed.data;
  const actor = utsWorkGrantActorForScope(token.scope);
  if (
    actor === null ||
    token.act.sub !== actor ||
    token.req !== actor ||
    (token.bot_user === true) !== (token.scope === UTS_WEBHOOK_ORG_BOT_EXECUTE_SCOPE)
  )
    return null;
  const source = AutomationRuntimeSourceSchema.safeParse({
    scope: token.scope,
    grantId: token.sid,
    subject: token.sub,
    organizationId: token.org ?? null,
    target: token.target,
    ...(token.workflow_root === undefined ? {} : { rootGrantId: token.workflow_root }),
    ...(requestId === undefined ? {} : { requestId }),
  });
  return source.success ? { source: source.data, issuedAt: token.iat } : null;
}

export function automationExecutionScope(value: unknown): string | null {
  const parsed = scope.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function runKey(source: AutomationRuntimeSource) {
  if ('requestId' in source) {
    return [source.scope, source.grantId, source.target, source.requestId] as const;
  }
  // Review start and resume are independently revoked child SIDs for the same attempt.
  return [source.rootGrantId, source.target] as const;
}

export function sameAutomationRun(left: AutomationRuntimeSource, right: AutomationRuntimeSource) {
  return (
    left.subject === right.subject &&
    left.organizationId === right.organizationId &&
    JSON.stringify(runKey(left)) === JSON.stringify(runKey(right))
  );
}

export async function automationWorkspaceId(source: AutomationRuntimeSource) {
  const name = new TextEncoder().encode(
    JSON.stringify(['automation-runtime-v1', ...runKey(source)])
  );
  const digest = new DataView(await crypto.subtle.digest('SHA-256', name), 0, 16);
  digest.setUint8(6, (digest.getUint8(6) & 0x0f) | 0x80);
  digest.setUint8(8, (digest.getUint8(8) & 0x3f) | 0x80);
  const bytes = new Uint8Array(digest.buffer, digest.byteOffset, digest.byteLength);
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  return `workspace_${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
