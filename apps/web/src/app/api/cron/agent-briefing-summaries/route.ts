import { isCronAuthorizationValid } from '@/lib/cron-auth';
import { authorizeWebCron } from '@/lib/web-cron-auth';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { generatePendingAgentBriefings } from '@/lib/agent-briefing/sweep';

export const maxDuration = 800;
export async function GET(request: Request) {
  const unauthorized = await authorizeWebCron(request, 'agent-briefing-summaries', async () => {
    const cronSecret = await readServerSecret('CRON_SECRET').catch(() => '');
    if (!cronSecret || !isCronAuthorizationValid(request.headers.get('authorization'), cronSecret))
      return Response.json({ error: 'Unauthorized' }, { status: 401 });
    return null;
  });
  if (unauthorized) return unauthorized;
  return Response.json({ success: true, ...(await generatePendingAgentBriefings()) });
}
