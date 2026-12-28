import type { NextRequest } from 'next/server';
import { PLATFORM } from '@/lib/integrations/core/constants';
import { handlePlatformOAuthConnect } from '@/lib/integrations/oauth/routes';

export function GET(request: NextRequest) {
  return handlePlatformOAuthConnect(request, PLATFORM.LINEAR);
}
