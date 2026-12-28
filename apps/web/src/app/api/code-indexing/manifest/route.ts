import type { NextRequest } from 'next/server';
import { handleTRPCRequest } from '@/lib/trpc-route-handler';
import {
  codeIndexingGoneResponse,
  isCodeIndexingEnabled,
} from '@/lib/code-indexing/availability.server';
import { codeIndexingUtsRoute } from '@/lib/code-indexing/uts';

export async function GET(request: NextRequest) {
  if (!isCodeIndexingEnabled()) {
    return codeIndexingGoneResponse();
  }

  const { searchParams } = new URL(request.url);
  const organizationId = searchParams.get('organizationId') || undefined;
  const projectId = searchParams.get('projectId');
  const gitBranch = searchParams.get('gitBranch');

  if (!projectId || !gitBranch) {
    return new Response(
      JSON.stringify({
        error: 'Missing required parameters: organizationId, projectId, gitBranch',
      }),
      { status: 400, headers: { 'Content-Type': 'application/json' } }
    );
  }

  return handleTRPCRequest(
    request,
    async caller => caller.codeIndexing.getManifest({ organizationId, projectId, gitBranch }),
    codeIndexingUtsRoute('manifest', organizationId)
  );
}
