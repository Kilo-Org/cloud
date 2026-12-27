import { z } from 'zod';

const identifierSchema = z.string().min(1).max(256);
const intervalIdSchema = z.string().min(1).max(512);
const subjectIdSchema = z.string().min(1).max(256);
const serviceSchema = z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/);
const metadataSchema = z
  .record(z.string().min(1).max(64), z.string().max(512))
  .refine(
    metadata => Object.keys(metadata).length <= 16,
    'Metadata may contain at most 16 entries'
  );

export const billingSubjectSchema = z
  .object({
    type: z.enum(['user', 'org']),
    id: subjectIdSchema,
  })
  .strict();
export type BillingSubject = z.infer<typeof billingSubjectSchema>;

export const billingModeSchema = z.enum(['shadow', 'paid']);
export type BillingMode = z.infer<typeof billingModeSchema>;

export const computeBillingPolicySchema = z.enum(['charged', 'exempt', 'shadow']);
export type ComputeBillingPolicy = z.infer<typeof computeBillingPolicySchema>;

export const billingPolicyAdmissionSchema = z
  .object({
    policy: computeBillingPolicySchema,
    admitted: z.boolean(),
  })
  .strict();
export type BillingPolicyAdmission = z.infer<typeof billingPolicyAdmissionSchema>;

export const billingActorSchema = z
  .object({
    type: z.enum(['user', 'bot']),
    id: subjectIdSchema,
  })
  .strict();
export type BillingActor = z.infer<typeof billingActorSchema>;

const usageContextBaseSchema = z
  .object({
    service: serviceSchema,
    instanceId: identifierSchema,
    sku: z.string().min(1).max(128),
    subject: billingSubjectSchema,
    actor: billingActorSchema,
    onBehalfOf: billingSubjectSchema.optional(),
    sessionId: z.string().min(1).max(256).optional(),
    /**
     * The workspace that owns compute without a chat. A zero-chat sandbox has no
     * session, so its usage is attributed to the workspace instead of inventing
     * a session identity.
     */
    workspaceId: z.string().min(1).max(256).optional(),
    metadata: metadataSchema.optional(),
  })
  .strict();

function validateAttribution(
  context: z.infer<typeof usageContextBaseSchema>,
  refinement: z.RefinementCtx
): void {
  if (context.actor.type === 'bot') {
    if (
      !context.onBehalfOf ||
      context.onBehalfOf.type !== context.subject.type ||
      context.onBehalfOf.id !== context.subject.id
    ) {
      refinement.addIssue({
        code: 'custom',
        path: ['onBehalfOf'],
        message: 'Bot actors must act on behalf of the billing subject',
      });
    }
    return;
  }

  if (context.onBehalfOf) {
    refinement.addIssue({
      code: 'custom',
      path: ['onBehalfOf'],
      message: 'User actors cannot set onBehalfOf',
    });
  }
  if (context.sessionId !== undefined && context.workspaceId !== undefined) {
    refinement.addIssue({
      code: 'custom',
      path: ['workspaceId'],
      message: 'Usage is attributed to a session or a workspace, never both',
    });
  }
  if (context.subject.type === 'user' && context.actor.id !== context.subject.id) {
    refinement.addIssue({
      code: 'custom',
      path: ['actor', 'id'],
      message: 'Personal usage must be attributed to the same user actor',
    });
  }
}

export const usageContextSchema = usageContextBaseSchema.superRefine(validateAttribution);
export type UsageContext = z.infer<typeof usageContextSchema>;

export const stopReasonSchema = z.enum(['exit', 'runtime_signal', 'activity_expired']);
export const stopExitCodeSchema = z.number().int().min(-256).max(255);
export const stopDetailsSchema = z
  .object({ reason: stopReasonSchema, exitCode: stopExitCodeSchema.optional() })
  .strict();
export type StopDetails = z.infer<typeof stopDetailsSchema>;

export const billingEpochMsSchema = z.number().int().nonnegative().finite();
export const billingSeqSchema = z.number().int().positive().max(2_147_483_647);
export const billingUsageSinceLastSchema = z.number().int().nonnegative().max(2_147_483_647);

const intervalIdentitySchema = z.object({
  service: serviceSchema,
  instanceId: identifierSchema,
  startEpochMs: billingEpochMsSchema,
});

export const recordStartInputSchema = usageContextBaseSchema
  .extend({
    idempotencyKey: z.string().min(1).max(1_024),
    startEpochMs: billingEpochMsSchema,
    /**
     * Set when the container has not launched yet. The meter then applies the
     * concurrent-container cap in the same transaction that opens the interval.
     */
    enforceCapacity: z.literal(true).optional(),
  })
  .strict()
  .superRefine(validateAttribution);
export type RecordStartInput = z.input<typeof recordStartInputSchema>;

export const recordHeartbeatInputSchema = intervalIdentitySchema
  .extend({
    idempotencyKey: z.string().min(1).max(1_024),
    seq: billingSeqSchema,
    usageSinceLast: billingUsageSinceLastSchema.optional(),
    context: usageContextSchema,
  })
  .strict();
export type RecordHeartbeatInput = z.input<typeof recordHeartbeatInputSchema>;

export const recordStopInputSchema = intervalIdentitySchema
  .extend({
    idempotencyKey: z.string().min(1).max(1_024),
    seq: billingSeqSchema,
    usageSinceLast: billingUsageSinceLastSchema,
    reason: stopReasonSchema,
    exitCode: stopExitCodeSchema.optional(),
    context: usageContextSchema,
  })
  .strict();
