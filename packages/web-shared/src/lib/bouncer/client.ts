import 'server-only';

import { createHash } from 'crypto';

import * as z from 'zod';

import {
  BOUNCER_ADMISSION_WAIT,
  BOUNCER_AFTER_RESPONSE_WAIT,
  BOUNCER_NO_WAIT,
  BOUNCER_SIGNUP_WAIT,
  bouncerAuthHeaders,
  bouncerRefusalBlamesToken,
  bouncerSendsLegacyKey,
  bouncerTokenRefused,
  type BouncerAuthHeaders,
  type BouncerTokenRefusal,
  type BouncerTokenWait,
} from '@kilocode/web-shared/lib/bouncer/sts-auth';
import type { BouncerScope } from '@kilocode/web-shared/lib/bouncer/sts-auth-contract';
import { BOUNCER_URL } from '@kilocode/web-shared/lib/config.server';
import { readInternalApiSecret } from '@kilocode/web-shared/lib/internal-api-secret';
import { parseInternalServiceEndpoint } from '@kilocode/web-shared/lib/internal-service-url';

/**
 * Client for the bouncer worker (https://bouncer.kiloapps.io, repo Kilo-Org/bouncer).
 *
 * Best-effort event reports resolve and log on failure. Admission callers apply their own failure
 * policy. The request contracts mirror the typia types in the bouncer repo
 * (`src/credit-event.ts`, `src/usage-event.ts`, `src/decide.ts`, `src/signup.ts`).
 * Bouncer rejects an invalid body with 400.
 *
 * `decide` returns bouncer's verdict, or null on a timeout, transport error, non-2xx, or a body that
 * is not a `DecideResponse`; the gateway rejects a request only when the verdict says
 * `enforced: true`, and sends it upstream in every other case. `reportUsageEvent` stays best-effort
 * transport. `deliverCreditEventWireBody` and `deliverUsageEventWireBody` return an explicit
 * delivery result instead of swallowing it: the durable outbox drainers are their callers, and they
 * must distinguish a real HTTP success from a failure so a transport error can never mark an event
 * delivered. Webhooks and store notifications never call them: they only enqueue to the outbox.
 * Signup admission returns null on an unavailable or invalid verdict. The caller rejects signup
 * with a retryable error before creating a Stripe customer or account.
 *
 * Every call sends `x-internal-api-key`, except with `BOUNCER_CLIENT_AUTH=sts`; an app that
 * installed `BouncerAuth` (`sts-auth.ts`) also names itself in `x-kilo-caller` and, with `dual` or
 * `sts`, sends the route's STS token as `Authorization: Bearer` when available. In `sts` a
 * missing token fails locally; in `dual` the legacy key alone carries the call. A call that carried a
 * token is sent once more, at once and within its deadline, when Bouncer could not check that token
 * in time (`isStsUnavailable`).
 */

/** Bouncer keeps ids to 128 characters. */
const MAX_ID_LENGTH = 128;

/**
 * Per-delivery budget for one credit event. Webhooks no longer await bouncer (they enqueue to the
 * durable outbox), so this bounds one outbox drainer delivery, keeping a pass inside its cron
 * function limit.
 */
const CREDIT_TIMEOUT_MS = 5_000;
/** Usage reports run after the inference response and have a larger trial budget. */
const USAGE_TIMEOUT_MS = 30_000;
/**
 * Per-delivery budget for one usage event from the durable usage-event outbox, so the immediate
 * delivery after the usage write and one drainer delivery both stay short.
 */
const USAGE_OUTBOX_TIMEOUT_MS = 5_000;
/** A lease release runs in `after()` once the request has ended. */
const RELEASE_TIMEOUT_MS = 5_000;

/** Signup runs on the auth critical path, before Stripe or the user insert. */
const SIGNUP_TIMEOUT_MS = 3_000;

/**
 * A charge verdict sits on the checkout path, before Stripe creates or reuses a session, and on the
 * decline webhook, so it stays short: an unavailable verdict admits the charge.
 */
const CHARGE_DECIDE_TIMEOUT_MS = 1_500;

export type CreditFlow = 'auto_topup' | 'kilo_pass' | 'kiloclaw' | 'seats' | 'topup';

type CreditSubject = {
  /** The id of one event, for example the Stripe event id. A retry with the same id counts once. */
  eventId: string;
  /** For a webhook, the Stripe `event.created` time. */
  occurredAt?: Date;
  userId: string;
  /** Send it for an org charge. The event is reported against the root of the org's family. */
  orgId?: string | null;
  cardFingerprint?: string | null;
  /** The client IP. Omit it for an off-session charge. */
  ip?: string | null;
  /**
   * The bounded opaque client-fingerprint digest from the Vercel `x-vercel-ja4-digest`
   * header, when the request carried a valid one. It describes the client TLS/HTTP
   * fingerprint of the peer that reached Kilo's edge (often shared proxy
   * infrastructure, not the end user or a device), so it is correlation evidence
   * only. Omit it when the header is missing or invalid; never truncate it.
   */
  ja4?: string | null;
};

/** The store that sent a money event. */
export type StoreProvider = 'apple' | 'google';

/** The reason a store refunded, as the caller classified it from the store payload. */
export type StoreReason = 'requested' | 'issue' | 'other';

/**
 * An App Store or Google Play money event. The caller verifies the store payload and resolves the
 * Kilo account, so bouncer never reads a signed JWS and never looks up a user. A store event has no
 * card and no client IP, and bouncer's typia types reject both fields.
 */
