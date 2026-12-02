import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { handleTRPCRequest } from '@/lib/trpc-route-handler';
import { INVALID_JSON, readJsonBody } from '@/lib/invalid-json-body';
import {
  codeIndexingGoneResponse,
  isCodeIndexingEnabled,
} from '@/lib/code-indexing/availability.server';
import { codeIndexingUtsRoute } from '@/lib/code-indexing/uts';
import { CodebaseIndexingSearchRequestSchema } from '@/routers/code-indexing/code-indexing-router';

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

  const input = CodebaseIndexingSearchRequestSchema.safeParse(body);
  if (!input.success) {
    const message = input.error.issues
      .map(issue => `${issue.path.join('.')}: ${issue.message}`)
      .join(', ');
    return NextResponse.json({ error: 'Validation failed', message }, { status: 400 });
  }
  return handleTRPCRequest(
    request,
    async caller => caller.codeIndexing.search(input.data),
    codeIndexingUtsRoute('search', input.data.organizationId)
  );
}
