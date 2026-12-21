import { cronAuthorizationRefusal } from '@/lib/cron-auth';
import { sweepAgentBriefings } from '@/lib/agent-briefing/sweep';

export const maxDuration = 300;
export async function GET(request: Request) {
  const refusal = await cronAuthorizationRefusal(request);
  if (refusal) return refusal;
  return Response.json({ success: true, ...(await sweepAgentBriefings()) });
}