type StoreSubject = {
  /** The id of one event, for example the Apple `notificationUUID`. A retry counts once. */
  eventId: string;
  /** When the store sent the event, for example the Apple `signedDate`. */
  occurredAt?: Date | string;
  userId: string;
  /** Send it for an org purchase. The event is reported against the root of the org's family. */
  orgId?: string | null;
  provider: StoreProvider;
  /**
   * Apple `originalTransactionId`, which labels the subscription transaction chain (not the Apple
   * ID). Google has no stable account key, so it omits this. It cannot correlate separate credit
   * pack purchases, whose identity is `referenceId`.
   */
  originalTransactionId?: string | null;
  /** Apple `transactionId`, or the Google order id. */
  referenceId: string;
  /** Report production events only; bouncer logs this field. */
  environment?: 'production' | 'sandbox';
};

export type StoreEventKind =
  | { type: 'store.purchase'; amountCents?: number }
  | { type: 'store.refund'; reason: StoreReason }
  /** Apple `CONSUMPTION_REQUEST`: the customer asked for a refund; the outcome is still open. */
  | { type: 'store.refund_requested' }
  /** Apple `REFUND_DECLINED`: the store declined the refund request. */
  | { type: 'store.refund_declined' }
  | { type: 'store.refund_reversed' }
  | { type: 'store.revoked' };

export type StoreCreditEvent = StoreSubject & StoreEventKind;

export type CreditEvent =
  | (CreditSubject &
      (
        | {
            type: 'charge.attempted';
            flow: CreditFlow;
            amountCents: number;
            accountCreatedAt: Date | string;
            /** The payer's `microdollars_used` at charge time. */
            accountUsedMicrodollars?: number | null;
            ipCountry?: string | null;
            cardCountry?: string | null;
          }
        | { type: 'charge.succeeded'; amountCents: number }
        | { type: 'charge.failed' }
        | { type: 'charge.disputed' | 'charge.dispute_won'; disputeId: string }
        | { type: 'charge.early_fraud_warning' }
      ))
  | StoreCreditEvent;

/** The inference API family a usage event came from. */
export type ApiKind =
  | 'chat_completions'
  | 'responses'
  | 'messages'
  | 'fim_completions'
  | 'edit_completions'
  | 'embeddings'
  | 'audio_transcriptions'
  | 'systemone';

type UsageEventFields = {
  requestId: string;
  /** When the request started. */
  occurredAt?: Date;
  /** The API family; every new caller supplies it, older in-flight requests may omit it. */
  apiKind?: ApiKind;
  /** The request's client IP as a bare IPv4/IPv6 literal, when one resolved. */
  ip?: string | null;
  /**
   * The bounded opaque client-fingerprint digest from the Vercel `x-vercel-ja4-digest`
   * header, when the request carried a valid one. Omit it when the header is missing or
   * invalid. It fingerprints the client TLS/HTTP characteristics of the peer that reached
   * Kilo's edge, not a person or device.
   */
  ja4?: string | null;
  inputTokens: number;
  outputTokens: number;
  /** True if the request came from a known Kilo client: a known feature value or a Kilo version header. */
  clientAttributed: boolean;
  feature?: string | null;
  hasTools: boolean;
  /** The request set `logprobs`, `top_logprobs`, or `logit_bias`. */
  requestedLogprobs: boolean;
  /** The `n` sampling parameter. */
  samples?: number | null;
  /** A 64-bit SimHash of the user prompt, as 16 hex characters. */
  promptSimHash?: string | null;
  /** The request's charged cost in microdollars, after free-model and BYOK zeroing. */
  costMicrodollars?: number | null;
};

/**
 * A usage event: a signed-in request carries `accountId` (`org:<id>` or `user:<id>`) and an
 * optional `ip`; an anonymous request carries `tier: 'anonymous'`, a required `ip`, and no
 * `accountId`, so it can never be joined to a payer.
 */
export type UsageEvent =
  | (UsageEventFields & {
      accountId: string;
      /** The request ran on the person's own ChatGPT subscription through Sign in with ChatGPT. */
      siwc?: boolean;
    })
  | (UsageEventFields & { tier: 'anonymous'; ip: string });

export type DecideTier = 'anonymous' | 'free' | 'paid' | 'team';

export type DecideRequest =
  | { requestId: string; tier: 'anonymous'; ip: string; ja4?: string | null }
  | {
      requestId: string;
      tier: Exclude<DecideTier, 'anonymous'>;
      accountId: string;
      /** The authenticated actor, independently of the paying account. */
      userId?: string;
      /** The request's client IP as a bare IPv4/IPv6 literal, when one resolved. */
      ip?: string | null;
      /**
       * The bounded opaque client-fingerprint digest from the Vercel `x-vercel-ja4-digest`
       * header, when the request carried a valid one. Omit it when the header is missing or
       * invalid. It fingerprints the client TLS/HTTP characteristics of the peer that reached
       * Kilo's edge, not a person or device.
       */
      ja4?: string | null;
      /** `created_at` of the paying user, or of the family's root organization for an `org:` account. */
      accountCreatedAt?: Date | string | null;
      /** `microdollars_used` of the paying user, or summed over the organization family. */
      usedMicrodollars?: number | null;
      /** `total_microdollars_acquired` of the paying user, or summed over the organization family. */
      acquiredMicrodollars?: number | null;
    };

const bouncerFlagSchema = z.object({
  name: z.string(),
  decision: z.enum(['review', 'throttle', 'block']),
  enforced: z.boolean(),
  until: z.number().nullable(),
  // Log-only metadata; a new source must not invalidate the whole verdict.
  source: z.string().optional(),
});

/**
 * Bouncer's decide verdict. `enforced: true` is the only answer that rejects a request; `code` says
 * how. `flags` are internal: log them server-side and never return them to a client. `spendWatch`
 * asks the gateway to send this request's usage event through the durable usage-event outbox.
 */
const decideResponseSchema = z.object({
  enforced: z.boolean(),
  code: z.enum(['rate_limited', 'spend_limited', 'restricted']).optional(),
  retryAfterMs: z.number().nonnegative().optional(),
  spendWatch: z.boolean(),
  flags: z.array(bouncerFlagSchema),
});

