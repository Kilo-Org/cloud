import { z } from 'zod';

import { securityFindingPayloadShape, securityLifecyclePayloadShape } from './notification-events';
import { nonEmptyStringSchema } from './non-empty-string';
import {
  accountSecurityEventSchema,
  cloudAgentSessionRaiseShape,
  pushDataSchema,
} from './push-data';
import { spendAlertRuleKindSchema } from '@kilocode/app-shared/organizations';
import { securityFindingNotificationKindSchema } from '@kilocode/app-shared/security-agent';
import { refineSpendAlertScope, spendAlertScopeShape } from './spend-alert-scope';

// Internal worker routes shared by the web client and the notifications worker.
export const NOTIFICATIONS_DISPATCH_PATH = '/internal/v1/dispatch';
export const NOTIFICATIONS_GLANCEABLE_REFRESH_PATH = '/internal/v1/glanceable-refresh';
// The pre-localized copy a producer may attach to a push.
// Old producers omit these; remove the optionals when every producer sends keys.
const i18nCopyFields = {
  i18nKey: nonEmptyStringSchema.optional(),
  i18nParams: z.record(z.string(), z.string()).optional(),
};

// ── push delivery outcome vocabulary ────────────────────────────────
//
// The suppression and failure states a push dispatch can report. Declared
// once here; each RPC schema below adds only the states its own response can
// carry, so a renamed or new shared state is a single edit. A state one
// schema adds on top of these tuples gets the same treatment: the
// `RATE_LIMIT_SUPPRESSED_REASON` constant below is declared once and named at
// every use, so a rename cannot leave one RPC response behind.

// Reported by every RPC that sends a push.
const DELIVERY_OUTCOME_REASONS = [
  'suppressed_presence',
  'suppressed_preference',
  'no_tokens',
  'duplicate',
  'failed',
] as const;
type DeliveryOutcomeReason = (typeof DELIVERY_OUTCOME_REASONS)[number];

// Reported by the per-recipient result and the dispatch outcome only. The
// agent-session RPC folds both into `failed`.
const CHANNEL_DELIVERY_OUTCOME_REASONS = ['suppressed_expired', 'suppressed_access'] as const;
type ChannelDeliveryOutcomeReason = (typeof CHANNEL_DELIVERY_OUTCOME_REASONS)[number];

// Reported by the dispatch outcome and the agent-session response: a dispatch
// attempt that fails the sliding-window rate-limit check.
const RATE_LIMIT_SUPPRESSED_REASON = 'suppressed_rate_limit' as const;

// The cloud-agent and session-ready responses report the shared
// `suppressed_preference` as-is, spell the shared `failed` outcome
// `dispatch_failed`, and add `missing_session`, which no dispatch reports.
// The `satisfies` keeps the shared member tied to the vocabulary above.
const CLOUD_AGENT_MISSING_SESSION_REASON = 'missing_session' as const;
const CLOUD_AGENT_DISPATCH_FAILED_REASON = 'dispatch_failed' as const;
const CLOUD_AGENT_SESSION_REASONS = [
  CLOUD_AGENT_MISSING_SESSION_REASON,
  CLOUD_AGENT_DISPATCH_FAILED_REASON,
  'suppressed_preference' satisfies DeliveryOutcomeReason,
] as const;

// Discriminated-union members that carry no payload. A generic parameter keeps
// each variant's own `kind` literal so `DispatchPushOutcome` stays discriminated.
function payloadFreeOutcome<
  const K extends
    | Exclude<DeliveryOutcomeReason, 'failed'>
    | ChannelDeliveryOutcomeReason
    | typeof RATE_LIMIT_SUPPRESSED_REASON,
>(kind: K) {
  return z.object({ kind: z.literal(kind) });
}

// ── per-recipient delivery result ────────────────────────────────────

export const perRecipientOutcomeSchema = z.enum([
  'delivered',
  ...DELIVERY_OUTCOME_REASONS,
  ...CHANNEL_DELIVERY_OUTCOME_REASONS,
]);
export type PerRecipientOutcome = z.infer<typeof perRecipientOutcomeSchema>;

