import { handleModelsByProviderRequest } from '@kilocode/web-shared/lib/ai-gateway/handlers/models-by-provider';
import { withRestTiming } from '@kilocode/web-shared/lib/observability/request-timing';

export const GET = withRestTiming('/api/v1/models-by-provider', handleModelsByProviderRequest);
export const HEAD = withRestTiming('/api/v1/models-by-provider', handleModelsByProviderRequest);