export type DecideResponse = z.infer<typeof decideResponseSchema>;
export type DecideFlag = DecideResponse['flags'][number];

/**
 * A charge verdict. `enforced: true` refuses a checkout or expires the payer's open sessions;
 * `flags` are internal and are logged, never returned to a client.
 *
 * `enforced` is the only field that decides, so it is the only required one: a new block `code`, a
 * renamed one, or a flag shape from a newer bouncer must never turn an enforced verdict into a
 * fail-open. `code` and the whole `flags` list are log-only metadata, kept when they match the
 * known shape and dropped otherwise.
 */
const chargeDecideResponseSchema = z.object({
  enforced: z.boolean(),
  code: z.literal('charge_blocked').optional().catch(undefined),
  flags: z.array(bouncerFlagSchema).catch([]),
});

export type ChargeDecideResponse = z.infer<typeof chargeDecideResponseSchema>;
export type ChargeDecideFlag = ChargeDecideResponse['flags'][number];

/** One charge-gate question: before a checkout, or after a declined charge. */
export type ChargeDecideRequest = {
  /** An id for the audit log; the charge id on the failure stage. */
  requestId: string;
  /** `user:<id>` or `org:<id>`, the payer key the credit events use. */
  accountId: string;
  /** The acting user, also for an org payer. */
  userId?: string;
  /** The client IP, omitted when unknown (the failure stage has no client request). */
  ip?: string | null;
  ja4?: string | null;
  stage: 'checkout' | 'failure';
  flow?: CreditFlow;
};

/** Bouncer's shape for a signup method (a Cloud `AuthProviderId`) and a step-up method. */
const SIGNUP_METHOD = /^[a-z0-9-]{1,32}$/;
/** Bouncer's shape for the lowercase domain part of a normalized email. */
const SIGNUP_EMAIL_DOMAIN = /^[a-z0-9.-]{1,253}$/;
/** Bouncer emits at most 8 signup flags: IP ≤4, domain ≤2, JA4 ≤2, or one ban flag. */
const MAX_SIGNUP_FLAGS = 8;

/**
 * The optional step-up facts are dropped whole when invalid, like JA4. Without `method`, Bouncer
 * applies its method-less policy, which an old Cloud build also gets.
 */
const signupRequestSchema = z.strictObject({
  operationId: z.string().min(1).max(MAX_ID_LENGTH),
  ip: z.union([z.ipv4(), z.ipv6()]),
  ja4: z.string().nullable().optional().transform(normalizeJa4),
  method: z
    .string()
    .nullable()
    .optional()
    .transform(value => (value && SIGNUP_METHOD.test(value) ? value : undefined)),
  emailDomain: z
    .string()
    .nullable()
    .optional()
    .transform(value => {
      const domain = value?.trim().toLowerCase();
      return domain && SIGNUP_EMAIL_DOMAIN.test(domain) ? domain : undefined;
    }),
});

export type SignupDecideRequest = z.input<typeof signupRequestSchema>;

const signupFlagSchema = z.strictObject({
  name: z.enum([
    'signup:burst',
    'signup:sustained',
    'signup:busy',
    'signup:domain',
    'signup:ja4',
    'signup:saturated',
    'signup:banned',
  ]),
  decision: z.enum(['review', 'throttle', 'block']),
  enforced: z.boolean(),
  until: z.number().nonnegative().nullable(),
  source: z.string().max(MAX_ID_LENGTH).optional(),
});

const signupFlagsSchema = z.array(signupFlagSchema).max(MAX_SIGNUP_FLAGS);

/**
 * Signup requires a validated verdict; an unavailable verdict prevents account creation. A
 * `signup_step_up` verdict lists the sign-in methods that would be admitted now; callers render
 * only the ones they know.
 */
const signupResponseSchema = z.union([
  z.strictObject({
    enforced: z.literal(false),
    flags: signupFlagsSchema,
  }),
  z.strictObject({
    enforced: z.literal(true),
    code: z.literal('signup_rate_limited'),
    retryAfterMs: z
      .number()
      .int()
      .nonnegative()
      // Allow clock and request-order skew beyond the longest supported window.
      .max(31 * 24 * 60 * 60 * 1000),
    flags: signupFlagsSchema,
  }),
  z.strictObject({
    enforced: z.literal(true),
    code: z.literal('signup_step_up'),
    methods: z.array(z.string().regex(SIGNUP_METHOD)).min(1).max(8),
    flags: signupFlagsSchema,
  }),
]);

export type SignupDecideResponse = z.infer<typeof signupResponseSchema>;

/** The explicit outcome of delivering one outbox event, for a durable outbox drainer. */
export type BouncerDeliveryResult =
  | { delivered: true; status: number }
  | {
      delivered: false;
      /**
       * True when retrying cannot help in this environment (for example bouncer is not configured),
       * so the row should fail terminally instead of backing off.
       */
      permanent: boolean;
      status: number | null;
      error: string;
    };

/**
 * The payer key bouncer uses for an account: the organization bouncer should treat as the payer, else
 * the user. An organization request passes the root of its organization family, so a member of a
 * sub-organization is judged as the family's payer.
 */
export function bouncerAccountId(userId: string, organizationId?: string | null): string {
  return organizationId ? `org:${organizationId}` : `user:${userId}`;
}

const COUNTRY = /^[A-Z]{2}$/;

function country(value: string | null | undefined): string | undefined {
  const upper = value?.toUpperCase();
  return upper && COUNTRY.test(upper) ? upper : undefined;
}

function id(value: string | null | undefined): string | undefined {
  return value ? value.slice(0, MAX_ID_LENGTH) : undefined;
}

