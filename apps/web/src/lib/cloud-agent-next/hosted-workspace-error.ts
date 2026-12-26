import { TRPCClientError } from '@trpc/client';
import { TRPCError } from '@trpc/server';
import { getHTTPStatusCodeFromError } from '@trpc/server/http';
import { isTRPCErrorCode } from '@/lib/cloud-agent-next/cloud-agent-error';
import { readCloudAgentErrorFields } from '@kilocode/app-shared/cloud-agent-error';

/**
 * Propagate the Worker's hosted-workspace answers faithfully through the thin
 * proxy: client-actionable 4xx errors and retryable SERVICE_UNAVAILABLE keep
 * their code and message instead of collapsing into an internal error.
 */
export function rethrowHostedWorkspaceError(error: unknown): never {
  if (error instanceof TRPCError) throw error;
  if (error instanceof TRPCClientError) {
    const { code } = readCloudAgentErrorFields(error);
    if (code !== undefined && isTRPCErrorCode(code)) {
      const mapped = new TRPCError({ code, message: error.message, cause: error });
      if (getHTTPStatusCodeFromError(mapped) < 500 || code === 'SERVICE_UNAVAILABLE') {
        throw mapped;
      }
    }
  }
  throw error;
}
