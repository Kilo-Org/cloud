import 'server-only';

import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';

const STATUS_PAGE_URL = 'https://status.kilo.ai/api/v2/summary.json';
const STATUS_PAGE_TIMEOUT_MS = 5_000;
const KILOCLAW_COMPONENT_NAME = 'KiloClaw';
const ACTIVE_INCIDENT_STATUSES: Record<string, true> = {
  investigating: true,
  identified: true,
  monitoring: true,
};
const IN_PROGRESS_MAINTENANCE_STATUSES: Record<string, true> = {
  in_progress: true,
  verifying: true,
};

const logWarning = sentryLogger('kiloclaw-status-page', 'warning');

type StatusPageComponent = {
  id: string | null;
  name: string | null;
  status: string | null;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function parseComponents(value: unknown): StatusPageComponent[] {
  if (!Array.isArray(value)) return [];
  const components: StatusPageComponent[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    components.push({
      id: asString(entry.id),
      name: asString(entry.name),
      status: asString(entry.status),
    });
  }
  return components;
}

function affectsComponent(affectedComponents: unknown, component: StatusPageComponent): boolean {
  return parseComponents(affectedComponents).some(
    affected =>
      (component.id !== null && affected.id === component.id) ||
      (component.name !== null && affected.name === component.name)
  );
}

function hasActiveEntryAffecting(
  entries: unknown,
  component: StatusPageComponent,
  activeStatuses: Record<string, true>
): boolean {
  if (!Array.isArray(entries)) return false;
  return entries.some(entry => {
    if (!isRecord(entry)) return false;
    const status = asString(entry.status);
    return (
      status !== null &&
      activeStatuses[status] === true &&
      affectsComponent(entry.components, component)
    );
  });
}

function isKiloClawDegraded(summary: unknown): boolean {
  if (!isRecord(summary)) return false;
  const component = parseComponents(summary.components).find(
    entry => entry.name === KILOCLAW_COMPONENT_NAME
  );
  if (!component) {
    logWarning(
      `Status page component ${KILOCLAW_COMPONENT_NAME} not found in status page response`
    );
    return false;
  }
  if (component.status !== null && component.status !== 'operational') return true;
  return (
    hasActiveEntryAffecting(summary.incidents, component, ACTIVE_INCIDENT_STATUSES) ||
    hasActiveEntryAffecting(
      summary.scheduled_maintenances,
      component,
      IN_PROGRESS_MAINTENANCE_STATUSES
    )
  );
}

export async function fetchKiloClawServiceDegraded(): Promise<boolean> {
  try {
    const response = await fetch(STATUS_PAGE_URL, {
      signal: AbortSignal.timeout(STATUS_PAGE_TIMEOUT_MS),
    });
    if (!response.ok) return false;
    return isKiloClawDegraded(await response.json());
  } catch {
    return false;
  }
}