/**
 * A microdollar amount as bouncer's typia types accept it: a non-negative integer (it may exceed
 * uint32). Anything else is dropped rather than sent, so one odd value cannot fail the whole body.
 */
function microdollars(value: number | null | undefined): number | undefined {
  if (value == null || !Number.isFinite(value)) return undefined;
  const rounded = Math.round(value);
  return Number.isSafeInteger(rounded) && rounded >= 0 ? rounded : undefined;
}

/**
 * Bouncer's accepted client-fingerprint digest: a bounded, opaque token. The Vercel
 * `x-vercel-ja4-digest` header may carry a standard JA4 string or a hash, so this only bounds
 * the shape (`^[a-z0-9_]{1,128}$`) instead of decoding TLS fields. Trim and lowercase, then keep
 * the value only while it matches; an over-long or otherwise invalid value is dropped whole —
 * never truncated or substringed, so an identity is never silently rewritten.
 */
const JA4_DIGEST = /^[a-z0-9_]{1,128}$/;

export function normalizeJa4(value: string | null | undefined): string | undefined {
  const normalized = value?.trim().toLowerCase();
  return normalized && JA4_DIGEST.test(normalized) ? normalized : undefined;
}

/**
 * The wire identity of a source event id, and therefore the outbox dedupe key. A source id within
 * bouncer's 128-character limit passes through unchanged; a longer one is replaced by its SHA-256
 * hex digest (64 chars). Truncating instead would let two ids sharing a 128-character prefix but
 * differing past it collapse to one wire identity, silently dropping the second financial signal.
 * Source ids are normally well under 128 characters, so the hash is a rare boundary case.
 */
export function bouncerWireEventId(eventId: string): string {
  return eventId.length <= MAX_ID_LENGTH
    ? eventId
    : createHash('sha256').update(eventId).digest('hex');
}

