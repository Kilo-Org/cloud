import { cronAuthorizationRefusal } from '@/lib/cron-auth';
import { existingBrowserSessionSetup } from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { reconcileBrowserSessionRetirements } from '@kilocode/web-shared/lib/uts-bff/web-browser-retirement';

export async function GET(request: Request): Promise<Response> {
  const refusal = await cronAuthorizationRefusal(request);
  if (refusal) return refusal;
  const setup = existingBrowserSessionSetup();
  if (setup !== null) {
    await reconcileBrowserSessionRetirements(setup);
  }
  return new Response(null, { status: 204 });
}
