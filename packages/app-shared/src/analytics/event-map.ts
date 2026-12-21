/**
 * Shared typed analytics event map and catalog contract (P1-A-07a / DEC-05).
 * See `docs/analytics-event-catalog.md` for the operational contract.
 *
 * One `.strict()` Zod schema per event name, so unknown keys fail and property
 * values stay enum strings, numbers, and booleans. `AnalyticsEventMap` is
 * inferred from the schemas and drives the typed capture helpers in the web and
 * mobile apps and the durable-outbox insert validation (packages/db).
 *
 * New event names are snake_case; `LEGACY_EVENT_NAMES` is the frozen exemption
 * set. Legacy payloads keep their exact current shapes. New terminal outcome
 * events (`*_settled`) carry the DEC-05 base fields.
 */
import { z } from 'zod';

import type { SecurityCommandType } from '@kilocode/app-shared/security-agent';

import { ORGANIZATION_ROLES } from '../organizations/roles';

// ----- shared enums -------------------------------------------------------

export const ANALYTICS_SOURCES = ['mobile', 'web', 'server'] as const;
export const ANALYTICS_OUTCOMES = [
  'completed',
  'failed',
  'no_op',
  'interrupted',
  'superseded',
  'ambiguous',
] as const;

export const ANALYTICS_SURFACES = ['cloud-agent', 'remote-session'] as const;
export const SESSION_OPENED_VIA = ['push', 'app'] as const;
export const PERMISSION_RESPONSES = ['once', 'always', 'reject'] as const;
export const FEEDBACK_SENTIMENTS = ['positive', 'negative'] as const;
export const CONSENT_OUTCOME_ACTIONS = ['accepted', 'optional_changed', 'revoked'] as const;
export const NOTIFICATION_PERMISSION_OUTCOMES = ['granted', 'denied'] as const;
export const NOTIFICATION_TOKEN_ACTIONS = ['registered', 'unregistered'] as const;
export const PURCHASE_FAILURE_REASONS = [
  'user_cancelled',
  'payment_declined',
  'network',
  'store_unavailable',
  'validation',
  'unknown',
] as const;
export const PURCHASE_FAILURE_STEPS = [
  'initiate',
  'payment_sheet',
  'confirmation',
  'verification',
] as const;
export const UX_FAILURE_CODES = [
  'generic',
  'load_failed',
  'save_failed',
  'delete_failed',
  'network',
  'unauthorized',
  'validation',
  'not_found',
  'timeout',
  'unknown',
] as const;
export type UxFailureCode = (typeof UX_FAILURE_CODES)[number];
export const UX_FAILURE_FLOWS = [
  'auth',
  'billing',
  'byok',
  'checkout',
  'custom_routers',
  'environment_build',
  'organizations',
  'session_share',
  'sessions',
  'settings',
  'unknown',
] as const;
export type UxFailureFlow = (typeof UX_FAILURE_FLOWS)[number];
export const UX_FAILURE_STEPS = [
  'cancel',
  'connect',
  'create',
  'delete',
  'destroy',
  'load',
  'reprovision',
  'save',
  'start',
  'submit',
  'unknown',
] as const;
export type UxFailureStep = (typeof UX_FAILURE_STEPS)[number];

// Browser extension event vocabularies (shared by the extension producer and
// the analytics catalog so payload drift fails schema validation).
export const EXTENSION_SIGN_IN_SOURCES = ['device_auth', 'stored_session', 'uts'] as const;
export const EXTENSION_SIGN_OUT_REASONS = ['explicit', 'expired'] as const;
export const EXTENSION_AGENT_MODES = ['safe', 'dangerous', 'agents'] as const;

/**
 * Single authority for the app cold-start outcome vocabulary. The mobile
 * producer (apps/mobile/src/lib/startup-timing.ts) imports `StartupOutcome`
 * from this tuple via a type-only import, so adding a value here extends the
 * producer's allowed set.
 */
export const STARTUP_OUTCOMES = [
  'app',
  'login',
  'consent',
  'force-update',
  'user-error',
  'consent-error',
  'language-error',
  'restore-error',
] as const;

export type StartupOutcome = (typeof STARTUP_OUTCOMES)[number];