export const perRecipientResultSchema = z.object({
  userId: nonEmptyStringSchema,
  outcome: perRecipientOutcomeSchema,
  // Stable, content-free failure classification (e.g. 'expo_ticket_rejected'),
  // populated by the internal dispatch path for `failed` outcomes. Optional:
  // older workers and the conversation push path omit it.
  reason: z.string().optional(),
});
export type PerRecipientResult = z.infer<typeof perRecipientResultSchema>;

/** The internal `/internal/v1/dispatch` endpoint's per-recipient breakdown. */
export const internalDispatchResponseSchema = z.object({
  perRecipient: z.array(perRecipientResultSchema),
});
export type InternalDispatchResponse = z.infer<typeof internalDispatchResponseSchema>;

// ── badge HTTP routes ───────────────────────────────────────────────

export const badgeBucketSchema = nonEmptyStringSchema;
export type BadgeBucket = z.infer<typeof badgeBucketSchema>;

const badgeCountSchema = z.number().int().nonnegative();

export const badgeCountRowSchema = z.object({
  badgeBucket: badgeBucketSchema,
  badgeCount: badgeCountSchema,
});
export type BadgeCountRow = z.infer<typeof badgeCountRowSchema>;

export const listBadgesResponseSchema = z.object({
  buckets: z.array(badgeCountRowSchema),
});
export type ListBadgesResponse = z.infer<typeof listBadgesResponseSchema>;

export const markBadgeReadInputSchema = z.object({
  badgeBucket: badgeBucketSchema,
});
export type MarkBadgeReadInput = z.infer<typeof markBadgeReadInputSchema>;

export const markBadgeReadResponseSchema = z.object({
  badgeCount: badgeCountSchema,
});
export type MarkBadgeReadResponse = z.infer<typeof markBadgeReadResponseSchema>;

export const clearBadgeBucketForUserInputSchema = z.object({
  userId: nonEmptyStringSchema,
  badgeBucket: badgeBucketSchema,
});
export type ClearBadgeBucketForUserInput = z.infer<typeof clearBadgeBucketForUserInputSchema>;

export const clearBadgeBucketForUserOutputSchema = markBadgeReadResponseSchema;
export type ClearBadgeBucketForUserOutput = z.infer<typeof clearBadgeBucketForUserOutputSchema>;

// ── sendCloudAgentSessionNotification ───────────────────────────────

export const cloudAgentSessionPushStatusSchema = z.enum(['completed', 'failed', 'interrupted']);
export type CloudAgentSessionPushStatus = z.infer<typeof cloudAgentSessionPushStatusSchema>;

export const sendCloudAgentSessionNotificationInputSchema = z.object({
  userId: nonEmptyStringSchema,
  cliSessionId: nonEmptyStringSchema,
  executionId: nonEmptyStringSchema,
  status: cloudAgentSessionPushStatusSchema,
  body: z.string(),
  suppressIfViewingSession: z.boolean().optional(),
  ...cloudAgentSessionRaiseShape,
  ...i18nCopyFields,
});
export type SendCloudAgentSessionNotificationParams = z.infer<
  typeof sendCloudAgentSessionNotificationInputSchema
>;

export const sendCloudAgentSessionNotificationOutputSchema = z.object({
  dispatched: z.boolean(),
  reason: z.enum(CLOUD_AGENT_SESSION_REASONS).optional(),
});
export type SendCloudAgentSessionNotificationResult = z.infer<
  typeof sendCloudAgentSessionNotificationOutputSchema
>;

// Aggregate refresh requests carry identity plus the optional hint lists; the server reads current status and scope.

/**
 * The refresh hint lists, declared once so the input schema and the subset
 * rule below read the same set. The rule derives its field list from these
 * keys, so a new hint list is subset-checked without a second edit and a
 * dropped or renamed one cannot leave the rule checking a stale name.
 */
