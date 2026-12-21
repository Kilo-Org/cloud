import { STS_WEB_CLOUD_AGENT_AUTOMATION_AUTHORIZE } from '@kilocode/sts-contracts/service-names';
import { z } from 'zod';
import { UTS_EXCHANGE_POLICY, type WorkGrantExchangeRule } from './scopes';
import {
  BotRuntimeSessionIdSchema,
  UtsReviewAttemptTargetSchema,
  UtsWorkGrantTargetSchema,
} from './work-grants';

export const UTS_AUTOMATION_RUNTIME_ADMISSION_PATH =
  '/api/internal/work-grants/authorize-cloud-agent-automation';
export const UTS_AUTOMATION_RUNTIME_ADMISSION_SCOPE =
  STS_WEB_CLOUD_AGENT_AUTOMATION_AUTHORIZE.scope;
export const UTS_AUTOMATION_REQUEST_HEADER = 'x-kilo-automation-request-id';

const targetSlug = /^[A-Za-z0-9_-]+$/;
const findingAttempt = /^finding:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}:[0-9a-f]{64}$/;
const subject = z.string().min(1).max(255);
const scope = z.enum([
  'cloud-agent-next:security-analysis.control',
  'cloud-agent-next:review-session.start',
  'cloud-agent-next:review-session.resume',
  'cloud-agent-next:webhook.personal.execute',
  'cloud-agent-next:webhook.creator.execute',
  'cloud-agent-next:webhook.org-bot.execute',
]);

const binding = z.strictObject({ grantId: z.uuid(), subject, organizationId: z.uuid().nullable() });
const webhookBinding = binding.extend({ requestId: z.uuid(), target: UtsWorkGrantTargetSchema });
export const AutomationRuntimeSourceSchema = z
  .discriminatedUnion('scope', [
    binding.extend({
      scope: z.literal(scope.enum['cloud-agent-next:security-analysis.control']),
      rootGrantId: z.uuid(),
      target: z.string().regex(findingAttempt),
    }),
    binding.extend({
      scope: z.enum([
        scope.enum['cloud-agent-next:review-session.start'],
        scope.enum['cloud-agent-next:review-session.resume'],
      ]),
      rootGrantId: z.uuid(),
      target: UtsReviewAttemptTargetSchema,
    }),
    webhookBinding.extend({
      scope: z.literal(scope.enum['cloud-agent-next:webhook.personal.execute']),
      organizationId: z.null(),
    }),
    webhookBinding.extend({
      scope: z.enum([
        scope.enum['cloud-agent-next:webhook.creator.execute'],
        scope.enum['cloud-agent-next:webhook.org-bot.execute'],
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
      (source.scope !== 'cloud-agent-next:webhook.org-bot.execute' ||
        source.subject === `bot-webhook-${source.organizationId}`)
    );
  });
export type AutomationRuntimeSource = z.infer<typeof AutomationRuntimeSourceSchema>;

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

export type AutomationRuntimeWorkGrant = { actor: string; rule: WorkGrantExchangeRule };

/** The work-grant actor and exchange rule for an automation runtime scope. */
export function automationRuntimeWorkGrant(scope: string): AutomationRuntimeWorkGrant | null {
  for (const [actor, rules] of Object.entries(UTS_EXCHANGE_POLICY)) {
    const rule = rules?.find(
      (entry): entry is WorkGrantExchangeRule =>
        entry.source !== 'access_token' && entry.targetScope === scope
    );
    if (rule !== undefined) return { actor, rule };
  }
  return null;
}

// Only call with claims from the Cloud Agent audience/signature and revocation verifier.
export function readAutomationRuntimeSource(claims: unknown, requestId: string | undefined) {
  const parsed = workflowClaims.safeParse(claims);
  if (!parsed.success) return null;
  const token = parsed.data;
  const grant = automationRuntimeWorkGrant(token.scope);
  if (grant === null) return null;
  const actor = grant.actor;
  if (
    token.act.sub !== actor ||
    token.req !== actor ||
    (token.bot_user === true) !== (token.scope === 'cloud-agent-next:webhook.org-bot.execute')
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
