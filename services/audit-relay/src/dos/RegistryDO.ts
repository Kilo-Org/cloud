import { retryable } from 'cloudflare:durable-objects';
import { DurableObject } from 'cloudflare:workers';
import type { Env } from '../env';

/** One exact hourly part of a day, checkpointed before its Axiom forward. */
export type DailyPartEntry = { key: string; digest: string; events: number; posted: boolean };

/** An hour that could not be exported, with the source rows earlier observed. */
export type FailedHour = {
  hourStart: string;
  minObservedEvents: number;
  sampleEventIds?: string[];
  unrecoverable?: boolean;
  lastAttemptAt?: number;
};

/** A day being assembled from exact, resumable hour part keys. */
export type DailyProgress = {
  day: string;
  hours: Record<string, DailyPartEntry>;
  gaps: FailedHour[];
};

/** A day whose manifest is incomplete, with its exact trusted manifest. */
export type DailyGap = {
  day: string;
  manifestKey: string;
  manifestDigest: string;
  failedHours: FailedHour[];
  lastAttemptAt?: number;
};

/** How far the scheduled Infisical audit exporter has written, as ISO window starts. */
export type InfisicalAuditCursor = {
  /** Last hourly window fully delivered (contiguous R2 + Axiom receipt). */
  hourlyThrough: string | null;
  /** Last hourly window scanned, which may be past an undelivered gap. */
  hourlyScannedThrough: string | null;
  /** The first hourly window ever attempted; persisted before delivery. */
  hourlyAnchor: string | null;
  /** Last daily window fully delivered (a manifest with no gaps). */
  dailyThrough: string | null;
  /** Last daily window scanned, which may be past an incomplete day. */
  dailyScannedThrough: string | null;
  /** The first daily window ever attempted; persisted before delivery. */
  dailyAnchor: string | null;
  /** The last Axiom-delivered digest per archive key, so reconciliation never re-posts. */
  axiomDigests: Record<string, string>;
  /** A fresh-scan day being assembled from exact, resumable hour part keys. */
  dailyProgress: DailyProgress | null;
  /** A gap-repair day, kept apart so a paused repair never blocks fresh scans. */
  dailyRepair: DailyProgress | null;
  /** Consecutive budget deferrals of the oldest hourly window. */
  hourlyDeferredAttempts: number;
  /** An hourly R2 object written but not yet confirmed by Axiom. */
  pendingHourly: { hourStart: string; key: string; digest: string } | null;
  /** Hours that could never be exported (size at the floor or archive caps). */
  hourlyGaps: FailedHour[];
  /** Days whose manifest is incomplete (one or more unexportable hours). */
  dailyGaps: DailyGap[];
};

const INFISICAL_AUDIT_CURSOR = 'infisical-audit:cursor';

/** The old registry's last archived sequence seeds the read-only hole check. */
export class RegistryDO extends DurableObject<Env> {
  static {
    /* oxlint-disable typescript/unbound-method -- Cloudflare needs the original prototype functions; a bound copy loses the mark. */
    retryable(this.prototype.legacyFloor);
    retryable(this.prototype.readInfisicalAuditCursor);
    /* oxlint-enable typescript/unbound-method */
  }

  async legacyFloor(stream: string): Promise<number> {
    return (await this.ctx.storage.get<{ seq: number }>(`head:${stream}`))?.seq ?? 0;
  }

