import type { CustomRouterErrorCode } from '@kilocode/auto-routing-contracts';
import type { TRPCError } from '@trpc/server';

export const CUSTOM_ROUTER_ERROR_TRPC_CODES: Record<CustomRouterErrorCode, TRPCError['code']> = {
  unauthorized: 'UNAUTHORIZED',
  forbidden: 'FORBIDDEN',
  router_not_found: 'NOT_FOUND',
  invalid_request: 'BAD_REQUEST',
  insufficient_balance: 'PRECONDITION_FAILED',
  quota_exceeded: 'TOO_MANY_REQUESTS',
  custom_router_unavailable: 'PRECONDITION_FAILED',
  stale_engine_identity: 'CONFLICT',
  internal_error: 'INTERNAL_SERVER_ERROR',
};
