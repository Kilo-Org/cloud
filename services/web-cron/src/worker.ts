import {
  createWorkerServiceTokens,
  type MintBinding,
  type ServiceTokens,
} from '@kilocode/service-token-client';
import {
  WEB_CRON_JOBS,
  WEB_CRON_MAX_DELAY_MS,
  WEB_CRON_MINUTE_MS,
  WEB_CRON_SCHEDULED_AT_HEADER,
  isWebCronJob,
  webCronScope,
} from '@kilocode/sts-contracts';
import { Cron } from 'croner';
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

const calendar = jobNames.map(job => ({
  job,
  cron: new Cron(WEB_CRON_JOBS[job].schedule, { timezone: 'UTC' }),
}));

export function scheduledJobs(scheduledTime: number): Job[] {
  const scheduledAt = scheduledTime - (scheduledTime % WEB_CRON_MINUTE_MS);
  const minute = new Date(scheduledAt);
  return calendar.filter(({ cron }) => cron.match(minute)).map(({ job }) => ({ job, scheduledAt }));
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
  if (Date.now() - scheduledAt >= WEB_CRON_MAX_DELAY_MS) {
    console.error(JSON.stringify({ event: 'web_cron_expired_message', job, scheduledAt }));
    message.ack();
    return;
  }
  try {
    const token = await tokensFor(env.STS).get({ audience: 'web', scope: webCronScope(job) }, ctx);
    const response = await fetch(new URL(WEB_CRON_JOBS[job].path, env.WEB_APP_ORIGIN), {
      headers: {
        authorization: `Bearer ${token}`,
        [WEB_CRON_SCHEDULED_AT_HEADER]: String(scheduledAt),
      },
      redirect: 'manual',
      // Discord's gateway listener allows eight hundred seconds, longer than other jobs.
      signal: AbortSignal.timeout(805_000),
    });
    await response.body?.cancel();
    const fields = { event: 'web_cron_delivery', job, scheduledAt, status: response.status };
    if (response.ok) console.log(JSON.stringify(fields));
    else console.error(JSON.stringify(fields));
    if (response.status === 429 || response.status >= 500) message.retry();
    else message.ack();
  } catch {
    console.error(JSON.stringify({ event: 'web_cron_delivery_unavailable', job, scheduledAt }));
    message.retry();
  }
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