  /**
   * The exporter's checkpoint. A missing or malformed value restarts the
   * bounded catch-up from the previous hour/day; it never restarts from zero,
   * so an object is written at most once per window.
   */
  async readInfisicalAuditCursor(): Promise<InfisicalAuditCursor> {
    const stored = await this.ctx.storage.get<unknown>(INFISICAL_AUDIT_CURSOR);
    if (stored === null || typeof stored !== 'object') {
      return {
        hourlyThrough: null,
        hourlyScannedThrough: null,
        hourlyAnchor: null,
        dailyThrough: null,
        dailyScannedThrough: null,
        dailyAnchor: null,
        axiomDigests: {},
        dailyProgress: null,
        dailyRepair: null,
        hourlyDeferredAttempts: 0,
        pendingHourly: null,
        hourlyGaps: [],
        dailyGaps: [],
      };
    }
    const readHours = (hours: unknown): Record<string, DailyPartEntry> => {
      const result: Record<string, DailyPartEntry> = {};
      if (hours === null || typeof hours !== 'object') return result;
      for (const [hh, entry] of Object.entries(hours)) {
        if (entry === null || typeof entry !== 'object') continue;
        const { key, digest, events, posted } = entry as {
          key?: unknown;
          digest?: unknown;
          events?: unknown;
          posted?: unknown;
        };
        if (
          typeof key === 'string' &&
          typeof digest === 'string' &&
          typeof events === 'number' &&
          Number.isInteger(events) &&
          typeof posted === 'boolean'
        ) {
          result[hh] = { key, digest, events, posted };
        }
      }
      return result;
    };
    const readFailedHours = (candidate: unknown): FailedHour[] => {
      if (!Array.isArray(candidate)) return [];
      const result: FailedHour[] = [];
      for (const item of candidate) {
        if (typeof item === 'string') {
          result.push({ hourStart: item, minObservedEvents: 1 });
          continue;
        }
        if (item === null || typeof item !== 'object') continue;
        const fields = item as {
          hourStart?: unknown;
          minObservedEvents?: unknown;
          sampleEventIds?: unknown;
          unrecoverable?: unknown;
          lastAttemptAt?: unknown;
        };
        if (typeof fields.hourStart !== 'string') continue;
        const failed: FailedHour = {
          hourStart: fields.hourStart,
          minObservedEvents:
            typeof fields.minObservedEvents === 'number' &&
            Number.isInteger(fields.minObservedEvents) &&
            fields.minObservedEvents >= 1
              ? fields.minObservedEvents
              : 1,
        };
        if (fields.unrecoverable === true) failed.unrecoverable = true;
        if (Array.isArray(fields.sampleEventIds)) {
          failed.sampleEventIds = fields.sampleEventIds
            .filter((id): id is string => typeof id === 'string')
            .slice(0, 32);
        }
        if (typeof fields.lastAttemptAt === 'number' && Number.isFinite(fields.lastAttemptAt)) {
          failed.lastAttemptAt = fields.lastAttemptAt;
        }
        result.push(failed);
      }
      return result;
    };
    const readProgress = (candidate: unknown): DailyProgress | null => {
      if (candidate === null || typeof candidate !== 'object') return null;
      const fields = candidate as { day?: unknown; hours?: unknown; gaps?: unknown };
      if (typeof fields.day !== 'string') return null;
      return {
        day: fields.day,
        hours: readHours(fields.hours),
        gaps: readFailedHours(fields.gaps),
      };
    };
    const readDailyGaps = (candidate: unknown): DailyGap[] => {
      if (!Array.isArray(candidate)) return [];
      const result: DailyGap[] = [];
      for (const item of candidate) {
        if (typeof item === 'string') {
          result.push({ day: item, manifestKey: '', manifestDigest: '', failedHours: [] });
          continue;
        }
        if (item === null || typeof item !== 'object') continue;
        const fields = item as {
          day?: unknown;
          manifestKey?: unknown;
          manifestDigest?: unknown;
          failedHours?: unknown;
          lastAttemptAt?: unknown;
        };
        if (typeof fields.day !== 'string') continue;
        const dailyGap: DailyGap = {
          day: fields.day,
          manifestKey: typeof fields.manifestKey === 'string' ? fields.manifestKey : '',
          manifestDigest: typeof fields.manifestDigest === 'string' ? fields.manifestDigest : '',
          failedHours: readFailedHours(fields.failedHours),
        };
        if (typeof fields.lastAttemptAt === 'number' && Number.isFinite(fields.lastAttemptAt)) {
          dailyGap.lastAttemptAt = fields.lastAttemptAt;
        }
        result.push(dailyGap);
      }
      return result;
    };
    const value = stored as {
      hourlyThrough?: unknown;
      hourlyScannedThrough?: unknown;
      hourlyAnchor?: unknown;
      dailyThrough?: unknown;
      dailyScannedThrough?: unknown;
      dailyAnchor?: unknown;
      axiomDigests?: unknown;
      dailyProgress?: unknown;
      dailyRepair?: unknown;
      hourlyDeferredAttempts?: unknown;
      pendingHourly?: unknown;
      hourlyGaps?: unknown;
      dailyGaps?: unknown;
    };
    const iso = (candidate: unknown): string | null =>
      typeof candidate === 'string' ? candidate : null;
    const digests: Record<string, string> = {};
    if (value.axiomDigests !== null && typeof value.axiomDigests === 'object') {
      for (const [key, digest] of Object.entries(value.axiomDigests)) {
        if (typeof digest === 'string') digests[key] = digest;
      }
    }
    const dailyProgress = readProgress(value.dailyProgress);
    const dailyRepair = readProgress(value.dailyRepair);
    const pending = value.pendingHourly;
    const pendingHourly =
      pending !== null &&
      typeof pending === 'object' &&
      typeof (pending as { hourStart?: unknown }).hourStart === 'string' &&
      typeof (pending as { key?: unknown }).key === 'string' &&
      typeof (pending as { digest?: unknown }).digest === 'string'
        ? {
            hourStart: (pending as { hourStart: string }).hourStart,
            key: (pending as { key: string }).key,
            digest: (pending as { digest: string }).digest,
          }
        : null;
    const hourlyThrough = iso(value.hourlyThrough);
    const dailyThrough = iso(value.dailyThrough);
    return {
      hourlyThrough,
      // An older checkpoint predates the scan cursor: it mirrors the delivered one.
      hourlyScannedThrough: iso(value.hourlyScannedThrough) ?? hourlyThrough,
      hourlyAnchor: iso(value.hourlyAnchor),
      dailyThrough,
      dailyScannedThrough: iso(value.dailyScannedThrough) ?? dailyThrough,
      dailyAnchor: iso(value.dailyAnchor),
      axiomDigests: digests,
      dailyProgress,
      dailyRepair,
      hourlyDeferredAttempts:
        typeof value.hourlyDeferredAttempts === 'number' &&
        Number.isInteger(value.hourlyDeferredAttempts) &&
        value.hourlyDeferredAttempts >= 0
          ? value.hourlyDeferredAttempts
          : 0,
      pendingHourly,
      hourlyGaps: readFailedHours(value.hourlyGaps),
      dailyGaps: readDailyGaps(value.dailyGaps),
    };
  }

  async writeInfisicalAuditCursor(cursor: InfisicalAuditCursor): Promise<void> {
    await this.ctx.storage.put(INFISICAL_AUDIT_CURSOR, cursor);
  }
}

export function getRegistryDOStub(env: Pick<Env, 'AUDIT_REGISTRY'>): DurableObjectStub<RegistryDO> {
  return env.AUDIT_REGISTRY.getByName('registry');
}
