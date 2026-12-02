import 'server-only';

import { randomUUID } from 'node:crypto';
import {
  WEB_CRON_EXECUTION_HEADER,
  WEB_CRON_MAX_DELAY_MS,
  WEB_CRON_SCHEDULED_AT_HEADER,
  WEB_CRON_WORKLOAD,
  webCronAllowsCatchUp,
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
// A claim only reserves the slot until execution starts. Past the lease another producer may
// take a claim that never started; a started slot is never released for re-execution.
const CLAIM_LEASE_MS = 60_000;

const CLAIM_SCRIPT = `
-- web-cron-claim
local current = redis.call('GET', KEYS[1])
if current == ARGV[1] then
  return {1, current}
end
if current then
  local claimedAt = tonumber(string.match(current, '^claimed:(%d+):'))
  if not claimedAt or claimedAt + tonumber(ARGV[3]) > tonumber(ARGV[2]) then
    return {0, current}
  end
end
if tonumber(ARGV[4]) > 0 then
  redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[4])
else
  redis.call('SET', KEYS[1], ARGV[1])
end
return {1, ARGV[1]}
`;

const START_SCRIPT = `
-- web-cron-start
if redis.call('GET', KEYS[1]) ~= ARGV[1] then
  return 0
end
if tonumber(ARGV[3]) > 0 then
  redis.call('SET', KEYS[1], ARGV[2], 'PX', ARGV[3])
else
  redis.call('SET', KEYS[1], ARGV[2])
end
return 1
`;

const FINISH_SCRIPT = `
-- web-cron-finish
if redis.call('GET', KEYS[1]) ~= ARGV[1] then
  return 0
end
if tonumber(ARGV[3]) > 0 then
  redis.call('SET', KEYS[1], ARGV[2], 'PX', ARGV[3])
else
  redis.call('SET', KEYS[1], ARGV[2])
end
return 1
`;

function claimOutcome(result: unknown): { owned: boolean; holder: string } | null {
  if (!Array.isArray(result) || typeof result[1] !== 'string') return null;
  if (result[0] === 1) return { owned: true, holder: result[1] };
  if (result[0] === 0) return { owned: false, holder: result[1] };
  return null;
}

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
    const [, startedAt] = value.split(':', 2);
    if (Date.now() < Number(startedAt) + EXECUTION_DEADLINE_MS) state = 'running';
  }
  if (value.startsWith('claimed:')) {
    const [, claimedAt] = value.split(':', 2);
    if (Date.now() < Number(claimedAt) + CLAIM_LEASE_MS) state = 'running';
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
  const legacyMode = mode === undefined || mode === '' || mode === 'legacy';
  if (!legacyMode && mode !== 'dual' && mode !== 'sts') return unavailable('not-started');

  const workerDelivery = request.headers.has(WEB_CRON_SCHEDULED_AT_HEADER);
  const nativeDelivery = request.headers.has('ce-vssscheduledat');
  if (!workerDelivery && !nativeDelivery && legacyMode) {
    return (await legacy()) ?? run(request);
  }
  if (workerDelivery && legacyMode) {
    return withExecution(
      Response.json({ error: 'Forbidden' }, { status: 403, headers: NO_STORE }),
      'not-started'
    );
  }

  const native = !workerDelivery && mode !== 'sts';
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
  const allowsCatchUp = webCronAllowsCatchUp(job);
  let maxDelay = allowsCatchUp ? Infinity : WEB_CRON_MAX_DELAY_MS;
  if (native && !allowsCatchUp) maxDelay = LEGACY_MAX_DELAY_MS;
  const slot = scheduledSlot(request, job, native, maxDelay);
  if (slot === null) {
    return Response.json(
      { error: 'Invalid schedule timestamp' },
      { status: 400, headers: NO_STORE }
    );
  }
  if (!native) observeInternalAuth('web', `cron.${job}`, 'sts', WEB_CRON_WORKLOAD);

  const key = cronRunLockRedisKey(`web-schedule:${job}:${slot}`);
  const stateTtlMs = allowsCatchUp ? 0 : STATE_TTL_MS;
  let redis: RedisClient;
  try {
    redis = await getDeferredRedisClient();
  } catch {
    console.error(JSON.stringify({ event: 'web_cron_store_unavailable', job, slot }));
    return unavailable('not-started');
  }

  const attempt = randomUUID();
  const claim = `claimed:${Date.now()}:${attempt}`;
  const running = `running:${Date.now()}:${attempt}`;
  try {
    const outcome = claimOutcome(
      await redis.eval(CLAIM_SCRIPT, [key], [claim, Date.now(), CLAIM_LEASE_MS, stateTtlMs])
    );
    if (outcome === null) return unavailable('ambiguous');
    if (!outcome.owned) return duplicate(outcome.holder);
  } catch {
    // A committed claim whose reply was lost stays a claim: it never started, so the other
    // producer may take it once the lease ends.
    try {
      const state = await redis.get<string>(key);
      if (state !== claim) return state === null ? unavailable('not-started') : duplicate(state);
    } catch {
      console.error(JSON.stringify({ event: 'web_cron_claim_ambiguous', job, slot }));
      return unavailable('ambiguous');
    }
  }

  try {
    if (Number(await redis.eval(START_SCRIPT, [key], [claim, running, stateTtlMs])) !== 1) {
      const state = await redis.get<string>(key);
      return state === null ? unavailable('not-started') : duplicate(state);
    }
  } catch {
    try {
      const state = await redis.get<string>(key);
      if (state !== running) {
        return state === null || state === claim ? unavailable('ambiguous') : duplicate(state);
      }
    } catch {
      console.error(JSON.stringify({ event: 'web_cron_start_ambiguous', job, slot }));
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
    if (Number(await redis.eval(FINISH_SCRIPT, [key], [running, state, stateTtlMs])) === 1) {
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
