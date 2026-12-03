import { isCronAuthorizationValid } from '@/lib/cron-auth';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { browserSessionSetup } from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { reconcileBrowserSessionRetirements } from '@kilocode/web-shared/lib/uts-bff/web-browser-retirement';

export async function GET(request: Request): Promise<Response> {
  const cronSecret = await readServerSecret('CRON_SECRET').catch(() => '');
  if (!isCronAuthorizationValid(request.headers.get('authorization'), cronSecret)) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const setup = browserSessionSetup(undefined, undefined, 'existing');
  if (setup !== null) {
    await reconcileBrowserSessionRetirements(setup);
  }
  return new Response(null, { status: 204 });
}
