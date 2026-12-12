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
 * the caller. Every value is already bounded by the header limits.
 */
export type AutoFreeResolutionTelemetry = {
  sessionId: string | null;
  vercelRequestId: string | null;
  feature: string | null;
};

/**
 * One structured line per kilo-auto/free resolution, so Axiom can join every
 * routing decision to its session and Code Review outcome. It carries public
 * model ids plus the request's correlation ids only: no user, organization,
 * prompt, token, or address.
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
      session_id: input.telemetry.sessionId,
      vercel_request_id: input.telemetry.vercelRequestId,
      feature: input.telemetry.feature,
      api_kind: input.apiKind,
    })
  );
}