export const SESSION_CREATE_FAILURE_STAGES = [
  'report',
  'sandbox',
  'ownership_row',
  'registration',
  'initial_admission',
] as const;
export const SESSION_CREATE_ADMISSIONS = ['new', 'takeover'] as const;
// The four provider-review intents beyond the GitHub set belong to the
// GitLab/Bitbucket operation ledger (provider-review-router.ts); the ledger
// taxonomy and the analytics vocabulary stay one list.
export const PR_INTENTS = [
  'merge',
  'submit_review',
  'create_review_comment',
  'reply_comment',
  'add_pr_comment',
  'resolve_thread',
  'unresolve_thread',
  'enable_auto_merge',
  'disable_auto_merge',
] as const;
export const SECURITY_INTENTS = [
  'manual_sync',
  'dismiss_finding',
  'start_analysis',
  'apply_auto_remediation',
] as const;

/**
 * Ledger intent per security command type. The ledger intent names predate the
 * command tuple: the `sync` command type uses the `manual_sync` intent.
 */
export const SECURITY_INTENT_FOR_COMMAND_TYPE = {
  sync: 'manual_sync',
  dismiss_finding: 'dismiss_finding',
  start_analysis: 'start_analysis',
  apply_auto_remediation: 'apply_auto_remediation',
} as const satisfies Record<SecurityCommandType, (typeof SECURITY_INTENTS)[number]>;
export const PR_RECONCILE_RESULTS = [
  'confirmed_completed',
  'confirmed_absent',
  'unresolved',
] as const;

// ----- event name constants ------------------------------------------------

// Existing mobile events (grandfathered names, exact current shapes).
export const SESSION_VIEWED_EVENT = 'session_viewed';
export const MESSAGE_SENT_EVENT = 'message_sent';
export const SESSION_CREATED_EVENT = 'session_created';
export const PERMISSION_RESPONDED_EVENT = 'permission_responded';
export const QUESTION_ANSWERED_EVENT = 'question_answered';
export const FEEDBACK_SUBMITTED_EVENT = 'feedback_submitted';
export const ORGANIZATION_MEMBER_INVITED_EVENT = 'organization_member_invited';
export const KILO_PASS_PURCHASE_STARTED_EVENT = 'kilo_pass_purchase_started';
export const KILO_PASS_PURCHASE_COMPLETED_EVENT = 'kilo_pass_purchase_completed';
export const KILO_PASS_PURCHASE_FAILED_EVENT = 'kilo_pass_purchase_failed';
export const APP_STARTUP_EVENT = 'app_startup';

export const CLAW_WEATHER_LOCATION_SELECTED_EVENT = 'claw_weather_location_selected';
export const CLAW_WEATHER_LOCATION_SKIPPED_EVENT = 'claw_weather_location_skipped';

// Browser extension events. The extension re-exports these constants so its
// existing imports stay unchanged while the catalog remains the single source.
export const EXTENSION_SIGNED_IN_EVENT = 'extension_signed_in';
export const EXTENSION_SIGNED_OUT_EVENT = 'extension_signed_out';
export const CONVERSATION_CREATED_EVENT = 'conversation_created';
/** Daily heartbeat: at most one per signed-in user per local day, on panel open. */
export const EXTENSION_ACTIVE_EVENT = 'extension_active';

/** AppsFlyer-only mirrored event (raw string at the auth call site). */
export const LOGIN_EVENT = 'login';

// New accepted-phase privacy-minimal events (P1-A-07d). Each captures only the
// stable enum (and, for consent, boolean) outcome at the authoritative client
// or server boundary — no free text, no PII.
export const LOGOUT_EVENT = 'logout';
export const CONSENT_OUTCOME_EVENT = 'consent_outcome';
export const NOTIFICATION_PERMISSION_RESPONDED_EVENT = 'notification_permission_responded';
export const NOTIFICATION_TOKEN_UPDATED_EVENT = 'notification_token_updated';
export const ORGANIZATION_MEMBER_JOINED_EVENT = 'organization_member_joined';
export const UX_FAILURE_EVENT = 'ux_failure';

// New terminal outcome events (Wave 2 ledger settle path only).
export const SESSION_CREATE_SETTLED_EVENT = 'session_create_settled';
export const PR_OPERATION_SETTLED_EVENT = 'pr_operation_settled';
export const SECURITY_COMMAND_SETTLED_EVENT = 'security_command_settled';
export const CODE_REVIEW_SETTLED_EVENT = 'code_review_settled';
export const PURCHASE_SETTLED_EVENT = 'purchase_settled';

