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
import { dimensionKeyVariants, readDimensionKeysBulk } from './alert-keys';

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
  return readDimensionKeysBulk(
    kv,
    Array.from(dimensions, dimension =>
      alertMarkerKeyVariants(
        severity,
        alertType,
        dimension.provider,
        dimension.model,
        dimension.clientName
      )
    ),
    raw => Boolean(raw)
  );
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
 * Check whether alerts should be suppressed for many dimensions in bounded KV
 * multi-get batches. Each dimension checks its own severity and every higher
 * severity that suppresses it, preferring canonical markers over legacy
 * fallbacks. Returns a map keyed by `alertMarkerKey`; a missing marker is false.
 */
export async function readAlertSuppression(
  kv: KVNamespace,
  severity: AlertSeverity,
  alertType: string,
  dimensions: Iterable<AlertMarkerDimension>
): Promise<Map<string, boolean>> {
  const list = Array.from(dimensions);
  const severities = [severity, ...HIGHER_SEVERITIES[severity]];
  const variants = list.flatMap(dimension =>
    severities.map(checkSeverity =>
      alertMarkerKeyVariants(
        checkSeverity,
        alertType,
        dimension.provider,
        dimension.model,
        dimension.clientName
      )
    )
  );
  const markers = await readDimensionKeysBulk(kv, variants, raw => Boolean(raw));
  const suppressed = new Map<string, boolean>();
  for (const dimension of list) {
    const key = alertMarkerKey(
      severity,
      alertType,
      dimension.provider,
      dimension.model,
      dimension.clientName
    );
    let result = false;
    for (const checkSeverity of severities) {
      const { canonical } = alertMarkerKeyVariants(
        checkSeverity,
        alertType,
        dimension.provider,
        dimension.model,
        dimension.clientName
      );
      if (markers.get(canonical) === true) {
        result = true;
        break;
      }
    }
    suppressed.set(key, result);
  }
  return suppressed;
}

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
  const checkedSeverities = [severity, ...HIGHER_SEVERITIES[severity]];

  // Keep ticket cooldown checks on sequential single-key reads instead of
  // readDimensionKeysBulk. That helper batches only this dimension's severity
  // variants, while the ticket path stops at the first live marker and avoids
  // eagerly reading legacy and higher-severity keys when the current ticket
  // marker already suppresses it.
  if (severity === 'ticket') {
    for (const checkSeverity of checkedSeverities) {
      const { canonical, legacy } = alertMarkerKeyVariants(
        checkSeverity,
        alertType,
        provider,
        model,
        clientName
      );
      const existing = await kv.get(canonical);
      if (existing === null || existing === undefined) {
        if (legacy && (await kv.get(legacy))) return true;
        continue;
      }
      if (existing) return true;
    }
    return false;
  }

  // Check the current severity and each higher severity for the same dimension
  // in a single bounded multi-get batch. The batch stays within KV_BULK_GET_LIMIT
  // and preserves canonical-over-legacy resolution for each marker.
  const variants = checkedSeverities.map(checkSeverity =>
    alertMarkerKeyVariants(checkSeverity, alertType, provider, model, clientName)
  );
  const markers = await readDimensionKeysBulk(kv, variants, raw => Boolean(raw));
  for (const suppressed of markers.values()) {
    if (suppressed) return true;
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
  const { canonical } = alertMarkerKeyVariants(severity, alertType, provider, model, clientName);
  const value = new Date().toISOString();
  const ttl = cooldownForSeverity(severity);
  await kv.put(canonical, value, { expirationTtl: ttl });
}
