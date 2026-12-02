import 'server-only';

import { randomUUID } from 'node:crypto';
import {
  WEB_CRON_EXECUTION_HEADER,
  WEB_CRON_JOBS,
  WEB_CRON_MAX_DELAY_MS,
  WEB_CRON_SCHEDULED_AT_HEADER,
  WEB_CRON_WORKLOAD,
  webCronScope,
  type WebCronExecution,
  type WebCronJob,
} from '@kilocode/sts-contracts';
import { isWebCronSlot } from '@kilocode/sts-contracts/web-cron-calendar';
import { observeInternalAuth } from '@kilocode/worker-utils/internal-auth-observation';
import { getDeferredRedisClient, type RedisClient } from '@kilocode/web-shared/lib/redis';
import { cronRunLockRedisKey } from '@kilocode/web-shared/lib/redis-keys';
import { verifyServiceToken, webStsDeployment } from '@/lib/internal-api-auth';

const NO_STORE = { 'cache-control': 'no-store' };
const LEGACY_MAX_DELAY_MS = 2 * 24 * 60 * 60 * 1_000;
const STATE_TTL_MS = LEGACY_MAX_DELAY_MS + 15 * 60 * 1_000;
// The longest Vercel cron function may run for 800 seconds.
const EXECUTION_DEADLINE_MS = 800_000;

function withExecution(response: Response, state: WebCronExecution): Response {
  response.headers.set(WEB_CRON_EXECUTION_HEADER, state);
  return response;
}

function unavailable(state: 'not-started' | 'ambiguous'): Response {
  return withExecution(
    Response.json({ error: 'Service unavailable' }, { status: 503, headers: NO_STORE }),
    state
  );
}

function duplicate(value: string): Response {
  if (value === 'completed') {
    return withExecution(new Response(null, { status: 204, headers: NO_STORE }), value);
  }
  let state: WebCronExecution = value === 'failed' ? 'failed' : 'ambiguous';
  if (value.startsWith('running:')) {
    const [, claimedAt] = value.split(':', 2);
    if (Date.now() < Number(claimedAt) + EXECUTION_DEADLINE_MS) state = 'running';
  }
  return withExecution(
    Response.json({ error: 'Slot already claimed' }, { status: 409, headers: NO_STORE }),
    state
  );
}

function scheduledSlot(
  request: Request,
  job: WebCronJob,
  native: boolean,
  maxDelay: number
): number | null {
  const raw = request.headers.get(native ? 'ce-vssscheduledat' : WEB_CRON_SCHEDULED_AT_HEADER);
  if (raw === null) return null;
  if (
    native &&
    (request.headers.get('ce-type') !== 'com.vercel.schedule.v1beta' ||
      request.headers.get('ce-vssnamespace') !== 'default' ||
      request.headers.get('ce-vssschedulename') !== job)
  )
    return null;
  const slot = native ? Date.parse(raw) : Number(raw);
  const age = Date.now() - slot;
  return (!native && raw !== String(slot)) ||
    age < 0 ||
    age >= maxDelay ||
    !isWebCronSlot(job, slot)
    ? null
    : slot;
}

export async function runWebCron<R extends Request>(
  request: R,
  job: WebCronJob,
  legacy: () => Promise<Response | null>,
  run: (request: R) => Promise<Response>
): Promise<Response> {
  const mode = process.env.WEB_CRON_RECEIVER_AUTH;
  if (mode === undefined || mode === '' || mode === 'legacy') {
    return (await legacy()) ?? run(request);
  }
  if (mode !== 'dual' && mode !== 'sts') return unavailable('not-started');

  const native = mode === 'dual' && !request.headers.has(WEB_CRON_SCHEDULED_AT_HEADER);
  if (native) {
    const refused = await legacy();
    if (refused) return refused;
  } else {
    const deployment = await webStsDeployment();
    if (deployment === null) return unavailable('not-started');
    const scope = webCronScope(job);
    const verified = await verifyServiceToken(
      request,
      deployment,
      [{ scope, workload: WEB_CRON_WORKLOAD, caller: WEB_CRON_WORKLOAD }],
      `${deployment.origin}/.well-known/oauth-protected-resource/api/internal`
    );
    if (!verified.ok) return withExecution(verified.response, 'not-started');
  }

  // Vercel does not expire schedules with a specific day of the month. Both producers must
  // retain those slot receipts without expiration, even if the Worker delivered first.
  const allowsCatchUp = WEB_CRON_JOBS[job].schedule.split(' ')[2] !== '*';
  let maxDelay = WEB_CRON_MAX_DELAY_MS;
  if (native) maxDelay = allowsCatchUp ? Infinity : LEGACY_MAX_DELAY_MS;
  const slot = scheduledSlot(request, job, native, maxDelay);
  if (slot === null) {
    return Response.json(
      { error: 'Invalid schedule timestamp' },
      { status: 400, headers: NO_STORE }
    );
  }
  if (!native) observeInternalAuth('web', `cron.${job}`, 'sts', WEB_CRON_WORKLOAD);

  const key = cronRunLockRedisKey(`web-schedule:${job}:${slot}`);
  const expiration = allowsCatchUp ? {} : { px: STATE_TTL_MS };
  let redis: RedisClient;
  try {
    redis = await getDeferredRedisClient();
  } catch {
    console.error(JSON.stringify({ event: 'web_cron_store_unavailable', job, slot }));
    return unavailable('not-started');
  }

  const owner = `running:${Date.now()}:${randomUUID()}`;
  try {
    if ((await redis.set(key, owner, { nx: true, ...expiration })) === null) {
      const state = await redis.get<string>(key);
      return state === null ? unavailable('not-started') : duplicate(state);
    }
  } catch {
    // If the claim response was lost, only this invocation can still finish its own claim.
    try {
      const state = await redis.get<string>(key);
      if (state !== owner) return state === null ? unavailable('not-started') : duplicate(state);
    } catch {
      console.error(JSON.stringify({ event: 'web_cron_claim_ambiguous', job, slot }));
      return unavailable('ambiguous');
    }
  }

  let result: Response;
  let state: WebCronExecution;
  try {
    result = await run(request);
    state = result.ok ? 'completed' : 'failed';
  } catch {
    result = Response.json({ error: 'Job outcome unknown' }, { status: 500, headers: NO_STORE });
    state = 'ambiguous';
  }
  try {
    if ((await redis.set(key, state, { xx: true, ...expiration })) === 'OK') {
      if (state !== 'completed') {
        console.error(JSON.stringify({ event: 'web_cron_execution', job, slot, state }));
      }
      return withExecution(result, state);
    }
  } catch {
    // A lost write may have recorded the outcome, but never makes a second execution safe.
  }
  console.error(JSON.stringify({ event: 'web_cron_completion_ambiguous', job, slot }));
  return unavailable('ambiguous');
}
