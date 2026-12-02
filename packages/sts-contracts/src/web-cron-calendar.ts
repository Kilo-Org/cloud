import { Cron } from 'croner';
import { WEB_CRON_JOBS, WEB_CRON_MINUTE_MS, type WebCronJob } from './web-cron';

const calendar = new Map<WebCronJob, Cron>();

function cronFor(job: WebCronJob): Cron {
  let cron = calendar.get(job);
  if (cron === undefined) {
    cron = new Cron(WEB_CRON_JOBS[job].schedule, { timezone: 'UTC' });
    calendar.set(job, cron);
  }
  return cron;
}

export function isWebCronSlot(job: WebCronJob, slot: number): boolean {
  if (!Number.isSafeInteger(slot) || slot < 0 || slot % WEB_CRON_MINUTE_MS !== 0) return false;
  return cronFor(job).match(new Date(slot));
}

export function previousWebCronSlot(job: WebCronJob, before: number): number | null {
  const [previous] = cronFor(job).previousRuns(1, new Date(before));
  if (previous === undefined) return null;
  const slot = previous.getTime();
  return slot < before && isWebCronSlot(job, slot) ? slot : null;
}
