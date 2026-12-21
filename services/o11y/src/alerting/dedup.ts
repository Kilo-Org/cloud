/**
 * KV-based alert deduplication for ticket and info alerts.
 *
 * Prevents the same alert from firing repeatedly by storing a cooldown
 * marker in KV with a TTL. Higher-severity alerts suppress lower-severity
 * ones for the same dimension. Page alerts use the episode state in
 * `alert-episode.ts`; their marker is still written on each page so a ticket
 * for the same dimension stays suppressed for the page cooldown.
 */

import type { AlertSeverity } from './slo-config';
import {
  PAGE_COOLDOWN_SECONDS,
  TICKET_COOLDOWN_SECONDS,
  INFO_COOLDOWN_SECONDS,
} from './slo-config';

export function alertMarkerKey(
  severity: AlertSeverity,
  alertType: string,
  provider: string,
  model: string,
  clientName: string
): string {
  return `o11y:alert:${severity}:${alertType}:${provider}:${model}:${clientName}`;
}

export type AlertMarkerDimension = {
  provider: string;
  model: string;
  clientName: string;
};

const KV_BULK_GET_LIMIT = 100;

/**
 * Check legacy cooldown markers for many dimensions in bounded KV multi-get
 * batches. Returns a map keyed by `alertMarkerKey`; a missing marker is false.
 */
export async function readAlertMarkers(
  kv: KVNamespace,
  severity: AlertSeverity,
  alertType: string,
  dimensions: Iterable<AlertMarkerDimension>
): Promise<Map<string, boolean>> {
  const keys: string[] = [];
  const seen = new Set<string>();
  for (const dimension of dimensions) {
    const key = alertMarkerKey(
      severity,
      alertType,
      dimension.provider,
      dimension.model,
      dimension.clientName
    );
    if (seen.has(key)) continue;
    seen.add(key);
    keys.push(key);
  }

  const markers = new Map<string, boolean>();
  for (let offset = 0; offset < keys.length; offset += KV_BULK_GET_LIMIT) {
    const chunk = keys.slice(offset, offset + KV_BULK_GET_LIMIT);
    const values = await kv.get(chunk);
    for (const key of chunk) {
      markers.set(key, Boolean(values.get(key)));
    }
  }
  return markers;
}

const COOLDOWN_SECONDS: Record<AlertSeverity, number> = {
  page: PAGE_COOLDOWN_SECONDS,
  ticket: TICKET_COOLDOWN_SECONDS,
  info: INFO_COOLDOWN_SECONDS,
};

function cooldownForSeverity(severity: AlertSeverity): number {
  return COOLDOWN_SECONDS[severity];
}

// Higher severities that suppress a given severity for the same dimension.
// Lower severities never suppress higher ones, so an early warning does not
// block escalation (e.g. an info alert at 60% does not suppress a ticket at 80%).
const HIGHER_SEVERITIES: Record<AlertSeverity, AlertSeverity[]> = {
  page: [],
  ticket: ['page'],
  info: ['page', 'ticket'],
};

/**
 * Check whether an alert should be suppressed.
 *
 * Returns true if the alert should be suppressed (i.e. we already fired
 * recently for this or a higher severity).
 */
export async function shouldSuppress(
  kv: KVNamespace,
  severity: AlertSeverity,
  alertType: string,
  provider: string,
  model: string,
  clientName: string
): Promise<boolean> {
  // Check the current severity and each higher severity for the same dimension
  // sequentially, stopping at the first marker. Keeping one lookup in flight
  // per dimension preserves the alert I/O concurrency bound.
  const existing = await kv.get(alertMarkerKey(severity, alertType, provider, model, clientName));
  if (existing) return true;

  for (const higher of HIGHER_SEVERITIES[severity]) {
    const higherExisting = await kv.get(
      alertMarkerKey(higher, alertType, provider, model, clientName)
    );
    if (higherExisting) return true;
  }

  return false;
}

/**
 * Record that an alert was fired, setting the cooldown TTL.
 */
export async function recordAlertFired(
  kv: KVNamespace,
  severity: AlertSeverity,
  alertType: string,
  provider: string,
  model: string,
  clientName: string
): Promise<void> {
  const key = alertMarkerKey(severity, alertType, provider, model, clientName);
  await kv.put(key, new Date().toISOString(), { expirationTtl: cooldownForSeverity(severity) });
}
