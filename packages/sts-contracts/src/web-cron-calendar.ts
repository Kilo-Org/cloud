import { Cron } from 'croner';
import { WEB_CRON_JOBS, WEB_CRON_MINUTE_MS, type WebCronJob } from './web-cron';

const calendar = new Map<WebCronJob, Cron>();

export function isWebCronSlot(job: WebCronJob, slot: number): boolean {
  if (!Number.isSafeInteger(slot) || slot < 0 || slot % WEB_CRON_MINUTE_MS !== 0) return false;
  let cron = calendar.get(job);
  if (cron === undefined) {
    cron = new Cron(WEB_CRON_JOBS[job].schedule, { timezone: 'UTC' });
    calendar.set(job, cron);
  }
  return cron.match(new Date(slot));
}
