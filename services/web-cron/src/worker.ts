import {
  createWorkerServiceTokens,
  type MintBinding,
  type ServiceTokens,
} from '@kilocode/service-token-client';
import {
  WEB_CRON_CATCH_UP_LOOKBACK_MS,
  WEB_CRON_EXECUTION_HEADER,
  WEB_CRON_JOBS,
  WEB_CRON_MAX_DELAY_MS,
  WEB_CRON_MINUTE_MS,
  WEB_CRON_SCHEDULED_AT_HEADER,
  isWebCronJob,
  webCronAllowsCatchUp,
  webCronScope,
} from '@kilocode/sts-contracts';
import { isWebCronSlot, previousWebCronSlot } from '@kilocode/sts-contracts/web-cron-calendar';
import { z } from 'zod';

const jobNames = Object.keys(WEB_CRON_JOBS).filter(isWebCronJob);

const JobSchema = z.object({
  job: z.enum(jobNames),
  scheduledAt: z.number().int().nonnegative().multipleOf(WEB_CRON_MINUTE_MS),
});

type Job = z.infer<typeof JobSchema>;

type Env = {
  STS: MintBinding;
  JOB_QUEUE: Queue<Job>;
  WEB_APP_ORIGIN: string;
  WEB_CRON_ENABLED: string;
};

const CATCH_UP_RECONCILE_INTERVAL_MS = 60 * WEB_CRON_MINUTE_MS;

export function scheduledJobs(scheduledTime: number): Job[] {
  const scheduledAt = scheduledTime - (scheduledTime % WEB_CRON_MINUTE_MS);
  const jobs = jobNames
    .filter(job => isWebCronSlot(job, scheduledAt))
    .map(job => ({ job, scheduledAt }));
  for (const job of jobNames) {
    if (!webCronAllowsCatchUp(job)) continue;
    const missed = previousWebCronSlot(job, scheduledAt);
    if (missed === null) continue;
    const age = scheduledAt - missed;
    if (
      age >= WEB_CRON_MAX_DELAY_MS &&
      age <= WEB_CRON_CATCH_UP_LOOKBACK_MS &&
      (age - WEB_CRON_MAX_DELAY_MS) % CATCH_UP_RECONCILE_INTERVAL_MS === 0
    ) {
      jobs.push({ job, scheduledAt: missed });
    }
  }
  return jobs;
}

let serviceTokens: { binding: MintBinding; client: ServiceTokens } | undefined;
function tokensFor(binding: MintBinding): ServiceTokens {
  if (serviceTokens?.binding !== binding) {
    serviceTokens = { binding, client: createWorkerServiceTokens(binding) };
  }
  return serviceTokens.client;
}

async function deliver(message: Message<unknown>, env: Env, ctx: ExecutionContext): Promise<void> {
  const parsed = JobSchema.safeParse(message.body);
  if (!parsed.success) {
    console.error(JSON.stringify({ event: 'web_cron_invalid_message' }));
    message.ack();
    return;
  }
  const { job, scheduledAt } = parsed.data;
  if (!webCronAllowsCatchUp(job) && Date.now() - scheduledAt >= WEB_CRON_MAX_DELAY_MS) {
    console.error(JSON.stringify({ event: 'web_cron_expired_message', job, scheduledAt }));
    message.ack();
    return;
  }
  let token: string;
  try {
    token = await tokensFor(env.STS).get({ audience: 'web', scope: webCronScope(job) }, ctx);
  } catch {
    console.error(JSON.stringify({ event: 'web_cron_mint_unavailable', job, scheduledAt }));
    message.retry();
    return;
  }

  let response: Response;
  try {
    response = await fetch(new URL(WEB_CRON_JOBS[job].path, env.WEB_APP_ORIGIN), {
      headers: {
        authorization: `Bearer ${token}`,
        [WEB_CRON_SCHEDULED_AT_HEADER]: String(scheduledAt),
      },
      redirect: 'manual',
      // Discord's gateway listener allows eight hundred seconds, longer than other jobs.
      signal: AbortSignal.timeout(805_000),
    });
  } catch {
    console.error(JSON.stringify({ event: 'web_cron_delivery_ambiguous', job, scheduledAt }));
    message.retry();
    return;
  }

  const execution = response.headers.get(WEB_CRON_EXECUTION_HEADER);
  const fields = {
    event: 'web_cron_delivery',
    job,
    scheduledAt,
    status: response.status,
    execution,
  };
  if (response.ok && execution === 'completed') console.log(JSON.stringify(fields));
  else if (execution === 'running') console.warn(JSON.stringify(fields));
  else console.error(JSON.stringify(fields));

  if (
    (execution === 'not-started' && (response.status === 429 || response.status === 503)) ||
    (execution === null && (response.status === 502 || response.status === 503))
  ) {
    message.retry();
  } else {
    message.ack();
  }
  if (response.body) await response.body.cancel();
}

export default {
  async scheduled(controller, env) {
    if (env.WEB_CRON_ENABLED !== 'true') return;
    const jobs = scheduledJobs(controller.scheduledTime);
    if (jobs.length) await env.JOB_QUEUE.sendBatch(jobs.map(body => ({ body })));
  },
  async queue(batch, env, ctx) {
    if (env.WEB_CRON_ENABLED !== 'true') return;
    await Promise.all(batch.messages.map(async message => deliver(message, env, ctx)));
  },
} satisfies ExportedHandler<Env, unknown>;
