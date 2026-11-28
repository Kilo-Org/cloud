import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { isCronAuthorizationValid } from '@/lib/cron-auth';
import { generatePendingAgentBriefings } from '@/lib/agent-briefing/sweep';

export const maxDuration = 800;
export async function GET(request: Request) {
  const cronSecret = await readServerSecret('CRON_SECRET');
  if (!cronSecret || !isCronAuthorizationValid(request.headers.get('authorization'), cronSecret))
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  return Response.json({ success: true, ...(await generatePendingAgentBriefings()) });
}