/**
 * Grandfathered event names that are exempt from the snake_case rule. Frozen:
 * the snake-case unit test asserts this exact set and forbids additions.
 */
export const LEGACY_EVENT_NAMES: ReadonlySet<string> = new Set([
  CLAW_WEATHER_LOCATION_SELECTED_EVENT,
  CLAW_WEATHER_LOCATION_SKIPPED_EVENT,
]);

/**
 * Terminal outcome events. Only these may be emitted by the durable outbox
 * via the ledger settle path; accepted-phase events are best-effort delivery.
 */
export const TERMINAL_PHASE_EVENTS = [
  SESSION_CREATE_SETTLED_EVENT,
  PR_OPERATION_SETTLED_EVENT,
  SECURITY_COMMAND_SETTLED_EVENT,
  CODE_REVIEW_SETTLED_EVENT,
  PURCHASE_SETTLED_EVENT,
] as const;

// ----- schemas -------------------------------------------------------------

/** Every metric field in the catalog is a non-negative integer (count or ms). */
const metric = z.number().int().nonnegative();

/** DEC-05 base fields carried by every terminal outcome event. */
const terminalBase = {
  source: z.enum(ANALYTICS_SOURCES),
  phase: z.literal('terminal'),
  outcome: z.enum(ANALYTICS_OUTCOMES),
} as const;