export type RecordStopInput = z.input<typeof recordStopInputSchema>;

export const recordAckSchema = z
  .object({
    intervalId: intervalIdSchema,
    durable: z.literal('pg'),
    dedup: z.boolean(),
  })
  .strict();
export type RecordAck = z.infer<typeof recordAckSchema>;

/** Start-failure codes that cannot succeed on retry until SKU configuration changes. */
export const nonRetryableSkuAdmissionCodes = [
  'sku_not_found',
  'sku_unit_mismatch',
  'sku_not_accepting_new_usage',
] as const;

export const nonRetryableAdmissionCodes = [
  ...nonRetryableSkuAdmissionCodes,
  'invalid_billing_attribution',
  'shadow_not_admitted',
] as const;

export const recordStartFailureCodeSchema = z.enum([
  ...nonRetryableAdmissionCodes,
  'insufficient_credits',
  'container_limit_reached',
]);
export type RecordStartFailureCode = z.infer<typeof recordStartFailureCodeSchema>;

/** Customer-safe billing admission failure carried across Worker and client boundaries. */
const recordStartFailureSchema = z.discriminatedUnion('code', [
  z
    .object({
      code: z.literal('container_limit_reached'),
      // The prefix lets callers recognize the limit after Durable Object RPC flattens the error.
      message: z.string().startsWith('container_limit_reached:'),
    })
    .strict(),
  z
    .object({
      code: z.literal('insufficient_credits'),
      message: z.string().min(1),
      remainingMicrodollars: z.number().int().nonnegative().optional(),
      minimumRequiredMicrodollars: z.number().int().nonnegative().optional(),
    })
    .strict(),
  z
    .object({
      code: z.enum(nonRetryableAdmissionCodes),
      message: z.string().min(1),
    })
    .strict(),
]);

export const recordStartResultSchema = z.discriminatedUnion('success', [
  z.object({ success: z.literal(true), ack: recordAckSchema }).strict(),
  z.object({ success: z.literal(false), error: recordStartFailureSchema }).strict(),
]);
export type RecordStartResult = z.infer<typeof recordStartResultSchema>;

export const budgetVerdictSchema = z.discriminatedUnion('verdict', [
  z.object({ verdict: z.literal('continue'), remaining: z.number().int().optional() }).strict(),
  z
    .object({
      verdict: z.literal('warn'),
      remainingMicrodollars: z.number().int().nonnegative().optional(),
      minimumRequiredMicrodollars: z.number().int().nonnegative().optional(),
      // Retained while already-deployed producers complete their protocol rollout.
      remaining: z.number().int().optional(),
    })
    .strict(),
  z
    .object({
      verdict: z.literal('stop'),
      remainingMicrodollars: z.number().int().nonnegative().optional(),
      minimumRequiredMicrodollars: z.number().int().nonnegative().optional(),
      remaining: z.number().int().optional(),
    })
    .strict(),
]);
export type BudgetVerdict = z.infer<typeof budgetVerdictSchema>;

export const heartbeatAckSchema = recordAckSchema
  .extend({
    billingMode: billingModeSchema.optional(),
    budget: budgetVerdictSchema,
  })
  .strict();
export type HeartbeatAck = z.infer<typeof heartbeatAckSchema>;

export type ContainerUsageRpcMethods = {
  recordStart: (input: RecordStartInput) => Promise<RecordStartResult>;
  recordHeartbeat: (input: RecordHeartbeatInput) => Promise<HeartbeatAck>;
  recordStop: (input: RecordStopInput) => Promise<RecordAck>;
};

export const containerBillingStatusInputSchema = usageContextBaseSchema.pick({
  service: true,
  subject: true,
});

export type ContainerBillingStatusRpcMethods = {
  getBillingMode: (
    input: z.infer<typeof containerBillingStatusInputSchema>
  ) => Promise<'shadow' | 'paid'>;
  getBillingPolicy: (
    input: z.infer<typeof containerBillingStatusInputSchema>
  ) => Promise<BillingPolicyAdmission>;
};

export function intervalId(service: string, instanceId: string, startEpochMs: number): string {
  return `${keyPart(service)}:${keyPart(instanceId)}:${startEpochMs}`;
}

function keyPart(value: string): string {
  return encodeURIComponent(value);
}

export function startIdempotencyKey(
  service: string,
  instanceId: string,
  startEpochMs: number
): string {
  return `v1:${keyPart(service)}:${keyPart(instanceId)}:${startEpochMs}:start`;
}

export function heartbeatIdempotencyKey(
  service: string,
  instanceId: string,
  startEpochMs: number,
  seq: number
): string {
  return `v1:${keyPart(service)}:${keyPart(instanceId)}:${startEpochMs}:heartbeat:${seq}`;
}

export function stopIdempotencyKey(
  service: string,
  instanceId: string,
  startEpochMs: number
): string {
  return `v1:${keyPart(service)}:${keyPart(instanceId)}:${startEpochMs}:stop`;
}

export async function usageContextFingerprint(context: UsageContext): Promise<string> {
  const parsed = usageContextSchema.parse(context);
  const canonical = JSON.stringify({
    service: parsed.service,
    instanceId: parsed.instanceId,
    sku: parsed.sku,
    subject: parsed.subject,
    actor: parsed.actor,
    onBehalfOf: parsed.onBehalfOf,
    sessionId: parsed.sessionId,
    metadata: parsed.metadata
      ? Object.fromEntries(
          Object.entries(parsed.metadata).sort(([left], [right]) => left.localeCompare(right))
        )
      : undefined,
  });
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}