function isoTime(value: Date | string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const date = typeof value === 'string' ? new Date(value) : value;
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/** Drops `undefined` fields, so the body carries only what bouncer's typia types accept. */
function compact<T extends Record<string, unknown>>(body: T): Record<string, unknown> {
  return Object.fromEntries(Object.entries(body).filter(([, value]) => value !== undefined));
}

let targetMismatchLogged = false;

/**
 * Whether this process calls Bouncer at all. Bouncer runs in production only. `VERCEL_ENV`, which
 * Vercel always sets, decides: `production` calls it; `preview` (previews and the `staging` custom
 * environment) never does, whatever `BOUNCER_URL` says, and takes the same path as an unset
 * `BOUNCER_URL` (signup admission is skipped as in development). Anything else (outside Vercel,
 * or `development`) keeps today's behaviour: `BOUNCER_URL` alone decides. A production deployment
 * whose `VERCEL_TARGET_ENV` names another environment keeps calling Bouncer, so production never
 * loses it silently, and logs one config error per instance.
 */
export function bouncerEnabledForDeployment(
  runtime: Readonly<Record<string, string | undefined>> = process.env
): boolean {
  const { VERCEL_ENV: environment, VERCEL_TARGET_ENV: target } = runtime;
  if (environment === 'production') {
    if (target !== undefined && target !== 'production' && !targetMismatchLogged) {
      targetMismatchLogged = true;
      console.error('[bouncer] config error: VERCEL_TARGET_ENV is not production', { target });
    }
    return true;
  }
  return environment !== 'preview';
}

type PostResult =
  | { ok: true; status: number; response: Response }
  /** The endpoint or the key is absent, or the endpoint is not one this client sends to. */
  | { ok: false; kind: 'unconfigured' }
  | { ok: false; kind: 'token_unavailable'; status: null; error: 'sts_token_unavailable' }
  | { ok: false; kind: 'failed'; status: number | null; error: string };

/**
 * One POST to the worker with an explicit result. Never throws: a transport error, timeout, or
 * non-2xx status becomes `{ ok: false }` carrying the status when one was received. A 2xx returns
 * the raw `Response` and never reads the body, so a body-less or non-JSON success (for example a
 * 204) is still a real delivery and cannot fail a financial report. The error name is preserved
 * because an abort reason is a DOMException, which is not always `instanceof Error`.
 *
 * The request URL comes from the shared endpoint helper, so it derives from the value the transport
 * rule accepted instead of from concatenation. A configured endpoint that carries a trailing
 * separator therefore still reaches the worker's own path, and a value outside the rule, or a
 * missing key outside `sts`, is `unconfigured` and sends nothing. The STS headers are read within
 * the call's own deadline: one signal bounds the token wait (the call's `BouncerTokenWait`,
 * `sts-auth.ts`; outbox deliveries never wait) and the request, so the call never takes longer
 * than `timeoutMs`. A token goes only to `BOUNCER_STS_ORIGIN`. In `sts`, a missing token fails
 * locally without sending. The body is serialized once, before the first await: every send carries
 * the same bytes, so a caller cannot change a resend or its dedup id. A call that
 * carried a token and got Bouncer's pre-handler STS refusal (`isStsUnavailable`) is sent once
 * more with the same headers and body, within the same deadline, when enough of it is left
 * (`retryStsUnavailable`). A 401 or 403 to a call that carried a token is reported with its
 * reason. In `dual`, when Bouncer blamed the token (401 `invalid_token`, 403
 * `insufficient_scope`), the auth also holds that scope's token back for a while, and an
 * admission call sends itself once more without the token, within the same deadline; a 401
 * naming no token error is the legacy key's failure and gets neither. `sts` does neither. That
 * retry and the hold-back go away with the legacy key (main design 9.5).
 */
async function postWithResult(
  path: BouncerApiPath,
  body: unknown,
  timeoutMs: number,
  signal?: AbortSignal,
  wait: BouncerTokenWait = BOUNCER_ROUTES[path].wait
): Promise<PostResult> {
  const endpoint = bouncerEnabledForDeployment()
    ? parseInternalServiceEndpoint(BOUNCER_URL, path)
    : null;
  if (!endpoint) return { ok: false, kind: 'unconfigured' };
  let payload: string;
  try {
    payload = JSON.stringify(body);
  } catch (error) {
    // A body that cannot be serialized (a bigint, a cycle) is a failed call, never a rejection.
    return failedWithoutResponse(error);
  }
  // `sts` sends no legacy key, so the secret is neither read nor required there.
  let internalApiSecret: string | null = null;
  const legacyKey = bouncerSendsLegacyKey();
  if (legacyKey) {
    try {
      internalApiSecret = await readInternalApiSecret();
    } catch (error) {
      return failedWithoutResponse(error);
    }
    if (!internalApiSecret) return { ok: false, kind: 'unconfigured' };
  }
  const timeout = AbortSignal.timeout(timeoutMs);
  // Monotonic, so a wall-clock step cannot move the resend budget or `elapsed_ms`.
  const startedAt = performance.now();
  const deadline = signal ? AbortSignal.any([timeout, signal]) : timeout;
  const { scope } = BOUNCER_ROUTES[path];
  const auth = await bouncerAuthHeaders({
    scope,
    wait,
    origin: endpoint.origin,
    signal: deadline,
  }).catch((): BouncerAuthHeaders => ({}));
  const carriedToken = auth.authorization !== undefined;
  if (!legacyKey && !carriedToken) {
    return { ok: false, kind: 'token_unavailable', status: null, error: 'sts_token_unavailable' };
  }
  const send = async (headers: BouncerAuthHeaders) =>
    await fetch(endpoint, {
      method: 'POST',
      headers: {
        ...headers,
        'content-type': 'application/json',
        ...(internalApiSecret === null ? {} : { 'x-internal-api-key': internalApiSecret }),
      },
      body: payload,
      signal: deadline,
      cache: 'no-store',
      // The request carries the internal key and an STS token: a redirect is never followed, and a
      // 3xx is a failed call.
      redirect: 'manual',
    });
  try {
    let response = await send(auth);
    if (carriedToken && (await isStsUnavailable(response))) {
      const elapsedMs = performance.now() - startedAt;
      response = await retryStsUnavailable(path, {
        refused: response,
        elapsedMs: Math.round(elapsedMs),
        remainingMs: timeoutMs - elapsedMs,
        send: async () => await send(auth),
      });
    }
    const refusal = carriedToken ? tokenRefusal(response) : null;
    if (refusal !== null) {
      bouncerTokenRefused(scope, refusal);
      // `dual` only, an admission call only, and only when Bouncer blamed the token: the legacy
      // key still carries a call there. A plain 401 is the legacy key's own failure, which a resend
      // with the same key cannot fix; without the key (`sts`) a call without the token is a certain
      // refusal.
      if (legacyKey && wait.admission && bouncerRefusalBlamesToken(refusal.reason)) {
        await response.body?.cancel();
        response = await send(
          Object.fromEntries(Object.entries(auth).filter(([name]) => name !== 'authorization'))
        );
      }
    }
    if (!response.ok) {
      if (response.status >= 300 && response.status < 400) await response.body?.cancel();
      return {
        ok: false,
        kind: 'failed',
        status: response.status,
        error: `http_${response.status}`,
      };
    }
    return { ok: true, status: response.status, response };
  } catch (error) {
    return failedWithoutResponse(error);
  }
}

/** The exact body of Bouncer's pre-handler STS 503 (`isStsUnavailable`). */
const stsUnavailableBodySchema = z.strictObject({ error: z.literal('temporarily_unavailable') });

/**
 * Whether Bouncer refused the call before any route handler ran because it could not check the
 * token in time: the 503 of Bouncer's `stsUnavailable` (`src/sts-deadline.ts`: `jwks_deadline`
 * when the STS module or the key set missed the deadline, `verifier_unavailable` when the module
 * failed), and of the vendored verifier's `unavailable` failure
 * (`src/vendor/kilocode-verify/failure.ts`, the key set unreachable). All of them answer 503 with
 * a `retry-after` header and the exact JSON body `{"error":"temporarily_unavailable"}`, and all
 * come from `authorize`, which every API handler awaits (`readBody`, `src/api-body.ts`) before it
 * parses the body or touches any state. No handler-level 503 has that shape: credit-event's full
 * queue has no body and no `retry-after`, signup-history names its own error, and an edge 503 is
 * not that JSON. Reads the body only of a 503 with `retry-after` and a JSON content type, under
 * the call's deadline; a failed read rejects, so a timeout stays a timeout.
 */
async function isStsUnavailable(response: Response): Promise<boolean> {
  if (response.status !== 503 || !response.headers.has('retry-after')) return false;
  if (!response.headers.get('content-type')?.startsWith('application/json')) return false;
  const text = await response.text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return false;
  }
  return stsUnavailableBodySchema.safeParse(body).success;
}

/**
 * The least of the call's deadline worth a resend. The resend usually reaches an isolate that
 * has just loaded its key set and answers in milliseconds, and the shared deadline still bounds a
 * slow one, so the floor stays small: a cold refusal (about 500 ms into decide's 1,000 ms, after up
 * to 250 ms of token wait) is still resent.
 */
const STS_RETRY_MIN_REMAINING_MS = 150;

/**
 * The one resend of a call Bouncer refused with `isStsUnavailable`: the same token, headers and
 * body, at once, under the call's own deadline (`send` carries it), so it adds no time beyond the
 * caller's budget. With less than `STS_RETRY_MIN_REMAINING_MS` of that budget left it sends
 * nothing and returns `refused`. Bouncer has run no handler for the refused request, so the resend
 * cannot double a decide, a rate token, or a usage or credit write. It is never repeated, whatever
 * it gets back. Each refusal it handles logs `[bouncer] sts_retry` with the route, the outcome
 * and `elapsed_ms` (the call's time when the resend began or was skipped), never the token or an
 * id.
 */
