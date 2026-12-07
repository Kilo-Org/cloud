import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { handleTRPCRequest } from '@/lib/trpc-route-handler';
import { INVALID_JSON, readJsonBody } from '@/lib/invalid-json-body';
import {
  codeIndexingGoneResponse,
  isCodeIndexingEnabled,
} from '@/lib/code-indexing/availability.server';
import { codeIndexingUtsRoute } from '@/lib/code-indexing/uts';
import * as z from 'zod';

export async function POST(request: NextRequest) {
  if (!isCodeIndexingEnabled()) {
    return codeIndexingGoneResponse();
  }

  const body = await readJsonBody(request);
  if (body === INVALID_JSON) {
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
