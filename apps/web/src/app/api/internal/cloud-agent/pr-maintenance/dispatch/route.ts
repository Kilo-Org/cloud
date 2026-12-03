import { z } from 'zod';
import { after } from 'next/server';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { authorizeInternalRouteRequest } from '@/lib/internal-api-auth';
import { dispatchWatchPrMaintenance } from '@/lib/cloud-agent/watch-pr-maintenance';
import { enablePullRequestAutoFixWorkspaces } from '@/lib/cloud-agent/pr-auto-fix';

export const maxDuration = 180;
const inputSchema = z
  .object({
    watchId: z.string().uuid().optional(),
    limit: z.number().int().min(1).max(20).default(20),
  })
  .strict();

export async function POST(request: Request) {
  const auth = await authorizeInternalRouteRequest(
    request,
    'pr_maintenance_dispatch',
    'cloud-agent-pr-maintenance-dispatch'
  );
  if (auth instanceof Response) return auth;
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: 'Invalid JSON' }, { status: 400 });
  }
  const input = inputSchema.safeParse(body);
  if (!input.success)
    return Response.json({ error: 'Invalid maintenance dispatch request' }, { status: 400 });
  await dispatchWatchPrMaintenance(input.data);
  if (!input.data.watchId) {
    try {
      after(async () => {
        try {
          await enablePullRequestAutoFixWorkspaces();
        } catch {
          warnExceptInTest('pr_maintenance_enrollment_failed');
        }
      });
    } catch {
      warnExceptInTest('pr_maintenance_enrollment_schedule_failed');
    }
  }
  return Response.json({ scheduled: [] });
}