const refreshGlanceableSessionsHintShape = {
  /**
   * The subset of `cliSessionIds` whose change moved a session into or out of
   * the `permission` status. `needsApproval` gates the Approve control on the
   * locked/background surfaces, so the delivery window may not defer those
   * scopes. The caller is the one that saw the previous status; the server
   * cannot read a past status. Naming the sessions lets the server exempt only
   * the scope that actually moved: one batch can span the personal scope and
   * several organizations, and exempting all of them would wake devices that
   * had no approval change.
   */
  approvalChangedSessionIds: z.array(nonEmptyStringSchema).optional(),
  /**
   * Sessions in `cliSessionIds` whose refresh must not happen unless a session
   * card follows them. The ingest service refreshes the card content after it
   * persists a new summary; a session nobody follows would otherwise pay for a
   * whole snapshot build. The notifications side checks the follow with one
   * indexed read and skips this call when none of the named sessions is
   * followed. Omitting the field keeps the previous behavior.
   */
  cardFollowSessionIds: z.array(nonEmptyStringSchema).optional(),
};

/** The hint lists' own keys, so the rule below reads the same declaration. */
type RefreshHintField = keyof typeof refreshGlanceableSessionsHintShape;
const REFRESH_HINT_FIELDS = Object.keys(
  refreshGlanceableSessionsHintShape
) as readonly RefreshHintField[];

/** The aggregate refresh request: identity plus the hint lists above. */
const refreshGlanceableSessionsInputShape = z.object({
  userId: nonEmptyStringSchema,
  cliSessionIds: z.array(nonEmptyStringSchema).min(1),
  ...refreshGlanceableSessionsHintShape,
});

/**
 * Both hint lists name sessions the refresh already carries. An id outside
 * `cliSessionIds` names no session in this batch, and the server resolves such
 * an id to the personal scope, so an out-of-batch approval hint would exempt
 * the wrong scope from the delivery window. Reject it instead of acting on it.
 * Omitted lists parse as before, and duplicates stay allowed (the server
 * treats each list as a set).
 */
function refineRefreshSessionSubset(
  data: z.infer<typeof refreshGlanceableSessionsInputShape>,
  ctx: z.RefinementCtx
): void {
  const batch = new Set(data.cliSessionIds);
  for (const field of REFRESH_HINT_FIELDS) {
    const ids = data[field];
    if (!ids) continue;
    ids.forEach((id, index) => {
      if (batch.has(id)) return;
      ctx.addIssue({
        code: 'custom',
        path: [field, index],
        message: 'each entry must name a session in cliSessionIds',
      });
    });
  }
}

export const refreshGlanceableSessionsInputSchema = refreshGlanceableSessionsInputShape.superRefine(
  refineRefreshSessionSubset
);
export type RefreshGlanceableSessionsParams = z.infer<typeof refreshGlanceableSessionsInputSchema>;

// ── glanceable scope refresh (POST /internal/v1/glanceable-refresh) ──
//
// Identity only: the notifications worker reads the scope's activity rows and
// builds the snapshot itself. Registering a replacement iOS activity token
// retires the previous live row, and only a refresh sends the retired token its
// `end`, so the web router asks for one at registration instead of waiting for
// the next agent-session transition to drive a delivery pass.

/** The user/organization scope a glanceable snapshot covers. */
export const glanceableScopeSchema = z.object({
  userId: nonEmptyStringSchema,
  organizationId: nonEmptyStringSchema.nullable(),
});
export type GlanceableScope = z.infer<typeof glanceableScopeSchema>;

export const glanceableScopeRefreshRequestSchema = glanceableScopeSchema;
export type GlanceableScopeRefreshRequest = GlanceableScope;

// ── sendSessionReadyNotification ────────────────────────────────────

export const sendSessionReadyNotificationInputSchema = z.object({
  userId: nonEmptyStringSchema,
  cliSessionId: nonEmptyStringSchema,
  title: z.string().optional(),
});
export type SendSessionReadyNotificationParams = z.infer<
  typeof sendSessionReadyNotificationInputSchema
