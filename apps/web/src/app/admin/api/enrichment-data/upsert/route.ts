import type { NextRequest } from 'next/server';
import { TRPCError } from '@trpc/server';
import { auditedAdminRoute } from '@kilocode/web-shared/lib/admin/admin-action-audit';
import { BoundedJsonTooLargeError, readBoundedJson } from '@/lib/auth/bounded-json';
import { handleTRPCRequest } from '@/lib/trpc-route-handler';
import type { enrichment_data } from '@kilocode/db/schema';

type EnrichmentData = typeof enrichment_data.$inferSelect;

/** Bounds the enrichment provider payloads one row stores. */
const MAX_ENRICHMENT_BODY_BYTES = 1024 * 1024;

async function readEnrichmentBody(request: NextRequest): Promise<unknown> {
  let body: unknown;
  try {
    body = await readBoundedJson(request, MAX_ENRICHMENT_BODY_BYTES);
  } catch (error) {
    if (!(error instanceof BoundedJsonTooLargeError)) throw error;
    throw new TRPCError({ code: 'PAYLOAD_TOO_LARGE', message: 'Request body too large' });
  }
  if (body === undefined) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'Invalid JSON body' });
  }
  return body;
}

export const PUT = auditedAdminRoute(
  {
    kind: 'exempt',
    reason:
      'covered by tRPC admin.enrichmentData.upsert, whose adminAudit meta records user.enrichment_data.upsert',
  },
  async (request: NextRequest) => {
    // The body is read inside the handler, which runs only for an authenticated caller.
    return handleTRPCRequest<{ success: boolean; data: EnrichmentData }>(request, async caller => {
      const body = await readEnrichmentBody(request);
      // Targeted cast: the body is untrusted JSON; the procedure's input schema validates it.
      return caller.admin.enrichmentData.upsert(body as never);
    });
  }
);
