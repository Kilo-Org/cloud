import 'server-only';

import { z } from 'zod';
import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';

const STATUS_PAGE_URL = 'https://status.kilo.ai/api/v2/summary.json';
const STATUS_PAGE_TIMEOUT_MS = 5_000;
const STATUS_PAGE_REVALIDATE_SECONDS = 30;
const KILOCLAW_COMPONENT_ID = 'pv5q35z5f729';
const ACTIVE_INCIDENT_STATUSES = new Set(['investigating', 'identified', 'monitoring']);
const IN_PROGRESS_MAINTENANCE_STATUSES = new Set(['in_progress', 'verifying']);

const logWarning = sentryLogger('kiloclaw-status-page', 'warning');

const statusPageComponentRefSchema = z.object({
  id: z.string(),
  name: z.string(),
});

const statusPageComponentSchema = statusPageComponentRefSchema.extend({
  status: z.string(),
});

const statusPageEntrySchema = z.object({
  status: z.string(),
  components: z.array(statusPageComponentRefSchema),
});

const statusPageSummarySchema = z.object({
  components: z.array(statusPageComponentSchema),
  incidents: z.array(statusPageEntrySchema),
  scheduled_maintenances: z.array(statusPageEntrySchema),
});

type StatusPageEntry = z.infer<typeof statusPageEntrySchema>;

function hasActiveEntryAffecting(entries: StatusPageEntry[], activeStatuses: Set<string>): boolean {
  return entries.some(
    entry =>
      activeStatuses.has(entry.status) &&
      entry.components.some(component => component.id === KILOCLAW_COMPONENT_ID)
  );
}

function isKiloClawDegraded(payload: unknown): boolean {
  const parsed = statusPageSummarySchema.safeParse(payload);
  if (!parsed.success) return false;
  const { components, incidents, scheduled_maintenances } = parsed.data;
  const component = components.find(entry => entry.id === KILOCLAW_COMPONENT_ID);
  if (!component) {
    logWarning(`Status page component ${KILOCLAW_COMPONENT_ID} not found in status page response`);
    return false;
  }
  if (component.status !== 'operational') return true;
  return (
    hasActiveEntryAffecting(incidents, ACTIVE_INCIDENT_STATUSES) ||
    hasActiveEntryAffecting(scheduled_maintenances, IN_PROGRESS_MAINTENANCE_STATUSES)
  );
}

export async function fetchKiloClawServiceDegraded(): Promise<boolean> {
  try {
    const response = await fetch(STATUS_PAGE_URL, {
      signal: AbortSignal.timeout(STATUS_PAGE_TIMEOUT_MS),
      next: { revalidate: STATUS_PAGE_REVALIDATE_SECONDS },
    });
    if (!response.ok) return false;
    return isKiloClawDegraded(await response.json());
  } catch {
    return false;
  }
}
