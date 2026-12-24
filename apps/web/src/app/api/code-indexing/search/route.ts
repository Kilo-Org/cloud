import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { handleTRPCRequest } from '@/lib/trpc-route-handler';
import { BoundedJsonTooLargeError, readBoundedJson } from '@/lib/auth/bounded-json';
import {
  codeIndexingGoneResponse,
  isCodeIndexingEnabled,
} from '@/lib/code-indexing/availability.server';
import { codeIndexingUtsRoute } from '@/lib/code-indexing/uts';
import * as z from 'zod';

/** Bounds the query and the excluded-file list together. */
const MAX_SEARCH_BODY_BYTES = 256 * 1024;

export async function POST(request: NextRequest) {
  if (!isCodeIndexingEnabled()) {
    return codeIndexingGoneResponse();
  }

  let body: unknown;
  try {
    body = await readBoundedJson(request, MAX_SEARCH_BODY_BYTES);
  } catch (error) {
    if (!(error instanceof BoundedJsonTooLargeError)) throw error;
    return NextResponse.json(
      { error: 'Request body too large', message: 'Request body too large' },
      { status: 413 }
    );
  }
  if (body === undefined) {
    return NextResponse.json(
      { error: 'Invalid JSON body', message: 'Invalid JSON body' },
      { status: 400 }
    );
  }

  // Only the organization is read here, to bind a UTS token before the handler runs. The tRPC
  // procedure keeps validating the whole body, so the legacy path's answers stay unchanged.
  const organizationId = z
    .uuid()
    .nullable()
    .optional()
    .safeParse(
      typeof body === 'object' && body !== null && 'organizationId' in body
        ? body.organizationId
        : undefined
    );
  return handleTRPCRequest(
    request,
    // Targeted cast: body is untrusted JSON input, tRPC validates shape.
    async caller => caller.codeIndexing.search(body as never),
    codeIndexingUtsRoute('search', organizationId.success ? organizationId.data : null)
  );
}
