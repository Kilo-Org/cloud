import { handleAutoRoutingPreview } from '@kilocode/web-shared/lib/ai-gateway/handlers/auto-routing-preview';
import { withRestTiming } from '@kilocode/web-shared/lib/observability/request-timing';

export const POST = withRestTiming('/api/v1/auto-routing/preview', handleAutoRoutingPreview);
