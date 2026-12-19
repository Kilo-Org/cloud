import { NEXTAUTH_URL } from '@kilocode/web-shared/lib/config.server';
import { withAfterSignInAttributionProof } from '@/lib/auth/after-sign-in-attribution-proof-response';
import { handleStandaloneOpenAiConnectCallback } from '@/lib/auth/openai/connect-callback';
import type { NextRequest } from 'next/server';

async function handler(request: NextRequest, _context: unknown) {
  const secure = NEXTAUTH_URL.startsWith('https://') || process.env.VERCEL !== undefined;
  return withAfterSignInAttributionProof(request, () =>
    handleStandaloneOpenAiConnectCallback(request, secure)
  );
}

export { handler as GET };