>;

export const sendSessionReadyNotificationOutputSchema =
  sendCloudAgentSessionNotificationOutputSchema;
export type SendSessionReadyNotificationResult = z.infer<
  typeof sendSessionReadyNotificationOutputSchema
>;

// ── sendAgentSessionNotification ────────────────────────────────────
//
// Agent-callable push for an explicit `notify_user` tool call. Resolved
// session-side (no title supplied by callers). Sibling RPC to
// `sendCloudAgentSessionNotification`; intentionally not folded into that
// RPC so the existing completed/failed/interrupted enum stays unchanged.

// Shared with session ingest's `agent_notification` item schema; declared once
// here so the RPC and ingest limits cannot drift.
export const AGENT_SESSION_NOTIFICATION_ID_MAX_LENGTH = 64;
export const AGENT_SESSION_NOTIFICATION_MESSAGE_MAX_LENGTH = 500;

export const sendAgentSessionNotificationInputSchema = z.object({
  userId: nonEmptyStringSchema,
  cliSessionId: nonEmptyStringSchema,
  notificationId: nonEmptyStringSchema.max(AGENT_SESSION_NOTIFICATION_ID_MAX_LENGTH),
  message: nonEmptyStringSchema.max(AGENT_SESSION_NOTIFICATION_MESSAGE_MAX_LENGTH),
});
export type SendAgentSessionNotificationParams = z.infer<
  typeof sendAgentSessionNotificationInputSchema
>;

export const sendAgentSessionNotificationReasonSchema = z.enum([
  'not_found',
  ...DELIVERY_OUTCOME_REASONS,
  RATE_LIMIT_SUPPRESSED_REASON,
]);
export type SendAgentSessionNotificationReason = z.infer<
  typeof sendAgentSessionNotificationReasonSchema
>;

export const sendAgentSessionNotificationOutputSchema = z.object({
  dispatched: z.boolean(),
  reason: sendAgentSessionNotificationReasonSchema.optional(),
});
export type SendAgentSessionNotificationResult = z.infer<
  typeof sendAgentSessionNotificationOutputSchema
>;

// ── dispatchPush (internal DO RPC) ──────────────────────────────────

export const agentBriefingDispatchWindowSchema = z.object({
  localDate: z.string().date(),
  expiresAt: z.string().datetime(),
});

export const dispatchPushInputSchema = z.object({
  userId: nonEmptyStringSchema,
  presenceContext: nonEmptyStringSchema.nullable(),
  idempotencyKey: nonEmptyStringSchema,
  agentBriefing: agentBriefingDispatchWindowSchema.optional(),
  badge: z
    .object({
      badgeBucket: badgeBucketSchema,
      delta: z.number().int(),
    })
    .nullable(),
  push: z.object({
    title: z.string(),
    body: z.string(),
    data: pushDataSchema,
    sound: z.union([z.literal('default'), z.null()]).optional(),
    priority: z.enum(['default', 'high']).optional(),
    ...i18nCopyFields,
  }),
  // Optional per-call rate limit (sliding window). When set, the DO checks
  // the sliding window after idempotency/presence and before the Expo send;
  // an attempt that fails the check returns `suppressed_rate_limit` and
  // records its idempotency key with that outcome so replays dedup.
  rateLimit: z
    .object({
      key: nonEmptyStringSchema,
      limit: z.number().int().positive(),
      windowSeconds: z.number().int().positive(),
    })
    .optional(),
});
export type DispatchPushInput = z.infer<typeof dispatchPushInputSchema>;

export const dispatchPushOutcomeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('delivered'), tokenCount: z.number().int().nonnegative() }),
  payloadFreeOutcome('suppressed_presence'),
  payloadFreeOutcome(RATE_LIMIT_SUPPRESSED_REASON),
  payloadFreeOutcome('suppressed_preference'),
  payloadFreeOutcome('suppressed_expired'),
  payloadFreeOutcome('suppressed_access'),
  payloadFreeOutcome('no_tokens'),
  payloadFreeOutcome('duplicate'),
  z.object({ kind: z.literal('failed'), error: z.string() }),
]);
export type DispatchPushOutcome = z.infer<typeof dispatchPushOutcomeSchema>;

