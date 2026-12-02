import type { ControlPlaneRequestInfo } from '@kilocode/web-shared/lib/trpc/control-plane-budget';
import { publicTrpcOpenApiProcedures } from '@/lib/openapi/trpc-registry';

/**
 * The public `usageAnalytics.*` procedures, whose documented contract names
 * `data.authRequiredReason` on the context-level UNAUTHORIZED.
 */
const AUTH_REQUIRED_REASON_PROCEDURES: ReadonlySet<string> = new Set(
  publicTrpcOpenApiProcedures
    .map(procedure => procedure.procedurePath)
    .filter(path => path.startsWith('usageAnalytics.'))
);

/**
 * Whether a refused `/api/trpc` request may carry `data.authRequiredReason`, from its parsed
 * procedure paths. A context refusal answers every call of a batch, so only a request whose
 * calls all are listed does; any other request keeps its answer unchanged.
 */
export function reportsAuthRequiredReason(info: ControlPlaneRequestInfo | undefined): boolean {
  const calls = info?.calls ?? [];
  return calls.length > 0 && calls.every(({ path }) => AUTH_REQUIRED_REASON_PROCEDURES.has(path));
}
