import 'server-only';
import {
  postMessageAsUserResultSchema,
  type PostMessageAsUserParams,
  type PostMessageAsUserResult,
} from '@kilocode/kilo-chat';
import { STS_KILO_CHAT_MESSAGES_POST_AS_USER } from '@kilocode/sts-contracts';
import { KILO_CHAT_SENDER_AUTH } from '@kilocode/web-shared/lib/config.server';
import { readInternalApiSecret } from '@kilocode/web-shared/lib/internal-api-secret';
import {
  resolveServiceSenderAuth,
  serviceSenderHeaders,
} from '@kilocode/web-shared/lib/service-sender-auth';

// 5s is well above kilo-chat's expected p99 for postMessageAsUser
// (~ a single DO RPC + a sendMessage) and well below Vercel's outer
// serverless function timeout, so a stuck request fails fast with a
// typed `internal` result instead of cascading into the wider request.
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
 *   call. Preferred so the key + prompt destination is never sourced from a
 *   browser-exposed `NEXT_PUBLIC_*` var. Falls back to
 *   `NEXT_PUBLIC_KILO_CHAT_URL` (with a warning) until the new var is
 *   provisioned on every project; a follow-up drops the fallback.
 * - `INTERNAL_API_SECRET` — shared secret with kilo-chat's Secrets Store
 *   binding. Already used by other cloud → service integrations.
 */

// Production custom domain in services/kilo-chat/wrangler.jsonc.
const KILO_CHAT_PRODUCTION_ORIGIN = 'https://chat.kiloapps.io';

function isAllowedKiloChatOrigin(url: URL): boolean {
  if (url.protocol === 'https:' && url.hostname === 'chat.kiloapps.io') return true;
  if (url.hostname === 'localhost' || url.hostname === '127.0.0.1') return true;
  return false;
}

function getKiloChatBaseUrl(): string {
  // Prefer the server-only KILO_CHAT_INTERNAL_URL so the internal-call
  // destination is never sourced from a browser-exposed NEXT_PUBLIC_* var.
  // Migration-safe fallback to NEXT_PUBLIC_KILO_CHAT_URL (with a warning) so an
  // environment that has not provisioned the new var yet keeps working rather
  // than repeating a wrong-config outage; a follow-up removes the fallback once
  // KILO_CHAT_INTERNAL_URL is confirmed on every project. Read process.env
  // directly rather than importing from `@kilocode/web-shared/lib/constants`: those constants are
  // marked required at import time, which crashes test setups if a var is
  // unset. This server-only client should fail loudly only when actually called.
  let raw = process.env.KILO_CHAT_INTERNAL_URL;
  let source = 'KILO_CHAT_INTERNAL_URL';
  if (!raw) {
    raw = process.env.NEXT_PUBLIC_KILO_CHAT_URL;
    source = 'NEXT_PUBLIC_KILO_CHAT_URL';
    if (raw) {
      console.warn(
        'KILO_CHAT_INTERNAL_URL is not set; falling back to NEXT_PUBLIC_KILO_CHAT_URL for the kilo-chat internal call. Set KILO_CHAT_INTERNAL_URL to remove this fallback.'
      );
    }
  }
  if (!raw) {
    throw new Error(
      'Neither KILO_CHAT_INTERNAL_URL nor NEXT_PUBLIC_KILO_CHAT_URL is configured, cannot reach kilo-chat internal routes'
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`${source} is not a valid URL`);
  }
  if (!isAllowedKiloChatOrigin(parsed)) {
    throw new Error(
      `Refusing to send the internal API key: ${parsed.origin} is not an allowed kilo-chat origin`
    );
  }
  return raw;
}

function timeoutResult(): PostMessageAsUserResult {
  return {
    ok: false,
    code: 'internal',
    error: `kilo-chat /internal/v1/post-message-as-user timed out after ${POST_MESSAGE_AS_USER_TIMEOUT_MS}ms`,
  };
}

async function headersBeforeDeadline(
  headers: Promise<Record<string, string>>,
  deadline: number
): Promise<Record<string, string> | null> {
  const expired = Promise.withResolvers<null>();
  const timer = setTimeout(() => expired.resolve(null), deadline - Date.now());
  try {
    return await Promise.race([headers, expired.promise]);
  } finally {
    clearTimeout(timer);
  }
}

