import { randomUUID } from 'node:crypto';
import { after, NextResponse, type NextRequest } from 'next/server';
import { SUPPORT_VSCODE_INSTALL_URL } from '@kilocode/app-shared/support';
import { capturePostHogBatch } from '@kilocode/web-shared/lib/posthog';

const REDIRECT_URL = SUPPORT_VSCODE_INSTALL_URL;
const POSTHOG_COOKIE_PATTERN = /^ph_.*_posthog$/;

export const dynamic = 'force-dynamic';

function getDistinctId(request: NextRequest): string {
  for (const cookie of request.cookies.getAll()) {
    if (!POSTHOG_COOKIE_PATTERN.test(cookie.name)) continue;
    try {
      let value = cookie.value;
      try {
        value = decodeURIComponent(value);
      } catch {
        // Use the raw cookie value when it is not percent-encoded.
      }
      const parsed = JSON.parse(value) as { distinct_id?: unknown };
      if (typeof parsed.distinct_id === 'string' && parsed.distinct_id.length > 0) {
        return parsed.distinct_id;
      }
    } catch {
      // Skip a cookie that cannot be parsed and try the next one.
    }
  }
  return randomUUID();
}

export function GET(request: NextRequest): NextResponse {
  const distinctId = getDistinctId(request);
  const response = NextResponse.redirect(REDIRECT_URL, 307);

  try {
    after(async () => {
      try {
        await capturePostHogBatch([
          {
            distinctId,
            event: 'vscode_marketplace_redirect',
            properties: { source: 'vscode-marketplace-page' },
          },
        ]);
      } catch {
        // Analytics must never affect the redirect.
      }
    });
  } catch {
    // Scheduling analytics must never affect the redirect.
  }

  return response;
}
