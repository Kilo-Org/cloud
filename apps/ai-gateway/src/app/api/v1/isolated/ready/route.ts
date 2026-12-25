import { ISOLATED_REPOSITORY_INFERENCE_VERSION } from '@kilocode/web-shared/lib/ai-gateway/isolated-repository-inference';
import { resolveProviderApiKey } from '@kilocode/web-shared/lib/ai-gateway/providers/definitions/gateway-provider';
import { OPENROUTER } from '@kilocode/web-shared/lib/ai-gateway/providers/definitions/openrouter';

export async function GET() {
  const headers = { 'Cache-Control': 'no-store' };
  try {
    if (!(await resolveProviderApiKey(OPENROUTER.apiKey)).trim()) {
      throw new Error('Missing isolated inference credential');
    }
  } catch {
    return Response.json({ error: 'Isolated inference unavailable' }, { status: 503, headers });
  }
  return Response.json(
    { isolatedRepositoryInferenceVersion: ISOLATED_REPOSITORY_INFERENCE_VERSION },
    { headers }
  );
}
