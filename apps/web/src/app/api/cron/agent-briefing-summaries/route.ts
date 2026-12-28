import { cronAuthorizationRefusal } from '@/lib/cron-auth';
import { generatePendingAgentBriefings } from '@/lib/agent-briefing/sweep';

export const maxDuration = 800;
export async function GET(request: Request) {
  const refusal = await cronAuthorizationRefusal(request);
  if (refusal) return refusal;
  return Response.json({ success: true, ...(await generatePendingAgentBriefings()) });
}