async function retryStsUnavailable(
  path: BouncerApiPath,
  {
    refused,
    elapsedMs,
    remainingMs,
    send,
  }: {
    refused: Response;
    elapsedMs: number;
    remainingMs: number;
    send: () => Promise<Response>;
  }
): Promise<Response> {
  let outcome = 'unknown';
  try {
    if (remainingMs < STS_RETRY_MIN_REMAINING_MS) {
      outcome = 'skipped_budget';
      return refused;
    }
    const response = await send();
    // A failed call's body is never read again, so the retry's 503 is read here.
    outcome = response.ok
      ? 'ok'
      : (await isStsUnavailable(response))
        ? 'sts_unavailable'
        : `http_${response.status}`;
    return response;
  } catch (error) {
    outcome = errorName(error);
    throw error;
  } finally {
    console.warn('[bouncer] sts_retry', { route: path, outcome, elapsed_ms: elapsedMs });
  }
}

/**
 * Bouncer's refusal of a call that carried a token (`BouncerTokenRefusalReason`): a 401 or 403,
 * read by the RFC 6750 `error` of its `WWW-Authenticate` header. Null for any other status.
 */
function tokenRefusal(response: Response): BouncerTokenRefusal | null {
  const { status } = response;
  if (status !== 401 && status !== 403) return null;
  const error = /\berror="([a-z_]+)"/.exec(response.headers.get('www-authenticate') ?? '')?.[1];
  if (status === 401) return { status, reason: error === 'invalid_token' ? error : 'legacy_key' };
  return { status, reason: error === 'insufficient_scope' ? error : 'http_403' };
}

/** A request that got no answer: a transport error, a timeout, or a secret that could not be read. */
function failedWithoutResponse(error: unknown): PostResult {
  return { ok: false, kind: 'failed', status: null, error: errorName(error) };
}

/**
 * The error's name, else `unknown`; never the error's text, which can carry a URL or a header.
 * The name is kept because an abort reason is a DOMException, which is not always
 * `instanceof Error`.
 */
function errorName(error: unknown): string {
  const name = typeof error === 'object' && error !== null && 'name' in error ? error.name : null;
  return typeof name === 'string' ? name : 'unknown';
}

/**
 * Best-effort POST for usage/decide: resolves to null on any failure and logs it, except an
 * unconfigured client, which returns null without a log line because nothing was sent. Only these
 * verdict-shaped callers read a JSON body; a body-less/non-JSON success resolves to null.
 */
async function post(
  path: BouncerApiPath,
  body: unknown,
  timeoutMs: number,
  signal?: AbortSignal,
  wait?: BouncerTokenWait
): Promise<unknown> {
  const result = await postWithResult(path, body, timeoutMs, signal, wait);
  if (result.ok) {
    try {
      return await result.response.json();
    } catch {
      return null;
    }
  }
  // An unconfigured client has already sent nothing, so it is not a failed request.
  if (result.kind === 'unconfigured') return null;
  // A decide timeout is expected on a slow call; it is not worth an error line each time.
  const timedOutVerdict =
    result.error === 'TimeoutError' && (path === DECIDE_PATH || path === CHARGE_DECIDE_PATH);
  if (!timedOutVerdict) {
    console.error('[bouncer] request failed', { path, status: result.status, error: result.error });
  }
  return null;
}

/**
 * The durable outbox sender targets v2 so a pre-v2 bouncer deploy answers 404 and the event is
 * retried visibly, instead of a v1 typia type silently dropping the renamed/unknown fields.
 */
const CREDIT_EVENT_PATH = '/api/v2/credit-event';
const USAGE_EVENT_PATH = '/api/v1/usage-event';
const DECIDE_PATH = '/api/v1/decide';
const CHARGE_DECIDE_PATH = '/api/v1/charge-decide';
const SIGNUP_DECIDE_PATH = '/api/v1/signup-decide';
const RELEASE_PATH = '/api/v1/release';

type BouncerApiPath =
  | typeof CREDIT_EVENT_PATH
  | typeof USAGE_EVENT_PATH
  | typeof DECIDE_PATH
  | typeof CHARGE_DECIDE_PATH
  | typeof SIGNUP_DECIDE_PATH
  | typeof RELEASE_PATH;

/**
 * The STS scope Bouncer requires on each route (`ROUTE_SCOPES` in bouncer's `src/api-auth.ts`),
 * and how long a call on it waits for a token it does not hold (`BouncerTokenWait`): the admission
 * calls wait; release waits in `sts` only, after the response; the credit and usage event routes
 * belong to the outbox drainers, whose refused rows are retried, so they never wait (the inline
 * best-effort usage event passes its own wait, `reportUsageEvent`).
 */
const BOUNCER_ROUTES: Readonly<
  Record<BouncerApiPath, { scope: BouncerScope; wait: BouncerTokenWait }>
> = {
  [CREDIT_EVENT_PATH]: { scope: 'bouncer:usage.write', wait: BOUNCER_NO_WAIT },
  [USAGE_EVENT_PATH]: { scope: 'bouncer:usage.write', wait: BOUNCER_NO_WAIT },
  [DECIDE_PATH]: { scope: 'bouncer:decide', wait: BOUNCER_ADMISSION_WAIT },
  [CHARGE_DECIDE_PATH]: { scope: 'bouncer:decide', wait: BOUNCER_ADMISSION_WAIT },
  [SIGNUP_DECIDE_PATH]: { scope: 'bouncer:signup.decide', wait: BOUNCER_SIGNUP_WAIT },
  [RELEASE_PATH]: { scope: 'bouncer:decide', wait: BOUNCER_AFTER_RESPONSE_WAIT },
};

