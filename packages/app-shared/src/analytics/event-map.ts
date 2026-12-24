/**
 * Shared typed analytics event map and catalog contract (P1-A-07a / DEC-05).
 * See `docs/analytics-event-catalog.md` for the operational contract.
 *
 * One `.strict()` Zod schema per event name, so unknown keys fail and property
 * values stay enum strings, bounded currency codes, non-negative numbers, and
 * booleans. `AnalyticsEventMap` is inferred from the schemas and drives the
 * typed capture helpers in the web and mobile apps and the durable-outbox
 * insert validation (packages/db).
 *
 * New event names are snake_case; `LEGACY_EVENT_NAMES` is the frozen exemption
 * set. Legacy payloads keep their exact current shapes. New terminal outcome
 * events (`*_settled`) carry the DEC-05 base fields.
 */
import { z } from 'zod';

import type { SecurityCommandType } from '@kilocode/app-shared/security-agent';

import { KILO_PASS_TIERS } from '../commerce/kilo-pass-tier-values';
import { ORGANIZATION_ROLES } from '../organizations/roles';
import { PR_INTENTS } from '../pr-review/intent-fingerprint';
import { isProhibitedPropertyKey, normalizePropertyKey } from './privacy';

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

// Kilo Pass and KiloClaw web/mobile event vocabularies. Producers import these
// tuples instead of re-declaring local string unions that drift from the schema.
export const KILO_PASS_PURCHASE_CHANNELS = ['stripe'] as const;
export const KILO_PASS_PURCHASE_CADENCES = ['monthly', 'yearly'] as const;
export const KILO_PASS_PURCHASE_KINDS = ['initial', 'renewal', 'upgrade', 'unknown'] as const;
export const CLAW_WEATHER_LOCATION_SOURCES = ['browser', 'text'] as const;

export type KiloPassPurchaseKind = (typeof KILO_PASS_PURCHASE_KINDS)[number];
export type ClawWeatherLocationSource = (typeof CLAW_WEATHER_LOCATION_SOURCES)[number];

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
export { PR_INTENTS };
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

// SSH client outcomes. Every value is a closed allowlist: the events carry no
// host, username, connection target, command, path, or key material.
export const SSH_AUTH_METHODS = ['password', 'key', 'keyboard_interactive'] as const;
export const SSH_FAILURE_CATEGORIES = [
  'none',
  'unknown',
  'network',
  'timeout',
  'channel_closed',
  'auth_failed',
  'auth_cancelled',
  'host_key_rejected',
  'unsupported_algorithm',
  'key_parse',
  'wrong_passphrase',
  'protocol',
  'key_generation',
  'not_found',
  'permission_denied',
  'cancelled',
  'forwarding',
  'local_io',
  'invalid_export',
  'output_limit',
  'disconnected',
  'user',
  'key_missing',
  'host_missing',
  'unavailable',
] as const;
export const SSH_OPERATION_OUTCOMES = ['completed', 'failed', 'cancelled'] as const;
export const SSH_RECONNECT_OUTCOMES = [
  'succeeded',
  'failed',
  'requires_input',
  'abandoned',
] as const;
export const SSH_TRANSFER_DIRECTIONS = ['upload', 'download'] as const;
export const SSH_FORWARD_DIRECTIONS = ['local', 'remote'] as const;
export const SSH_TERMINAL_OUTCOMES = ['connected', 'stopped', 'exited', 'failed'] as const;

export type SshAuthMethod = (typeof SSH_AUTH_METHODS)[number];
export type SshFailureCategory = (typeof SSH_FAILURE_CATEGORIES)[number];
export type SshOperationOutcome = (typeof SSH_OPERATION_OUTCOMES)[number];
export type SshReconnectOutcome = (typeof SSH_RECONNECT_OUTCOMES)[number];
export type SshTransferDirection = (typeof SSH_TRANSFER_DIRECTIONS)[number];
export type SshForwardDirection = (typeof SSH_FORWARD_DIRECTIONS)[number];
export type SshTerminalOutcome = (typeof SSH_TERMINAL_OUTCOMES)[number];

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