export const ANALYTICS_EVENT_SCHEMAS = {
  // --- existing mobile events (payloads unchanged) ---
  [SESSION_VIEWED_EVENT]: z
    .object({
      surface: z.enum(ANALYTICS_SURFACES),
      via: z.enum(SESSION_OPENED_VIA),
    })
    .strict(),
  // Mobile sends `{ surface }`; the browser extension sends `{ mode }`. Each
  // client shape is its own strict object arm, so an empty, mixed, or
  // unknown-key payload is rejected.
  [MESSAGE_SENT_EVENT]: z.union([
    z.object({ surface: z.enum(ANALYTICS_SURFACES) }).strict(),
    z.object({ mode: z.enum(EXTENSION_AGENT_MODES) }).strict(),
  ]),
  // Accepted-phase metadata, not a terminal outcome (recorded exclusion).
  [SESSION_CREATED_EVENT]: z
    .object({
      surface: z.literal('cloud-agent'),
    })
    .strict(),
  [PERMISSION_RESPONDED_EVENT]: z
    .object({
      surface: z.enum(ANALYTICS_SURFACES),
      response: z.enum(PERMISSION_RESPONSES),
    })
    .strict(),
  [QUESTION_ANSWERED_EVENT]: z
    .object({
      surface: z.enum(ANALYTICS_SURFACES),
      skipped: z.boolean(),
    })
    .strict(),
  [FEEDBACK_SUBMITTED_EVENT]: z
    .object({
      sentiment: z.enum(FEEDBACK_SENTIMENTS),
    })
    .strict(),
  [ORGANIZATION_MEMBER_INVITED_EVENT]: z
    .object({
      role: z.enum(ORGANIZATION_ROLES),
    })
    .strict(),
  [KILO_PASS_PURCHASE_STARTED_EVENT]: z.object({}).strict(),
  [KILO_PASS_PURCHASE_COMPLETED_EVENT]: z.object({}).strict(),
  [KILO_PASS_PURCHASE_FAILED_EVENT]: z
    .object({
      reason: z.enum(PURCHASE_FAILURE_REASONS).optional(),
      step: z.enum(PURCHASE_FAILURE_STEPS).optional(),
      duration_ms: metric.optional(),
    })
    .strict(),
  [APP_STARTUP_EVENT]: z
    .object({
      outcome: z.enum(STARTUP_OUTCOMES),
      auth_ready: metric.optional(),
      fonts_ready: metric.optional(),
      theme_ready: metric.optional(),
      user_ready: metric.optional(),
      consent_ready: metric.optional(),
      splash_hidden: metric.optional(),
    })
    .strict(),

  [CLAW_WEATHER_LOCATION_SELECTED_EVENT]: z.object({}).strict(),
  [CLAW_WEATHER_LOCATION_SKIPPED_EVENT]: z.object({}).strict(),

  // --- browser extension events ---
  [EXTENSION_SIGNED_IN_EVENT]: z
    .object({
      source: z.enum(EXTENSION_SIGN_IN_SOURCES),
    })
    .strict(),
  [EXTENSION_SIGNED_OUT_EVENT]: z
    .object({
      reason: z.enum(EXTENSION_SIGN_OUT_REASONS),
    })
    .strict(),
  // Mobile sends the legacy literal surface; the extension sends either no
  // payload or the agent mode. Each shape is its own strict object arm.
  [CONVERSATION_CREATED_EVENT]: z.union([
    z.object({ surface: z.literal('cloud-agent') }).strict(),
    z.object({ mode: z.enum(EXTENSION_AGENT_MODES).optional() }).strict(),
  ]),
  [EXTENSION_ACTIVE_EVENT]: z.object({}).strict(),

  // AppsFlyer-only mirrored auth event (no properties today).
  [LOGIN_EVENT]: z.object({}).strict(),

  // --- new accepted-phase privacy-minimal events (P1-A-07d) ---
  [LOGOUT_EVENT]: z.object({}).strict(),
  [CONSENT_OUTCOME_EVENT]: z
    .object({
      action: z.enum(CONSENT_OUTCOME_ACTIONS),
      optional: z.boolean(),
    })
    .strict(),
  [NOTIFICATION_PERMISSION_RESPONDED_EVENT]: z
    .object({
      outcome: z.enum(NOTIFICATION_PERMISSION_OUTCOMES),
    })
    .strict(),
  [NOTIFICATION_TOKEN_UPDATED_EVENT]: z
    .object({
      action: z.enum(NOTIFICATION_TOKEN_ACTIONS),
    })
    .strict(),
  [ORGANIZATION_MEMBER_JOINED_EVENT]: z
    .object({
      role: z.enum(ORGANIZATION_ROLES),
    })
    .strict(),
  [UX_FAILURE_EVENT]: z
    .object({
      surface: z.enum(ANALYTICS_SOURCES),
      code: z.enum(UX_FAILURE_CODES),
      flow: z.enum(UX_FAILURE_FLOWS).optional(),
      step: z.enum(UX_FAILURE_STEPS).optional(),
    })
    .strict(),

  // --- new terminal outcome events (DEC-05 base fields) ---
  [SESSION_CREATE_SETTLED_EVENT]: z
    .object({
      ...terminalBase,
      surface: z.literal('session'),
      creation_target: z.literal('cloud'),
      admission: z.enum(SESSION_CREATE_ADMISSIONS),
      failure_stage: z.enum(SESSION_CREATE_FAILURE_STAGES).optional(),
      duration_ms: metric,
      in_organization: z.boolean(),
    })
    .strict(),
  [PR_OPERATION_SETTLED_EVENT]: z
    .object({
      ...terminalBase,
      surface: z.literal('pr'),
      intent: z.enum(PR_INTENTS),
      reconcile_result: z.enum(PR_RECONCILE_RESULTS).optional(),
      duration_ms: metric,
    })
    .strict(),
  [SECURITY_COMMAND_SETTLED_EVENT]: z
    .object({
      ...terminalBase,
      surface: z.literal('security'),
      intent: z.enum(SECURITY_INTENTS),
      repo_count: metric.optional(),
      error_count: metric.optional(),
      duration_ms: metric,
    })
    .strict(),
  [CODE_REVIEW_SETTLED_EVENT]: z
    .object({
      ...terminalBase,
      surface: z.literal('code_review'),
      intent: z.enum(['manual', 'webhook']),
      duration_ms: metric,
    })
    .strict(),
  [PURCHASE_SETTLED_EVENT]: z
    .object({
      ...terminalBase,
      surface: z.literal('purchase'),
      intent: z.literal('complete_store_purchase'),
      duration_ms: metric,
    })
    .strict(),
} as const satisfies Record<string, z.ZodType>;

/** Inferred event-name → payload type map. */
export type AnalyticsEventMap = {
  [K in keyof typeof ANALYTICS_EVENT_SCHEMAS]: z.infer<(typeof ANALYTICS_EVENT_SCHEMAS)[K]>;
};

/** Event names that deliver via the durable outbox (terminal outcomes only). */
export type TerminalOutcomeEventName = (typeof TERMINAL_PHASE_EVENTS)[number];

/** Event names that deliver best-effort as accepted-phase metadata. */
export type AcceptedPhaseEventName = Exclude<keyof AnalyticsEventMap, TerminalOutcomeEventName>;
