import type { NextRequest } from 'next/server';
import { handleLlmProxyRequest } from '@kilocode/web-shared/lib/ai-gateway/handlers/llm-proxy';
import { withRestTiming } from '@kilocode/web-shared/lib/observability/request-timing';

// Google's SDKs default to the `v1beta` API version, so Gemini generateContent requests arrive here.
export const POST = withRestTiming('/api/v1beta/[...path]', (request: Request) =>
  handleLlmProxyRequest(request as NextRequest)
);

export const maxDuration = 1800;