export const SSH_CONNECT_SUCCEEDED_EVENT = 'ssh_connect_succeeded';
export const SSH_CONNECT_FAILED_EVENT = 'ssh_connect_failed';
export const SSH_RECONNECT_EVENT = 'ssh_reconnect';
export const SSH_SFTP_TRANSFER_EVENT = 'ssh_sftp_transfer';
export const SSH_FORWARD_STARTED_EVENT = 'ssh_forward_started';
export const SSH_FORWARD_FAILED_EVENT = 'ssh_forward_failed';
export const SSH_EXPORT_EVENT = 'ssh_export';
export const SSH_IMPORT_EVENT = 'ssh_import';
export const SSH_SANDBOX_TERMINAL_EVENT = 'ssh_sandbox_terminal';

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
  // Dual-client shape: mobile sends the legacy empty payload; web sends the
  // bounded post-commit Stripe summary. Both arms are strict.
  [KILO_PASS_PURCHASE_COMPLETED_EVENT]: z.union([
    z.object({}).strict(),
    z
      .object({
        channel: z.enum(KILO_PASS_PURCHASE_CHANNELS),
        tier: z.enum(KILO_PASS_TIERS),
        cadence: z.enum(KILO_PASS_PURCHASE_CADENCES),
        purchase_kind: z.enum(KILO_PASS_PURCHASE_KINDS),
        amount_paid_usd: z.number().nonnegative(),
        currency: z.string().regex(/^[a-z]{3}$/), // three-letter lowercase ISO 4217 currency code
        livemode: z.boolean(),
      })
      .strict(),
  ]),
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

  // Web sends the bounded selection source; mobile sends no properties.
  [CLAW_WEATHER_LOCATION_SELECTED_EVENT]: z
    .object({
      source: z.enum(CLAW_WEATHER_LOCATION_SOURCES).optional(),
    })
    .strict(),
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

  // --- SSH client events (closed allowlists only) ---
  // `category` is the failure category, `none` when the event is an outcome
  // that did not fail. `authMethod` is the credential type, never a value.
  [SSH_CONNECT_SUCCEEDED_EVENT]: z
    .object({
      category: z.enum(SSH_FAILURE_CATEGORIES),
      authMethod: z.enum(SSH_AUTH_METHODS),
    })
    .strict(),
  [SSH_CONNECT_FAILED_EVENT]: z
    .object({
      category: z.enum(SSH_FAILURE_CATEGORIES),
      authMethod: z.enum(SSH_AUTH_METHODS),
    })
    .strict(),
  [SSH_RECONNECT_EVENT]: z
    .object({
      outcome: z.enum(SSH_RECONNECT_OUTCOMES),
    })
    .strict(),
  [SSH_SFTP_TRANSFER_EVENT]: z
    .object({
      direction: z.enum(SSH_TRANSFER_DIRECTIONS),
      outcome: z.enum(SSH_OPERATION_OUTCOMES),
      category: z.enum(SSH_FAILURE_CATEGORIES),
    })
    .strict(),
  [SSH_FORWARD_STARTED_EVENT]: z
    .object({
      direction: z.enum(SSH_FORWARD_DIRECTIONS),
      category: z.enum(SSH_FAILURE_CATEGORIES),
    })
    .strict(),
  [SSH_FORWARD_FAILED_EVENT]: z
    .object({
      direction: z.enum(SSH_FORWARD_DIRECTIONS),
      category: z.enum(SSH_FAILURE_CATEGORIES),
    })
    .strict(),
  [SSH_EXPORT_EVENT]: z
    .object({
      outcome: z.enum(SSH_OPERATION_OUTCOMES),
      category: z.enum(SSH_FAILURE_CATEGORIES),
    })
    .strict(),
  [SSH_IMPORT_EVENT]: z
    .object({
      outcome: z.enum(SSH_OPERATION_OUTCOMES),
      category: z.enum(SSH_FAILURE_CATEGORIES),
    })
    .strict(),
  [SSH_SANDBOX_TERMINAL_EVENT]: z
    .object({
      outcome: z.enum(SSH_TERMINAL_OUTCOMES),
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

const NO_CARVE_OUTS: ReadonlySet<string> = new Set();

/** The zod definition fields the closed-enum check reads, matching the probe
 *  `event-map.test.ts` uses. */
type ZodDefProbe = {
  type?: string;
  shape?: Record<string, z.ZodType>;
  innerType?: z.ZodType;
  options?: readonly z.ZodType[];
};

/** Reads a schema's definition. Zod exposes no public accessor for it, so the
 *  cast is the only way to inspect the field kinds this module classifies. */
function defOf(schema: z.ZodType): ZodDefProbe {
  return (schema as unknown as { _def: ZodDefProbe })._def;
}

/** Whether `schema` accepts only a fixed set of literal values, so a payload
 *  value under that key can never be free text. Optional, nullable, default
 *  and readonly wrappers are unwrapped; a `z.string()` or any other open
 *  schema is not a closed enum. */
function isClosedEnum(schema: z.ZodType): boolean {
  const def = defOf(schema);
  switch (def.type) {
    case 'enum':
    case 'literal':
      return true;
    case 'union':
      return def.options !== undefined && def.options.length > 0 && def.options.every(isClosedEnum);
    case 'optional':
    case 'nullable':
    case 'default':
    case 'readonly':
      return def.innerType !== undefined && isClosedEnum(def.innerType);
    default:
      return false;
  }
}

/**
 * The deny-list terms a schema declares as a closed enum —
 * `auth_method` on the SSH connect events. Keyed by event name so runtime
 * redaction allows them only there: the same key on another event, on a
 * free-text property carrying that name, or on an uncataloged dynamic payload
 * is still scrubbed.
 */
export function deriveDenyListCarveOuts(
  schemas: Record<string, z.ZodType>
): ReadonlyMap<string, ReadonlySet<string>> {
  return new Map(
    Object.entries(schemas).flatMap(([name, schema]) => {
      const { type, shape } = defOf(schema);
      if (type !== 'object' || !shape) {
        return [];
      }
      const carvedOut = Object.entries(shape)
        .filter(([key, value]) => isProhibitedPropertyKey(key) && isClosedEnum(value))
        .map(([key]) => normalizePropertyKey(key));
      return carvedOut.length === 0 ? [] : [[name, new Set(carvedOut)] as const];
    })
  );
}

/** Deny-list carve-outs of the cataloged events, derived from their schemas. */
export const ANALYTICS_DENY_LIST_CARVE_OUTS: ReadonlyMap<
  string,
  ReadonlySet<string>
> = deriveDenyListCarveOuts(ANALYTICS_EVENT_SCHEMAS);

/** The deny-list terms `name`'s schema declares, empty for every other event. */
export function analyticsCarveOutKeys(name: string): ReadonlySet<string> {
  return ANALYTICS_DENY_LIST_CARVE_OUTS.get(name) ?? NO_CARVE_OUTS;
}

/** Inferred event-name → payload type map. */
export type AnalyticsEventMap = {
  [K in keyof typeof ANALYTICS_EVENT_SCHEMAS]: z.infer<(typeof ANALYTICS_EVENT_SCHEMAS)[K]>;
};

/** Event names that deliver via the durable outbox (terminal outcomes only). */
export type TerminalOutcomeEventName = (typeof TERMINAL_PHASE_EVENTS)[number];

/** Event names that deliver best-effort as accepted-phase metadata. */
export type AcceptedPhaseEventName = Exclude<keyof AnalyticsEventMap, TerminalOutcomeEventName>;

/** Minimal browser PostHog client shape used by the catalog capture helper. */
export type CatalogClientCapture = {
  capture(event: string, properties?: Record<string, unknown>): unknown;
};

/** Minimal server PostHog client shape used by the catalog capture helper. */
export type CatalogServerCaptureClient = {
  capture(input: {
    distinctId: string;
    event: string;
    properties?: Record<string, unknown>;
  }): unknown;
};

/**
 * Validates `properties` against the catalog schema for `event`, then forwards
 * to a browser PostHog client. Invalid payloads are dropped without throwing.
 * Empty payloads keep the SDK's one-argument call shape.
 */
export function captureCatalogClientEvent<K extends keyof AnalyticsEventMap>(
  client: CatalogClientCapture | null | undefined,
  event: K,
  properties?: AnalyticsEventMap[K]
): boolean {
  if (!client) {
    return false;
  }
  const parsed = ANALYTICS_EVENT_SCHEMAS[event].safeParse(properties ?? {});
  if (!parsed.success) {
    return false;
  }
  const payload = parsed.data as Record<string, unknown>;
  if (Object.keys(payload).length === 0) {
    client.capture(event);
  } else {
    client.capture(event, payload);
  }
  return true;
}

/**
 * Validates `properties` against the catalog schema for `event`, then forwards
 * to a server PostHog client. Invalid payloads are dropped without throwing.
 * Capture errors from the client propagate so callers keep their Sentry
 * exception handling around the capture boundary.
 */
export function captureCatalogServerEvent<K extends keyof AnalyticsEventMap>(
  client: CatalogServerCaptureClient,
  event: K,
  distinctId: string,
  properties?: AnalyticsEventMap[K]
): boolean;
export function captureCatalogServerEvent<K extends keyof AnalyticsEventMap>(
  client: CatalogServerCaptureClient,
  event: K,
  input: { distinctId: string; properties?: AnalyticsEventMap[K] }
): boolean;
export function captureCatalogServerEvent<K extends keyof AnalyticsEventMap>(
  client: CatalogServerCaptureClient,
  event: K,
  distinctIdOrInput: string | { distinctId: string; properties?: AnalyticsEventMap[K] },
  maybeProperties?: AnalyticsEventMap[K]
): boolean {
  const distinctId =
    typeof distinctIdOrInput === 'string' ? distinctIdOrInput : distinctIdOrInput.distinctId;
  const properties =
    typeof distinctIdOrInput === 'string' ? maybeProperties : distinctIdOrInput.properties;
  const parsed = ANALYTICS_EVENT_SCHEMAS[event].safeParse(properties ?? {});
  if (!parsed.success) {
    return false;
  }
  client.capture({
    distinctId,
    event,
    properties: parsed.data,
  });
  return true;
}
