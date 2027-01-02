import type { NextRequest } from 'next/server';
import { handleTRPCRequest } from '@/lib/trpc-route-handler';
import {
  codeIndexingGoneResponse,
  isCodeIndexingEnabled,
} from '@/lib/code-indexing/availability.server';
import { readCodeIndexingRequestBody } from '@/lib/code-indexing/request-body';
import { codeIndexingUtsRoute } from '@/lib/code-indexing/uts';

/** Bounds the query and the excluded-file list together. */
const MAX_SEARCH_BODY_BYTES = 256 * 1024;

export async function POST(request: NextRequest) {
  if (!isCodeIndexingEnabled()) {
    return codeIndexingGoneResponse();
  }

  // Only the organization is read here, to bind a UTS token before the handler runs. The tRPC
  // procedure keeps validating the whole body, so the legacy path's answers stay unchanged.
  const parsed = await readCodeIndexingRequestBody(request, MAX_SEARCH_BODY_BYTES);
  if (!parsed.ok) return parsed.response;
  return handleTRPCRequest(
    request,
    // Targeted cast: body is untrusted JSON input, tRPC validates shape.
    async caller => caller.codeIndexing.search(parsed.body as never),
    codeIndexingUtsRoute('search', parsed.organizationId)
  );
}