/**
 * The dispatch outcome's discriminator set is the shared delivery vocabulary
 * plus `delivered`, and nothing else. The builder above catches a reason
 * renamed in the tuples; this catches one dropped from or added to the union,
 * so the hand-written member list above cannot drift from that vocabulary.
 *
 * The check is an ambient declaration, so it compiles away: it emits no
 * runtime value and adds nothing to the exported type. It stays module-local,
 * so it never reaches the published schema entry, and it is still "used" for
 * `noUnusedLocals` in the `apps/extension` program, which reaches this file
 * through `@kilocode/trpc`'s published `.d.ts` and
 * `@kilocode/notifications/schemas`.
 */
type SameUnion<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type AssertTrue<T extends true> = T;
declare const _dispatchPushOutcomeVocabularyChecked: AssertTrue<
  SameUnion<
    DispatchPushOutcome['kind'],
    | 'delivered'
    | DeliveryOutcomeReason
    | ChannelDeliveryOutcomeReason
    | typeof RATE_LIMIT_SUPPRESSED_REASON
  >
>;

// ── internal dispatch (POST /internal/v1/dispatch) ─────────────────

/**
 * The batch-recipient contract every dispatch request that fans a push out to
 * several users shares: one addressable recipient or more, each a non-empty id.
 * Declared once, so the non-empty-id and non-empty-batch rules cannot be
 * changed in one request and left behind in another.
 */
const recipientUserIdsSchema = z.array(nonEmptyStringSchema).min(1);

export const internalDispatchLowBalanceRequestSchema = z.object({
  kind: z.literal('low_balance'),
  recipientUserIds: recipientUserIdsSchema,
  organizationId: nonEmptyStringSchema,
  organizationName: nonEmptyStringSchema,
  minimumBalanceUsd: z.number().nonnegative(),
});
export type InternalDispatchLowBalanceRequest = z.infer<
  typeof internalDispatchLowBalanceRequestSchema
>;

/**
 * Spend-alert dispatch. `organizationId` is present only for an
 * `organization` scope; a `personal` scope carries the user's own spend and
 * nothing else. The dispatcher builds the push destination from these two
 * fields, so a scope and an id that disagree would route the tap to the wrong
 * spend view; the refinement refuses that before a push exists. `dedupeKey` is
 * the outbox row's identity, which carries the firing episode: it joins the
 * idempotency key alongside the alert kind and threshold, so a condition that
 * clears and crosses again inside the channel's idempotency window is a new
 * alert rather than a collapsed duplicate.
 */
export const internalDispatchSpendAlertRequestSchema = z
  .object({
    kind: z.literal('spend_alert'),
    recipientUserIds: recipientUserIdsSchema,
    ...spendAlertScopeShape,
    alertKind: spendAlertRuleKindSchema,
    scopeName: nonEmptyStringSchema,
    amountUsd: z.number().nonnegative(),
    thresholdUsd: z.number().nonnegative(),
    dedupeKey: nonEmptyStringSchema,
  })
  .superRefine(refineSpendAlertScope);
export type InternalDispatchSpendAlertRequest = z.infer<
  typeof internalDispatchSpendAlertRequestSchema
>;

export const internalDispatchSecurityFindingRequestSchema = z.object({
  kind: z.literal('security_finding'),
  recipientUserId: nonEmptyStringSchema,
  notificationId: nonEmptyStringSchema,
  ...securityFindingPayloadShape,
  notificationKind: securityFindingNotificationKindSchema,
  severity: nonEmptyStringSchema,
  repoFullName: nonEmptyStringSchema,
  title: nonEmptyStringSchema,
  ghsaId: nonEmptyStringSchema.nullable().optional(),
});
export type InternalDispatchSecurityFindingRequest = z.infer<
  typeof internalDispatchSecurityFindingRequestSchema
