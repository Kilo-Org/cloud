import type { GatewayRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';

/**
 * How this request chose the model it serves.
 *
 * `sticky` reused the session's remembered model, `weighted` made a fresh
 * weighted pick on a cache miss, `sticky_miss_repick` made a fresh pick because
 * the remembered model was no longer an eligible candidate, and `fallback`
 * served the static fallback model because no configured model was eligible.
 */
export type AutoFreePickSource = 'sticky' | 'weighted' | 'sticky_miss_repick' | 'fallback';

/**
 * Request correlation for the resolution line. The session id comes from the
 * request headers and is null when the client sends none; it is separate from
 * the sticky-routing identity, which may fall back to the prompt cache key or
 * the caller. Values are bounded by the header limits but are not trusted.
 */
export type AutoFreeResolutionTelemetry = {
  sessionId: string | null;
  vercelRequestId: string | null;
  feature: string | null;
};

/** The CLI session id shape that Code Review attempts use as `cliSessionId`. */
const CLI_SESSION_ID = /^ses_[A-Za-z0-9]+$/;

/** Vercel's `x-vercel-id`: one or more `::`-separated platform segments. */
const VERCEL_REQUEST_ID = /^(?:[a-z0-9]+::)+[a-z0-9-]+$/;

/**
 * Correlation ids are client-supplied headers, so only the known shapes are
 * logged. Any other text, such as an email address or a credential pasted into
 * the session header, is dropped rather than persisted.
 */
function correlatedSessionId(value: string | null): string | null {
  return value !== null && CLI_SESSION_ID.test(value) ? value : null;
}

/**
 * Vercel sets `VERCEL=1` and writes `x-vercel-id` on every invocation, so the
 * header is platform-controlled there. Outside Vercel the value is caller
 * input, and only the expected platform shape would survive the check anyway.
 */
function correlatedVercelRequestId(value: string | null): string | null {
  if (process.env.VERCEL !== '1' || value === null) return null;
  return VERCEL_REQUEST_ID.test(value) ? value : null;
}

/**
 * One structured line per kilo-auto/free resolution, so Axiom can join every
 * routing decision to its session and Code Review outcome. It carries public
 * model ids plus the request's correlation ids only: no user, organization,
 * prompt, token, or address. Correlation ids with an unexpected shape are
 * logged as null.
 */
export function emitAutoFreeResolution(input: {
  requestedModel: string;
  resolvedModel: string;
  pickSource: AutoFreePickSource;
  eligibleCount: number;
  apiKind: GatewayRequest['kind'] | null;
  telemetry: AutoFreeResolutionTelemetry;
}): void {
  console.log(
    JSON.stringify({
      event: 'auto_free_resolution',
      requested_model: input.requestedModel,
      resolved_model: input.resolvedModel,
      pick_source: input.pickSource,
      eligible_count: input.eligibleCount,
      session_id: correlatedSessionId(input.telemetry.sessionId),
      vercel_request_id: correlatedVercelRequestId(input.telemetry.vercelRequestId),
      feature: input.telemetry.feature,
      api_kind: input.apiKind,
    })
  );
}
