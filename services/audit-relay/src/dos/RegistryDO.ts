import { retryable } from 'cloudflare:durable-objects';
import { DurableObject } from 'cloudflare:workers';
import type { Env } from '../env';

/** How far the scheduled Infisical audit exporter has written, as ISO window starts. */
export type InfisicalAuditCursor = {
  /** Last hourly window fully delivered. */
  hourlyThrough: string | null;
  /** The first hourly window ever attempted; persisted before delivery. */
  hourlyAnchor: string | null;
  /** Last daily window fully delivered. */
  dailyThrough: string | null;
  /** The first daily window ever attempted; persisted before delivery. */
  dailyAnchor: string | null;
  /** The last Axiom-delivered digest per archive key, so reconciliation never re-posts. */
  axiomDigests: Record<string, string>;
  /** A day being assembled from resumable hour parts. */
  dailyProgress: { day: string; nextHour: string } | null;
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
        hourlyAnchor: null,
        dailyThrough: null,
        dailyAnchor: null,
        axiomDigests: {},
        dailyProgress: null,
      };
    }
    const value = stored as {
      hourlyThrough?: unknown;
      hourlyAnchor?: unknown;
      dailyThrough?: unknown;
      dailyAnchor?: unknown;
      axiomDigests?: unknown;
      dailyProgress?: unknown;
    };
    const iso = (candidate: unknown): string | null =>
      typeof candidate === 'string' ? candidate : null;
    const digests: Record<string, string> = {};
    if (value.axiomDigests !== null && typeof value.axiomDigests === 'object') {
      for (const [key, digest] of Object.entries(value.axiomDigests)) {
        if (typeof digest === 'string') digests[key] = digest;
      }
    }
    const progress = value.dailyProgress;
    const dailyProgress =
      progress !== null &&
      typeof progress === 'object' &&
      typeof (progress as { day?: unknown }).day === 'string' &&
      typeof (progress as { nextHour?: unknown }).nextHour === 'string'
        ? {
            day: (progress as { day: string }).day,
            nextHour: (progress as { nextHour: string }).nextHour,
          }
        : null;
    return {
      hourlyThrough: iso(value.hourlyThrough),
      hourlyAnchor: iso(value.hourlyAnchor),
      dailyThrough: iso(value.dailyThrough),
      dailyAnchor: iso(value.dailyAnchor),
      axiomDigests: digests,
      dailyProgress,
    };
  }

  async writeInfisicalAuditCursor(cursor: InfisicalAuditCursor): Promise<void> {
    await this.ctx.storage.put(INFISICAL_AUDIT_CURSOR, cursor);
  }
}

export function getRegistryDOStub(env: Pick<Env, 'AUDIT_REGISTRY'>): DurableObjectStub<RegistryDO> {
  return env.AUDIT_REGISTRY.getByName('registry');
}