>;

// The event vocabulary is the shared schema from `notification-events.ts`
// (the same one the `security_lifecycle` push variant in `push-data.ts`
// uses); it is exported to package consumers from `notification-events`.

export const internalDispatchSecurityLifecycleRequestSchema = z.object({
  kind: z.literal('security_lifecycle'),
  ...securityLifecyclePayloadShape,
  recipientUserIds: recipientUserIdsSchema,
});
export type InternalDispatchSecurityLifecycleRequest = z.infer<
  typeof internalDispatchSecurityLifecycleRequestSchema
>;

export const internalDispatchAgentBriefingRequestSchema = agentBriefingDispatchWindowSchema.extend({
  kind: z.literal('agent_briefing'),
  userId: nonEmptyStringSchema,
});
export type InternalDispatchAgentBriefingRequest = z.infer<
  typeof internalDispatchAgentBriefingRequestSchema
>;

/**
 * Bound on the short request labels an account-security notice shows: a
 * browser and operating system ("Chrome on macOS") or a city and country.
 */
const ACCOUNT_SECURITY_LABEL_MAX_LENGTH = 120;

const accountSecurityLabelSchema = nonEmptyStringSchema
  .max(ACCOUNT_SECURITY_LABEL_MAX_LENGTH)
  .nullable();

/** Double quote marks, straight and curly, and guillemets and corner brackets. */
const QUOTE_MARKS = /["“”„‟«»「」『』]/g;

/**
 * A name with every double quote mark replaced by an apostrophe. The copy
 * that repeats a name a device chose for itself quotes it, and a quote mark
 * inside the name could close that quote early and add words that read as
 * Kilo's own.
 */
export function replaceQuoteMarks(name: string): string {
  return name.replace(QUOTE_MARKS, "'");
}

/**
 * Who took the action an account-security notice reports. The owner's own
 * request carries the device and approximate location, each null when the
 * request did not say. A device sign-in whose requesting device named itself
 * carries that name alone, which the push repeats quoted and attributed to
 * the device, with no quote mark inside it. An action by Kilo support carries
 * nothing about the staff member's request.
 */
export const accountSecurityOriginSchema = z.discriminatedUnion('actor', [
  z.object({
    actor: z.literal('owner'),
    device: accountSecurityLabelSchema,
    location: accountSecurityLabelSchema,
  }),
  z.object({
    actor: z.literal('self_named_device'),
    name: nonEmptyStringSchema
      .max(ACCOUNT_SECURITY_LABEL_MAX_LENGTH)
      .refine(name => replaceQuoteMarks(name) === name, 'name contains a quote mark'),
  }),
  z.object({ actor: z.literal('support') }),
]);
export type AccountSecurityOrigin = z.infer<typeof accountSecurityOriginSchema>;

/**
 * Account-security notice for one account owner. `idempotencyKey` is derived
 * by the producer from the event (a credential id, a request id, a session and
 * a time bucket), so a repeated dispatch of one event collapses to one push.
 * The push names the origin only in full previews.
 */
export const internalDispatchAccountSecurityRequestSchema = z.object({
  kind: z.literal('account_security'),
  recipientUserId: nonEmptyStringSchema,
  event: accountSecurityEventSchema,
  idempotencyKey: nonEmptyStringSchema.max(200),
  origin: accountSecurityOriginSchema,
});
export type InternalDispatchAccountSecurityRequest = z.infer<
  typeof internalDispatchAccountSecurityRequestSchema
>;

export const internalDispatchRequestSchema = z.discriminatedUnion('kind', [
  internalDispatchLowBalanceRequestSchema,
  internalDispatchSpendAlertRequestSchema,
  internalDispatchSecurityFindingRequestSchema,
  internalDispatchSecurityLifecycleRequestSchema,
  internalDispatchAgentBriefingRequestSchema,
  internalDispatchAccountSecurityRequestSchema,
]);
export type InternalDispatchRequest = z.infer<typeof internalDispatchRequestSchema>;
