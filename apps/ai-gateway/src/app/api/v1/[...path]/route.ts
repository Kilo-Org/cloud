import { type NextRequest, NextResponse } from 'next/server';
import { handleLlmProxyRequest } from '@kilocode/web-shared/lib/ai-gateway/handlers/llm-proxy';
import { handleOrganizationModelsRequest } from '@kilocode/web-shared/lib/ai-gateway/handlers/organization-models';
import { withRestTiming } from '@kilocode/web-shared/lib/observability/request-timing';

const ORGANIZATION_MODELS_PATH = /^\/api\/v1\/organizations\/([^/]+)\/models\/?$/;
const ORGANIZATION_MODELS_PATTERN = '/api/v1/organizations/[id]/models';

type OrganizationModelsContext = { params: Promise<{ id: string }> };

const organizationModels = withRestTiming<OrganizationModelsContext>(
  ORGANIZATION_MODELS_PATTERN,
  (request, ctx) =>
    handleOrganizationModelsRequest(request as NextRequest, ctx as OrganizationModelsContext)
);

const llmProxyPost = withRestTiming('/api/v1/[...path]', (request: Request) =>
  handleLlmProxyRequest(request as NextRequest)
);

export async function POST(request: Request) {
  if (ORGANIZATION_MODELS_PATH.test(new URL(request.url).pathname)) {
    return new Response(null, { status: 405 });
  }
  return llmProxyPost(request);
}

export async function GET(request: NextRequest) {
  const match = ORGANIZATION_MODELS_PATH.exec(new URL(request.url).pathname);
  if (!match) {
    return new Response(null, { status: 405 });
  }
  let id: string;
  try {
    id = decodeURIComponent(match[1]);
  } catch {
    return NextResponse.json({ error: 'Invalid organization ID' }, { status: 400 });
  }
  return organizationModels(request, { params: Promise.resolve({ id }) });
}

export const maxDuration = 1800;