const STORE_EVENT_TYPES: Record<StoreCreditEvent['type'], true> = {
  'store.purchase': true,
  'store.refund': true,
  'store.refund_requested': true,
  'store.refund_declined': true,
  'store.refund_reversed': true,
  'store.revoked': true,
};

function isStoreCreditEvent(event: CreditEvent): event is StoreCreditEvent {
  return event.type in STORE_EVENT_TYPES;
}

/**
 * Shapes one credit event into the exact body bouncer's typia types accept: `undefined` fields are
 * dropped and every id is truncated to bouncer's 128-character limit. This is the wire boundary:
 * the outbox persists this body, so the payload it stores is the JSON-serializable contract and the
 * drainer never re-derives it. `eventId` is the wire identity from `bouncerWireEventId` (never
 * truncated), and the outbox dedupe key uses the same value, so two source events never collapse to
 * one identity; the other ids keep the truncating limitation.
 */
export function creditEventWireBody(event: CreditEvent): Record<string, unknown> {
  if (isStoreCreditEvent(event)) {
    return compact({
      // A store event carries no card, client IP, or client fingerprint:
      // bouncer's typia types reject all three.
      eventId: bouncerWireEventId(event.eventId),
      occurredAt: isoTime(event.occurredAt),
      userId: id(event.userId),
      orgId: id(event.orgId),
      provider: event.provider,
      originalTransactionId: id(event.originalTransactionId),
      referenceId: id(event.referenceId),
      environment: event.environment,
      type: event.type,
      amountCents:
        event.type === 'store.purchase' && event.amountCents !== undefined
          ? Math.max(0, Math.round(event.amountCents))
          : undefined,
      reason: event.type === 'store.refund' ? event.reason : undefined,
    });
  }
  const common = {
    eventId: bouncerWireEventId(event.eventId),
    occurredAt: isoTime(event.occurredAt),
    userId: id(event.userId),
    orgId: id(event.orgId),
    cardFingerprint: id(event.cardFingerprint),
    ip: event.ip ?? undefined,
    ja4: normalizeJa4(event.ja4),
  };
  switch (event.type) {
    case 'charge.attempted':
      return compact({
        ...common,
        type: event.type,
        flow: event.flow,
        amountCents: Math.max(0, Math.round(event.amountCents)),
        accountCreatedAt: isoTime(event.accountCreatedAt),
        accountUsedMicrodollars: microdollars(event.accountUsedMicrodollars),
        ipCountry: country(event.ipCountry),
        cardCountry: country(event.cardCountry),
      });
    case 'charge.succeeded':
      return compact({
        ...common,
        type: event.type,
        amountCents: Math.max(0, Math.round(event.amountCents)),
      });
    case 'charge.disputed':
    case 'charge.dispute_won':
      return compact({ ...common, type: event.type, disputeId: id(event.disputeId) });
    case 'charge.failed':
    case 'charge.early_fraud_warning':
      return compact({ ...common, type: event.type });
  }
}

/**
 * Delivers one credit event, returning the real outcome. Convenience wrapper over
 * `deliverCreditEventWireBody` for a caller holding a typed event; the outbox drainer uses the wire
 * version, since it persists and re-sends the shaped body. Unlike the best-effort transport this
 * never swallows an HTTP status, so a `false` result is retried (or failed when `permanent`).
 *
 * Every HTTP failure is retryable so a transient proxy error, secret rotation, or a bouncer deploy
 * lag does not drop a financial signal; the outbox bounds retries and surfaces a terminal failure.
 */
export async function deliverCreditEvent(
  event: CreditEvent,
  signal?: AbortSignal
): Promise<BouncerDeliveryResult> {
  return deliverCreditEventWireBody(creditEventWireBody(event), signal);
}

/**
 * Delivers an already-shaped wire body, the form the outbox persists. The caller (the drainer)
 * validates the persisted JSON before calling; this function adds no current-time or other field
 * of its own, so a retry sends exactly the body that was originally enqueued.
 */
export async function deliverCreditEventWireBody(
  body: Record<string, unknown>,
  signal?: AbortSignal
): Promise<BouncerDeliveryResult> {
  return deliverWireBody(CREDIT_EVENT_PATH, body, CREDIT_TIMEOUT_MS, signal);
}

/**
 * Delivers an already-shaped usage-event wire body from the durable usage-event outbox, returning
 * the real outcome. Bouncer dedupes a usage event by `requestId`, so a redelivery counts once.
 */
export async function deliverUsageEventWireBody(
  body: Record<string, unknown>,
  signal?: AbortSignal
): Promise<BouncerDeliveryResult> {
  return deliverWireBody(USAGE_EVENT_PATH, body, USAGE_OUTBOX_TIMEOUT_MS, signal);
}

