import { handleGatewayProfileRequest } from '@kilocode/web-shared/lib/ai-gateway/handlers/profile';
import { withRestTiming } from '@kilocode/web-shared/lib/observability/request-timing';

export const GET = withRestTiming('/api/v1/profile', handleGatewayProfileRequest);
