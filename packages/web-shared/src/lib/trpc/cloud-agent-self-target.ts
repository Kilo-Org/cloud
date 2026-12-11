import { TRPCError } from '@trpc/server';
import { CLOUD_AGENT_SELF_TARGET_ERROR_CODE } from '@kilocode/app-shared/cloud-agent-error';

/**
 * The answer for a Cloud Agent management call whose target is the invoking
 * workspace session. A workspace manages its direct children only, so the
 * Worker refuses this call by design; it is a client error, not a defect.
 */
export const CLOUD_AGENT_SELF_TARGET_REFUSAL_MESSAGE =
  'The invoking chat is not a child session. Child-session tools manage direct children only.';

function field(source: unknown, key: string): unknown {
  if (typeof source !== 'object' || source === null) return undefined;
  return (source as Record<string, unknown>)[key];
}

/**
 * Whether any error in this bounded cause chain carries the Worker's self-target
 * refusal code. The tRPC code stays `FORBIDDEN` for every management refusal, so
 * this client code is the only marker that separates the deliberate self refusal
 * from a genuine cross-session target.
 */
function isSelfTargetRefusal(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth <= 3; depth += 1) {
    for (const data of [field(current, 'data'), field(field(current, 'shape'), 'data')]) {
      if (field(field(data, 'clientError'), 'code') === CLOUD_AGENT_SELF_TARGET_ERROR_CODE) {
        return true;
      }
    }
    current = field(current, 'cause');
  }
  return false;
}

/**
 * The typed answer for the Worker's deliberate self-target refusal, or undefined
 * for every other failure. A genuine cross-session target keeps its own error so
 * it still reaches the error tracker.
 */
export function cloudAgentSelfTargetRefusalError(error: unknown): TRPCError | undefined {
  if (!isSelfTargetRefusal(error)) return undefined;
  return new TRPCError({
    code: 'FORBIDDEN',
    message: CLOUD_AGENT_SELF_TARGET_REFUSAL_MESSAGE,
    cause: error,
  });
}

type CloudAgentMiddlewareResult = { ok: true } | { ok: false; error: TRPCError };

/**
 * Classifies the Worker's self-target refusal before the tRPC Sentry middleware
 * sees it. The mapped `FORBIDDEN` is the 4xx every caller already treats as a
 * client answer, so no defect is filed, and one structured line keeps the
 * refusal countable. Every other failure passes through unchanged.
 */
export const cloudAgentSelfTargetMiddleware = async <TResult extends CloudAgentMiddlewareResult>({
  path,
  next,
}: {
  path: string;
  next: () => Promise<TResult>;
}): Promise<TResult> => {
  const result = await next();
  if (result.ok) return result;
  const refusal = cloudAgentSelfTargetRefusalError(result.error);
  if (refusal === undefined) return result;
  try {
    console.log(JSON.stringify({ type: 'cloud_agent_self_target_refused', path }));
  } catch {
    // Logging must never throw into the request path.
  }
  // Keep every field tRPC put on the result (including its middleware marker)
  // and replace only the error the outer middleware will receive.
  return { ...result, error: refusal } as TResult;
};
