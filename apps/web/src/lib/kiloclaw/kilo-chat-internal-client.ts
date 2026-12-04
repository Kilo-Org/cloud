import 'server-only';
import {
  postMessageAsUserResultSchema,
  type PostMessageAsUserParams,
  type PostMessageAsUserOk,
} from '@kilocode/kilo-chat';
import { STS_KILO_CHAT_MESSAGES_POST_AS_USER } from '@kilocode/sts-contracts';
import { KILO_CHAT_SENDER_AUTH } from '@kilocode/web-shared/lib/config.server';
import { readInternalApiSecret } from '@kilocode/web-shared/lib/internal-api-secret';
import {
  resolveServiceSenderAuth,
  ServiceSenderCredentialError,
  serviceSenderHeaders,
} from '@kilocode/web-shared/lib/service-sender-auth';

// 5s is well above kilo-chat's expected p99 for postMessageAsUser
// (~ a single DO RPC + a sendMessage) and well below Vercel's outer
// serverless function timeout, so a stuck request fails fast with a
// typed result instead of cascading into the wider request.
const POST_MESSAGE_AS_USER_TIMEOUT_MS = 5_000;

/**
 * Server-side HTTP client for kilo-chat's `/internal/v1/*` routes.
 *
 * The cloud Next.js app runs on Vercel (not Cloudflare), so it can't reach
 * kilo-chat's `WorkerEntrypoint` RPC via service binding the way other
 * Workers do. This client POSTs over HTTPS using the selected service credential.
 *
 * Two env vars are required at runtime:
 * - `KILO_CHAT_INTERNAL_URL` — server-only destination for the internal
 *   call. Required whenever `KILO_CHAT_SENDER_AUTH=sts`, so the key + prompt
 *   destination is never sourced from a browser-exposed `NEXT_PUBLIC_*` var.
 *   Legacy (`KILO_CHAT_SENDER_AUTH` unset or `legacy`) falls back to
 *   `NEXT_PUBLIC_KILO_CHAT_URL` with a warning until the new var is
 *   provisioned on every project; a follow-up drops that fallback.
 * - `INTERNAL_API_SECRET` — shared secret with kilo-chat's Secrets Store
 *   binding, used only by the legacy credential.
 */

// Production custom domain in services/kilo-chat/wrangler.jsonc.
const KILO_CHAT_PRODUCTION_ORIGIN = 'https://chat.kiloapps.io';

/**
 * How far one send got, which decides whether the caller may retry:
 * - `refused`: nothing was sent and a retry cannot change that (configuration,
 *   policy, or the receiver rejecting the request);
 * - `retryable`: nothing was sent and a later attempt may succeed (no
 *   credential was available yet);
 * - `unconfirmed`: the request may have reached kilo-chat, so a blind retry
 *   could post the message twice.
 */
export type KiloChatDelivery = 'refused' | 'retryable' | 'unconfirmed';

/** Stable classification of a failed send for logs and RPC mapping; never response text. */
export type KiloChatFailureCode =
  | 'configuration'
  | 'policy'
  | 'credential_unavailable'
  | 'transport'
  | 'timeout'
  | 'unreadable_response'
  | 'inconsistent_response'
  | 'invalid_request'
  | 'no_conversation'
  | 'forbidden'
  | 'internal';

export type KiloChatSendFailure = {
  ok: false;
  delivery: KiloChatDelivery;
  code: KiloChatFailureCode;
  /** Fixed operator text; never parser diagnostics or exception messages. */
  error: string;
  /** HTTP status when a response was received, `null` when none was. */
  status: number | null;
};

export type KiloChatSendResult = PostMessageAsUserOk | KiloChatSendFailure;

type KiloChatDestination =
  | { ok: true; baseUrl: string }
  | { ok: false; reason: 'missing_configuration' | 'invalid_url' | 'disallowed_origin' };

function failure(
  delivery: KiloChatDelivery,
  code: KiloChatFailureCode,
  error: string,
  status: number | null = null
): KiloChatSendFailure {
  return { ok: false, delivery, code, error, status };
}

function isAllowedKiloChatOrigin(url: URL): boolean {
  if (url.protocol === 'https:' && url.hostname === 'chat.kiloapps.io') return true;
  if (url.hostname === 'localhost' || url.hostname === '127.0.0.1') return true;
  return false;
}

/**
 * Reads the internal-call destination. `requireInternalUrl` is set by the STS
 * switch: STS never sources the destination from the browser-exposed
 * `NEXT_PUBLIC_*` fallback, so a deployment with only the public var refuses
 * instead of minting and sending to it.
 */
