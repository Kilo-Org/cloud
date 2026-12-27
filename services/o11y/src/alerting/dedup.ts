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
import { dimensionKeyVariants } from './alert-keys';

function alertMarkerKeyVariants(
  severity: AlertSeverity,
  alertType: string,
  provider: string,
  model: string,
  clientName: string
) {
  return dimensionKeyVariants(`o11y:alert:${severity}:${alertType}`, provider, model, clientName);
}

export function alertMarkerKey(
  severity: AlertSeverity,
  alertType: string,
  provider: string,
  model: string,
  clientName: string
): string {
  return alertMarkerKeyVariants(severity, alertType, provider, model, clientName).canonical;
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
  const legacyByCanonical = new Map<string, string>();
  for (const dimension of dimensions) {
    const { canonical, legacy } = alertMarkerKeyVariants(
      severity,
      alertType,
      dimension.provider,
      dimension.model,
      dimension.clientName
    );
    if (!legacyByCanonical.has(canonical)) legacyByCanonical.set(canonical, legacy);
  }

  const fetchKeys: string[] = [];
  const seen = new Set<string>();
  for (const [canonical, legacy] of legacyByCanonical) {
    for (const key of canonical === legacy ? [canonical] : [canonical, legacy]) {
      if (seen.has(key)) continue;
      seen.add(key);
      fetchKeys.push(key);
    }
  }

  const rawValues = new Map<string, string | null>();
  for (let offset = 0; offset < fetchKeys.length; offset += KV_BULK_GET_LIMIT) {
    const chunk = fetchKeys.slice(offset, offset + KV_BULK_GET_LIMIT);
    const values = await kv.get(chunk);
    for (const key of chunk) rawValues.set(key, values.get(key) ?? null);
  }

  const markers = new Map<string, boolean>();
  for (const [canonical, legacy] of legacyByCanonical) {
    let raw = rawValues.get(canonical) ?? null;
    if (raw === null && legacy !== canonical) raw = rawValues.get(legacy) ?? null;
    markers.set(canonical, Boolean(raw));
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
  for (const checkSeverity of [severity, ...HIGHER_SEVERITIES[severity]]) {
    const { canonical, legacy } = alertMarkerKeyVariants(
      checkSeverity,
      alertType,
      provider,
      model,
      clientName
    );
    const existing = await kv.get(canonical);
    if (existing === null || existing === undefined) {
      if (legacy !== canonical && (await kv.get(legacy))) return true;
      continue;
    }
    if (existing) return true;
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
  const { canonical, legacy } = alertMarkerKeyVariants(
    severity,
    alertType,
    provider,
    model,
    clientName
  );
  const value = new Date().toISOString();
  const ttl = cooldownForSeverity(severity);
  const keys = canonical === legacy ? [canonical] : [legacy, canonical];
  for (const key of keys) {
    await kv.put(key, value, { expirationTtl: ttl });
  }
}
