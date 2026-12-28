import type { NextRequest } from 'next/server';
import { handleEmbeddingsRequest } from '@kilocode/web-shared/lib/ai-gateway/handlers/embeddings';
import { withRestTiming } from '@kilocode/web-shared/lib/observability/request-timing';

export const POST = withRestTiming('/api/v1/embeddings', (request: Request) =>
  handleEmbeddingsRequest(request as NextRequest)
);

export const maxDuration = 1800;