function readKiloChatDestination(requireInternalUrl: boolean): KiloChatDestination {
  let raw = process.env.KILO_CHAT_INTERNAL_URL;
  if (!raw && !requireInternalUrl) {
    raw = process.env.NEXT_PUBLIC_KILO_CHAT_URL;
    if (raw) {
      console.warn(
        'KILO_CHAT_INTERNAL_URL is not set; falling back to NEXT_PUBLIC_KILO_CHAT_URL for the kilo-chat internal call. Set KILO_CHAT_INTERNAL_URL to remove this fallback.'
      );
    }
  }
  if (!raw) return { ok: false, reason: 'missing_configuration' };

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return { ok: false, reason: 'invalid_url' };
  }
  if (!isAllowedKiloChatOrigin(parsed)) return { ok: false, reason: 'disallowed_origin' };
  return { ok: true, baseUrl: raw };
}

type CredentialRead =
  | { kind: 'headers'; headers: Record<string, string> }
  | { kind: 'error'; error: unknown };

type SettledCredential = CredentialRead | { kind: 'deadline' };

async function settleBeforeDeadline(
  credential: Promise<CredentialRead>,
  deadline: number
): Promise<SettledCredential> {
  const expired = Promise.withResolvers<{ kind: 'deadline' }>();
  const timer = setTimeout(
    () => expired.resolve({ kind: 'deadline' }),
    Math.max(0, deadline - Date.now())
  );
  try {
    return await Promise.race([credential, expired.promise]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The secret reader's `SecretUnavailableError` carries the policy answer: a
 * non-retryable reason is a permanent refusal, a retryable one a transient
 * outage. Read it structurally so the secrets client stays out of this bundle,
 * and never copy its message.
 */
function secretReadRetryable(error: unknown): boolean | null {
  if (!(error instanceof Error) || error.name !== 'SecretUnavailableError') return null;
  if (!('retryable' in error)) return null;
  return typeof error.retryable === 'boolean' ? error.retryable : null;
}

/** One send with its delivery classification; never rejects. */
export async function postMessageAsUser(
  params: PostMessageAsUserParams
): Promise<KiloChatSendResult> {
  // Vercel production always sends only the post-as-user STS token; the switch governs the other
  // deployments, where `legacy` keeps the shared secret and local development may opt into STS.
  const usesSts = process.env.VERCEL_ENV === 'production' || KILO_CHAT_SENDER_AUTH === 'sts';
  const destination = readKiloChatDestination(usesSts);
  if (!destination.ok) {
    if (destination.reason === 'disallowed_origin') {
      return failure('refused', 'configuration', 'kilo-chat internal URL is not an allowed origin');
    }
    if (destination.reason === 'invalid_url') {
      return failure('refused', 'configuration', 'kilo-chat internal URL is invalid');
    }
    return failure(
      'refused',
      'configuration',
      usesSts
        ? 'KILO_CHAT_INTERNAL_URL is not configured'
        : 'Neither KILO_CHAT_INTERNAL_URL nor NEXT_PUBLIC_KILO_CHAT_URL is configured'
    );
  }
  const baseUrl = destination.baseUrl;

  if (usesSts) {
    if (process.env.VERCEL_ENV !== 'production' || process.env.VERCEL_TARGET_ENV !== 'production') {
      return failure('refused', 'policy', 'KILO_CHAT_SENDER_AUTH=sts requires Vercel production');
    }
    if (baseUrl !== KILO_CHAT_PRODUCTION_ORIGIN && baseUrl !== `${KILO_CHAT_PRODUCTION_ORIGIN}/`) {
      return failure(
        'refused',
        'policy',
        `KILO_CHAT_SENDER_AUTH=sts requires the receiver URL ${KILO_CHAT_PRODUCTION_ORIGIN}`
      );
    }
  }

  const resolved = resolveServiceSenderAuth({
    auth: usesSts ? 'sts' : KILO_CHAT_SENDER_AUTH,
    url: baseUrl,
    runtime: process.env,
  });
  if (resolved.kind === 'refused') {
    return failure('refused', 'policy', `KILO_CHAT_SENDER_AUTH is refused: ${resolved.reason}`);
  }
  const sender =
    resolved.kind === 'sts' && process.env.KILO_STS_WORKLOAD !== undefined
      ? ({ kind: 'refused', reason: 'not_web_workload' } as const)
      : resolved;
  if (sender.kind === 'refused') {
    return failure('refused', 'policy', 'KILO_CHAT_SENDER_AUTH=sts is for the web app only');
  }

  const url = `${baseUrl.replace(/\/$/, '')}/internal/v1/post-message-as-user`;
  const deadline = sender.kind === 'sts' ? Date.now() + POST_MESSAGE_AS_USER_TIMEOUT_MS : null;

  // A settled promise, not a rejected one: a slow credential that rejects after
  // the deadline must not surface as an unhandled rejection.
  const credential = serviceSenderHeaders({
    sender,
    variable: 'KILO_CHAT_SENDER_AUTH',
    label: 'kilo-chat internal client',
    request: STS_KILO_CHAT_MESSAGES_POST_AS_USER,
    legacyHeaders: async () => {
      let internalApiSecret: string;
      try {
        internalApiSecret = await readInternalApiSecret();
      } catch (error) {
        const retryable = secretReadRetryable(error);
        if (retryable === null) throw error;
        throw new ServiceSenderCredentialError({
          kind: retryable ? 'unavailable' : 'refused',
          reason: retryable ? 'internal_api_secret_unavailable' : 'internal_api_secret_denied',
        });
      }
      if (!internalApiSecret) {
        throw new ServiceSenderCredentialError({
          kind: 'refused',
          reason: 'internal_api_secret_missing',
        });
      }
      return { 'x-internal-api-key': internalApiSecret };
    },
  }).then(
    headers => ({ kind: 'headers' as const, headers }),
    (error: unknown) => ({ kind: 'error' as const, error })
  );

  const settled =
    deadline === null ? await credential : await settleBeforeDeadline(credential, deadline);
  if (settled.kind === 'deadline') {
    return failure(
      'retryable',
      'credential_unavailable',
      'kilo-chat credential was not available before the deadline'
    );
  }
  if (settled.kind === 'error') {
    const refusal =
      settled.error instanceof ServiceSenderCredentialError ? settled.error.failure : null;
    return refusal?.kind === 'refused'
      ? failure('refused', 'policy', 'kilo-chat sender configuration was refused')
      : failure('retryable', 'credential_unavailable', 'kilo-chat credential is unavailable');
  }
  const headers = settled.headers;

  const remainingMs = deadline === null ? POST_MESSAGE_AS_USER_TIMEOUT_MS : deadline - Date.now();
  if (remainingMs <= 0) {
    return failure(
      'retryable',
      'credential_unavailable',
      'kilo-chat credential was not available before the deadline'
    );
  }

  const signal = AbortSignal.timeout(remainingMs);

  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...headers,
      },
      body: JSON.stringify(params),
      // Internal-only call between services; no caching.
      cache: 'no-store',
      // Never forward the credential or the prompt, even on a same-origin redirect.
      redirect: 'error',
      signal,
    });
  } catch (err) {
    if ((err instanceof Error && err.name === 'TimeoutError') || signal.aborted) {
      return failure('unconfirmed', 'timeout', 'kilo-chat did not answer before the deadline');
    }
    // The request may have reached kilo-chat before the connection failed, so
    // the delivery is unknown rather than safely retryable.
    return failure('unconfirmed', 'transport', 'kilo-chat could not be reached');
  }

  // kilo-chat's internal route returns a JSON body whether the outcome is
  // ok:true (200) or ok:false (400/403/404/500). Parse first, then validate
  // against the discriminated union so callers get a typed result regardless
  // of HTTP status.
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    if (signal.aborted) {
      return failure(
        'unconfirmed',
        'timeout',
        'kilo-chat did not answer before the deadline',
        res.status
      );
    }
    return failure(
      'unconfirmed',
      'unreadable_response',
      'kilo-chat returned an unreadable response',
      res.status
    );
  }

  const parsed = postMessageAsUserResultSchema.safeParse(body);
  if (!parsed.success) {
    // STS verification answers before the route's envelope.
    if (sender.kind === 'sts' && typeof body === 'object' && body !== null && 'error' in body) {
      if (res.status === 401 && body.error === 'invalid_token') {
        return failure('refused', 'forbidden', 'kilo-chat rejected the STS service token', 401);
      }
      if (res.status === 503 && body.error === 'temporarily_unavailable') {
        return failure(
          'retryable',
          'internal',
          'kilo-chat STS verification is temporarily unavailable',
          503
        );
      }
    }
    if (res.status === 403) {
      return failure(
        'refused',
        'forbidden',
        sender.kind === 'sts'
          ? 'kilo-chat rejected the STS service token'
          : 'kilo-chat rejected the internal-api-key',
        403
      );
    }
    return failure(
      'unconfirmed',
      'unreadable_response',
      'kilo-chat returned an unexpected payload',
      res.status
    );
  }

  if (parsed.data.ok) {
    if (!res.ok) {
      // A success envelope with a non-2xx status contradicts itself: the
      // message may or may not have been created.
      return failure(
        'unconfirmed',
        'inconsistent_response',
        'kilo-chat returned a success envelope with a non-2xx status',
        res.status
      );
    }
    return parsed.data;
  }

  // The receiver's own typed refusal: nothing was delivered.
  switch (parsed.data.code) {
    case 'invalid_request':
      return failure(
        'refused',
        'invalid_request',
        'kilo-chat rejected the message as invalid',
        res.status
      );
    case 'no_conversation':
      return failure(
        'refused',
        'no_conversation',
        'kilo-chat has no conversation for this user yet',
        res.status
      );
    case 'forbidden':
      return failure(
        'refused',
        'forbidden',
        'kilo-chat rejected the request credential',
        res.status
      );
    case 'internal':
      // The envelope reports a handler failure; whether the message was
      // created before it is not knowable here.
      return failure(
        'unconfirmed',
        'internal',
        'kilo-chat reported an internal failure',
        res.status
      );
  }
}
