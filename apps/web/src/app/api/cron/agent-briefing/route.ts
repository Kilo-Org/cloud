import { isCronAuthorizationValid } from '@/lib/cron-auth';
import { CRON_SECRET } from '@kilocode/web-shared/lib/config.server';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { sweepAgentBriefings } from '@/lib/agent-briefing/sweep';

export const maxDuration = 300;
export async function GET(request: Request) {
  const cronSecret = await readServerSecret('CRON_SECRET', CRON_SECRET).catch(() => '');
  if (!cronSecret || !isCronAuthorizationValid(request.headers.get('authorization'), cronSecret))
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  return Response.json({ success: true, ...(await sweepAgentBriefings()) });
}