async function deliverWireBody(
  path: BouncerApiPath,
  body: Record<string, unknown>,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<BouncerDeliveryResult> {
  const result = await postWithResult(path, body, timeoutMs, signal);
  if (result.ok) {
    // Drain the tiny acknowledgement body so the connection is reusable. The 2xx status is
    // authoritative for delivery; a read error is ignored and never causes a redelivery.
    await result.response.arrayBuffer().catch(() => undefined);
    return { delivered: true, status: result.status };
  }
  if (result.kind === 'unconfigured') {
    return { delivered: false, permanent: true, status: null, error: 'bouncer_not_configured' };
  }
  return { delivered: false, permanent: false, status: result.status, error: result.error };
}

/**
 * Shapes one usage event into the exact body bouncer's typia types accept. The usage-event outbox
 * persists this body, so a retry sends exactly what was enqueued.
 */
export function usageEventWireBody(event: UsageEvent): Record<string, unknown> {
  const common = {
    requestId: id(event.requestId),
    occurredAt: isoTime(event.occurredAt),
    apiKind: event.apiKind,
    ip: event.ip ?? undefined,
    ja4: normalizeJa4(event.ja4),
    inputTokens: Math.max(0, Math.round(event.inputTokens)),
    outputTokens: Math.max(0, Math.round(event.outputTokens)),
    clientAttributed: event.clientAttributed,
    feature: event.feature ? event.feature.slice(0, 64) : undefined,
    hasTools: event.hasTools,
    requestedLogprobs: event.requestedLogprobs,
    samples: event.samples && event.samples >= 1 ? Math.round(event.samples) : undefined,
    promptSimHash: event.promptSimHash ?? undefined,
    costMicrodollars: microdollars(event.costMicrodollars),
  };
  // An anonymous request carries only the tier and its required ip; a signed-in one adds accountId.
  return 'tier' in event
    ? compact({ ...common, tier: event.tier })
    : compact({ ...common, accountId: event.accountId, siwc: event.siwc === true || undefined });
}

/**
 * Reports one inference request after its upstream response. Resolves on any failure. Nothing
 * retries it durably (it has no outbox; only the one immediate resend after Bouncer's pre-handler
 * STS refusal applies), so in `sts` it waits up to 250 ms for its token.
 */
export async function reportUsageEvent(event: UsageEvent): Promise<void> {
  await post(
    USAGE_EVENT_PATH,
    usageEventWireBody(event),
    USAGE_TIMEOUT_MS,
    undefined,
    BOUNCER_AFTER_RESPONSE_WAIT
  );
}

/**
 * Releases the concurrency lease a watched account's decide took for `requestId`, for a request
 * that ended without a usage event (a usage event releases it itself). Best-effort: resolves on any
 * failure, and a lost release only holds the slot until bouncer's lease TTL.
 */
export async function releaseDecideLease(request: {
  requestId: string;
  accountId: string;
}): Promise<void> {
  await post(
    RELEASE_PATH,
    { requestId: id(request.requestId), accountId: request.accountId },
    RELEASE_TIMEOUT_MS
  );
}

/**
 * Asks bouncer for a verdict. Resolves to `null` on a timeout, transport error, non-2xx, or a body
 * that is not a `DecideResponse` (for example a pre-enforcement bouncer), so the gateway then sends
 * the request. Never rejects.
 */
export async function decide(
  request: DecideRequest,
  { timeoutMs, signal }: { timeoutMs: number; signal?: AbortSignal }
): Promise<DecideResponse | null> {
  const body =
    request.tier === 'anonymous'
      ? {
          requestId: id(request.requestId),
          tier: request.tier,
          ip: request.ip,
          ja4: normalizeJa4(request.ja4),
        }
      : compact({
          requestId: id(request.requestId),
          tier: request.tier,
          accountId: request.accountId,
          userId: request.userId,
          ip: request.ip ?? undefined,
          ja4: normalizeJa4(request.ja4),
          accountCreatedAt: isoTime(request.accountCreatedAt ?? undefined),
          usedMicrodollars: microdollars(request.usedMicrodollars),
          acquiredMicrodollars: microdollars(request.acquiredMicrodollars),
        });
  const response = await post(DECIDE_PATH, body, timeoutMs, signal);
  if (response === null) return null;
  const parsed = decideResponseSchema.safeParse(response);
  if (!parsed.success) {
    console.error('[bouncer] decide returned an unknown verdict shape', {
      issues: parsed.error.issues.map(issue => ({ path: issue.path.join('.'), code: issue.code })),
    });
    return null;
  }
  return parsed.data;
}

/**
 * Asks bouncer whether the payer's standing permits a charge. Resolves to `null` on a timeout,
 * transport error, non-2xx (including an older bouncer's 404), or a body that is not a
 * `ChargeDecideResponse`, so the caller fails open: a checkout proceeds and a failure webhook
 * leaves the payer's sessions alone. Never rejects.
 */
export async function chargeDecide(
  request: ChargeDecideRequest,
  {
    timeoutMs = CHARGE_DECIDE_TIMEOUT_MS,
    signal,
  }: { timeoutMs?: number; signal?: AbortSignal } = {}
): Promise<ChargeDecideResponse | null> {
  const body = compact({
    requestId: id(request.requestId),
    accountId: request.accountId,
    userId: id(request.userId),
    ip: request.ip || undefined,
    ja4: normalizeJa4(request.ja4),
    stage: request.stage,
    flow: request.flow,
  });
  const response = await post(CHARGE_DECIDE_PATH, body, timeoutMs, signal);
  if (response === null) return null;
  const parsed = chargeDecideResponseSchema.safeParse(response);
  if (!parsed.success) {
    console.error('[bouncer] charge-decide returned an unknown verdict shape', {
      requestId: body.requestId,
      issues: parsed.error.issues.map(issue => ({ path: issue.path.join('.'), code: issue.code })),
    });
    return null;
  }
  return parsed.data;
}

/** Signup admission returns null on failure so the caller can reject it with a retryable error. */
export async function signupDecide(
  request: SignupDecideRequest,
  { timeoutMs = SIGNUP_TIMEOUT_MS, signal }: { timeoutMs?: number; signal?: AbortSignal } = {}
): Promise<SignupDecideResponse | null> {
  const parsedRequest = signupRequestSchema.safeParse(request);
  if (!parsedRequest.success) return null;
  const response = await post(SIGNUP_DECIDE_PATH, parsedRequest.data, timeoutMs, signal);
  if (response === null) return null;
  const parsed = signupResponseSchema.safeParse(response);
  if (!parsed.success) {
    console.error('[bouncer] signup-decide returned an unknown verdict shape', {
      operationId: request.operationId,
      issues: parsed.error.issues.map(issue => ({ path: issue.path.join('.'), code: issue.code })),
    });
    return null;
  }
  return parsed.data;
}
