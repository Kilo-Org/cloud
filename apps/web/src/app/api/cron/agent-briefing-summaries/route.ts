import { isCronAuthorizationValid } from '@/lib/cron-auth';
import { runWebCron } from '@/lib/web-cron-auth';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { generatePendingAgentBriefings } from '@/lib/agent-briefing/sweep';

export const maxDuration = 800;
export function GET(request: Request) {
  return runWebCron(
    request,
    'agent-briefing-summaries',
    async () => {
      const cronSecret = await readServerSecret('CRON_SECRET').catch(() => '');
      if (
        !cronSecret ||
        !isCronAuthorizationValid(request.headers.get('authorization'), cronSecret)
      )
        return Response.json({ error: 'Unauthorized' }, { status: 401 });
      return null;
    },
    executeScheduledJob
  );
}

async function executeScheduledJob() {
  return Response.json({ success: true, ...(await generatePendingAgentBriefings()) });
}