export async function postMessageAsUser(
  params: PostMessageAsUserParams
): Promise<PostMessageAsUserResult> {
  const baseUrl = getKiloChatBaseUrl();
  if (KILO_CHAT_SENDER_AUTH === 'sts') {
    if (process.env.VERCEL_ENV !== 'production' || process.env.VERCEL_TARGET_ENV !== 'production') {
      throw new Error('KILO_CHAT_SENDER_AUTH=sts requires Vercel production');
    }
    if (baseUrl !== KILO_CHAT_PRODUCTION_ORIGIN && baseUrl !== `${KILO_CHAT_PRODUCTION_ORIGIN}/`) {
      throw new Error(
        `KILO_CHAT_SENDER_AUTH=sts requires the receiver URL ${KILO_CHAT_PRODUCTION_ORIGIN}`
      );
    }
  }
  const sender = resolveServiceSenderAuth({
    auth: KILO_CHAT_SENDER_AUTH,
    url: baseUrl,
    runtime: process.env,
  });
  const url = `${baseUrl.replace(/\/$/, '')}/internal/v1/post-message-as-user`;
  const deadline = sender.kind === 'sts' ? Date.now() + POST_MESSAGE_AS_USER_TIMEOUT_MS : null;
  const credential = serviceSenderHeaders({
    sender:
      sender.kind === 'sts' && process.env.KILO_STS_WORKLOAD !== undefined
        ? { kind: 'refused', reason: 'not_web_workload' }
        : sender,
    variable: 'KILO_CHAT_SENDER_AUTH',
    label: 'kilo-chat internal client',
    request: STS_KILO_CHAT_MESSAGES_POST_AS_USER,
    legacyHeaders: async () => {
      const internalApiSecret = await readInternalApiSecret();
      if (!internalApiSecret) {
        throw new Error(
          'INTERNAL_API_SECRET is not configured — cannot authenticate to kilo-chat internal routes'
        );
      }
      return { 'x-internal-api-key': internalApiSecret };
    },
  });
  const headers =
    deadline === null ? await credential : await headersBeforeDeadline(credential, deadline);
  const remainingMs = deadline === null ? POST_MESSAGE_AS_USER_TIMEOUT_MS : deadline - Date.now();
  if (headers === null || remainingMs <= 0) return timeoutResult();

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
    // AbortSignal.timeout fires with a TimeoutError DOMException. Map to a
    // typed `internal` result so callers don't have to know about fetch's
    // abort/network failure modes; same shape regardless of cause.
    if (err instanceof Error && err.name === 'TimeoutError') return timeoutResult();
    return {
      ok: false,
      code: 'internal',
      error: `kilo-chat /internal/v1/post-message-as-user fetch failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  // kilo-chat's internal route always returns a JSON body whether the
  // outcome is ok:true (200) or ok:false (400/403/404/500). Parse first,
  // then validate against the discriminated union so callers get a typed
  // result regardless of HTTP status.
  let body: unknown;
  try {
    body = await res.json();
  } catch (err) {
    if (deadline !== null && signal.aborted) return timeoutResult();
    throw new Error(
      `kilo-chat /internal/v1/post-message-as-user returned non-JSON response (HTTP ${res.status}): ${err instanceof Error ? err.message : String(err)}`
    );
  }

  const parsed = postMessageAsUserResultSchema.safeParse(body);
  if (!parsed.success) {
    if (sender.kind === 'sts' && typeof body === 'object' && body !== null && 'error' in body) {
      if (res.status === 401 && body.error === 'invalid_token') {
        return { ok: false, code: 'forbidden', error: 'kilo-chat rejected the STS service token' };
      }
      if (res.status === 503 && body.error === 'temporarily_unavailable') {
        return {
          ok: false,
          code: 'internal',
          error: 'kilo-chat STS verification is temporarily unavailable',
        };
      }
    }
    if (res.status === 403) {
      return {
        ok: false,
        code: 'forbidden',
        error:
          sender.kind === 'sts'
            ? 'kilo-chat rejected the STS service token'
            : 'kilo-chat rejected the internal-api-key',
      };
    }
    throw new Error(
      `kilo-chat /internal/v1/post-message-as-user returned unexpected payload (HTTP ${res.status}): ${parsed.error.message}`
    );
  }

  return parsed.data;
}
