import { isSecureBrowserAuthority } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { handleStandaloneOpenAiConnectCallback } from '@/lib/auth/openai/connect-callback';
import type { NextRequest } from 'next/server';

async function handler(request: NextRequest, _context: unknown) {
  const secure = isSecureBrowserAuthority();
  return handleStandaloneOpenAiConnectCallback(request, secure);
}

export { handler as GET };
