import 'server-only';

import {
  WEB_CRON_MAX_DELAY_MS,
  WEB_CRON_MINUTE_MS,
  WEB_CRON_SCHEDULED_AT_HEADER,
  WEB_CRON_WORKLOAD,
  webCronScope,
  type WebCronJob,
} from '@kilocode/sts-contracts';
import { observeInternalAuth } from '@kilocode/worker-utils/internal-auth-observation';
import { getDeferredRedisClient } from '@kilocode/web-shared/lib/redis';
import { cronRunLockRedisKey } from '@kilocode/web-shared/lib/redis-keys';
import { verifyServiceToken, webStsDeployment } from '@/lib/internal-api-auth';

const NO_STORE = { 'cache-control': 'no-store' };

function unavailable(): Response {
  return Response.json({ error: 'Service unavailable' }, { status: 503, headers: NO_STORE });
}

// Only one producer is admitted at a time. The existing Vercel schedule can remain
// configured during the cutover, but no legacy invocation can run after the switch.
export async function authorizeWebCron(
  request: Request,
  job: WebCronJob,
  legacy: () => Promise<Response | null>
): Promise<Response | null> {
  const mode = process.env.WEB_CRON_RECEIVER_AUTH;
  if (mode === undefined || mode === '' || mode === 'legacy') return legacy();
  if (mode !== 'sts') return unavailable();

  const deployment = await webStsDeployment();
  if (deployment === null) return unavailable();
  const scope = webCronScope(job);
  const verified = await verifyServiceToken(
    request,
    deployment,
    [{ scope, workload: WEB_CRON_WORKLOAD, caller: WEB_CRON_WORKLOAD }],
    `${deployment.origin}/.well-known/oauth-protected-resource/api/internal`
  );
  if (!verified.ok) return verified.response;

  const raw = request.headers.get(WEB_CRON_SCHEDULED_AT_HEADER);
  const slot = Number(raw);
  const now = Date.now();
  if (
    raw !== String(slot) ||
    !Number.isSafeInteger(slot) ||
    slot % WEB_CRON_MINUTE_MS !== 0 ||
    slot > now ||
    now - slot >= WEB_CRON_MAX_DELAY_MS
  ) {
    return Response.json(
      { error: 'Invalid schedule timestamp' },
      { status: 400, headers: NO_STORE }
    );
  }

  // Queue delivery is at least once. Claim the job and scheduled minute before
  // entering any handler; do not release on a lost response or an ambiguous failure.
  try {
    const redis = await getDeferredRedisClient();
    const claimed = await redis.set(cronRunLockRedisKey(`web-schedule:${job}:${slot}`), '1', {
      nx: true,
      px: WEB_CRON_MAX_DELAY_MS,
    });
    if (claimed !== 'OK') return new Response(null, { status: 204, headers: NO_STORE });
  } catch {
    console.error(JSON.stringify({ event: 'web_cron_claim_failed', job }));
    return unavailable();
  }

  observeInternalAuth('web', `cron.${job}`, 'sts', WEB_CRON_WORKLOAD);
  return null;
}
