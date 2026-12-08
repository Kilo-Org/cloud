import { retryable } from 'cloudflare:durable-objects';
import { DurableObject } from 'cloudflare:workers';
import type { Env } from '../env';
import { ARCHIVE_PREFIX } from '../relay/archive';

/** One exact hourly part of a day, checkpointed before its Axiom forward. */
export type DailyPartEntry = { key: string; digest: string; events: number; posted: boolean };

/** A day being assembled from exact, resumable hour part keys. */
export type DailyProgress = {
  day: string;
  hours: Record<string, DailyPartEntry>;
  gaps: string[];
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
  /** A day being assembled from exact, resumable hour part keys. */
  dailyProgress: DailyProgress | null;
  /** Consecutive budget deferrals of the oldest hourly window. */
  hourlyDeferredAttempts: number;
  /** An hourly R2 object written but not yet confirmed by Axiom. */
  pendingHourly: { hourStart: string; key: string; digest: string } | null;
  /** Permanent operator-attention gaps: ISO hour starts, never auto-cleared. */
  hourlyGaps: string[];
  /** Permanent operator-attention gaps: `YYYY-MM-DD` days, never auto-cleared. */
  dailyGaps: string[];
  /** Permanently failed hours inside `dailyGaps` days: ISO hour starts. */
  dailyGappedHours: string[];
};

const INFISICAL_AUDIT_CURSOR = 'infisical-audit:cursor';

/** The 720 h delete-proof window a rollout baseline must outlive before it is trusted. */
export const ROLLOUT_BASELINE_WARMUP_MS = 720 * 60 * 60 * 1000;

/**
 * Per-stream Axiom ingestion watermark: contiguous `through`, plus ahead ranges.
 * `baselineSeq`/`baselineAt` record a one-time rollout seed for a pre-existing stream:
 * sequences at or below the baseline predate ack tracking, so they are trusted only
 * once the baseline is a full 720 h old (by then every pre-rollout batch has aged out
 * of the delete-proof window and everything inside it carries an ack receipt).
 */
type AxiomAckState = {
  through: number;
  ahead: [number, number][];
  baselineSeq: number;
  baselineAt: number;
};

/**
 * Notes one Axiom-acked batch in the registry. A failed note is logged, never thrown:
 * the delivery already succeeded, and a lost note only keeps custody conservative.
 */
export async function noteAxiomAcked(
  env: Pick<Env, 'AUDIT_REGISTRY'>,
  stream: string,
  fromSeq: number,
  toSeq: number
): Promise<void> {
  try {
    await getRegistryDOStub(env).noteAxiomAcked(stream, fromSeq, toSeq);
  } catch {
    console.error(JSON.stringify({ event: 'audit_relay.axiom_ack_note_failed', stream }));
  }
}

/** The old registry's last archived sequence seeds the read-only hole check. */
export class RegistryDO extends DurableObject<Env> {
  static {
    /* oxlint-disable typescript/unbound-method -- Cloudflare needs the original prototype functions; a bound copy loses the mark. */
    retryable(this.prototype.legacyFloor);
    retryable(this.prototype.stsBundleCustody);
    retryable(this.prototype.noteAxiomAcked);
    retryable(this.prototype.readInfisicalAuditCursor);
    /* oxlint-enable typescript/unbound-method */
  }

  async legacyFloor(stream: string): Promise<number> {
    return (await this.ctx.storage.get<{ seq: number }>(`head:${stream}`))?.seq ?? 0;
  }

  /**
   * Authoritative retained-custody totals over every `sts:*:bundle:*` stream, for the
   * hourly sweep log the STS delete gate verifies: parked manual-resend records, rows
   * whose Axiom copy is still owed, and unresolved sequence holes — each stream freshly
   * hole-checked first. Streams are enumerated from the archive's own prefixes plus this
   * registry's legacy `head:` inventory (custody-only actors an archive listing can miss).
   * Any enumeration or per-stream failure throws, so the caller logs no counts at all.
   */
  /**
   * Records that Axiom has ingested `stream`'s batch `[fromSeq, toSeq]` (called only
   * after its HTTP 200). The contiguous watermark advances only across gap-free ranges;
   * out-of-order acks wait in `ahead` (capped — overflow simply cannot advance the
   * watermark, which custody reads as pending). The watermark seeds at the stream's
   * verified legacy floor (0 for direct-era streams) and only ever advances across
   * gap-free ranges: a first ack for [10, 12] on a floor-0 stream leaves `through` at
   * 0 (custody stays pending) until [1, 9] is acked. It never seeds from the acked
   * batch itself.
   */
  async noteAxiomAcked(stream: string, fromSeq: number, toSeq: number): Promise<void> {
    if (
      !Number.isSafeInteger(fromSeq) ||
      !Number.isSafeInteger(toSeq) ||
      fromSeq < 1 ||
      toSeq < fromSeq
    ) {
      return;
    }
    const key = `axiom_acked:${stream}`;
    const floor = await this.legacyFloor(stream);
    const current = (await this.ctx.storage.get<AxiomAckState>(key)) ?? {
      through: floor,
      ahead: [],
      baselineSeq: floor,
      baselineAt: 0,
    };
    if (toSeq <= current.through) return;
    let { through } = current;
    const ranges = [...current.ahead, [fromSeq, toSeq] as [number, number]].sort(
      (a, b) => a[0] - b[0]
    );
    const ahead: [number, number][] = [];
    for (const [from, to] of ranges) {
      if (from <= through + 1) {
        through = Math.max(through, to);
      } else {
        const last = ahead[ahead.length - 1];
        if (last !== undefined && from <= last[1] + 1) last[1] = Math.max(last[1], to);
        else ahead.push([from, to]);
      }
    }
    await this.ctx.storage.put<AxiomAckState>(key, {
      through,
      ahead: ahead.slice(0, 64),
      baselineSeq: current.baselineSeq ?? floor,
      baselineAt: current.baselineAt ?? 0,
    });
  }

  async stsBundleCustody(): Promise<{
    hotCopyParked: number;
    deadLetterAxiomOwed: number;
    directAxiomPending: number;
    incompleteScans: number;
    sequenceHoles: number;
    streamsChecked: number;
  }> {
    const streams = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < 50; page += 1) {
      const listed = await this.env.AUDIT_ARCHIVE.list({
        prefix: `${ARCHIVE_PREFIX}sts:`,
        delimiter: '/',
        limit: 1000,
        cursor,
      });
      for (const prefix of listed.delimitedPrefixes) {
        const stream = prefix.slice(ARCHIVE_PREFIX.length, -1);
        if (/^sts:[^:]+:bundle:/.test(stream)) streams.add(stream);
      }
      cursor = listed.truncated ? listed.cursor : undefined;
      if (cursor === undefined) break;
      if (page === 49) throw new Error('sts bundle stream enumeration truncated');
    }
    const heads = await this.ctx.storage.list({ prefix: 'head:' });
    for (const key of heads.keys()) {
      const stream = key.slice('head:'.length);
      if (/^sts:[^:]+:bundle:/.test(stream)) streams.add(stream);
    }
    let hotCopyParked = 0;
    let deadLetterAxiomOwed = 0;
    let directAxiomPending = 0;
    let incompleteScans = 0;
    let sequenceHoles = 0;
    const ordered = [...streams];
    for (let at = 0; at < ordered.length; at += 8) {
      const wave = ordered.slice(at, at + 8);
      const results = await Promise.all(
        wave.map(async stream => {
          const verifier = this.env.AUDIT_VERIFIER.getByName(`holes:${stream}`);
          await verifier.check(stream);
          const [counts, holes, acked] = await Promise.all([
            this.env.AUDIT_STREAM.getByName(stream).custodyCounts(),
            verifier.holeCustody(),
            this.ctx.storage.get<AxiomAckState>(`axiom_acked:${stream}`),
          ]);
          return { stream, counts, holes, acked };
        })
      );
      for (const { stream, counts, holes, acked } of results) {
        hotCopyParked += counts.hotCopyParked;
        deadLetterAxiomOwed += counts.axiomOwed;
        sequenceHoles += holes.unresolvedHoles;
        if (!holes.complete) incompleteScans += 1;
        // A direct batch sits in R2 awaiting Axiom while the acked watermark trails the
        // archived head. No ack record at all counts only once the head has moved past
        // the legacy floor (direct-era batches exist); at or below it, legacy custody
        // counts above are the whole story.
        // First sight of a pre-existing stream: persist its one-time rollout baseline
        // at the verifier's archived head. Post-baseline acks advance contiguously from
        // there; the baseline itself is trusted only after a full 720 h warm-up.
        let ackState = acked;
        if (ackState === undefined) {
          ackState = {
            through: holes.highSeq,
            ahead: [],
            baselineSeq: holes.highSeq,
            baselineAt: holes.highSeq > holes.legacyFloor ? Date.now() : 0,
          };
          await this.ctx.storage.put(`axiom_acked:${stream}`, ackState);
        }
        const baselineSeq = ackState.baselineSeq ?? holes.legacyFloor;
        const baselineAt = ackState.baselineAt ?? 0;
        const baselineWarming =
          baselineSeq > holes.legacyFloor && Date.now() - baselineAt < ROLLOUT_BASELINE_WARMUP_MS;
        if (ackState.through < holes.highSeq || ackState.ahead.length > 0 || baselineWarming) {
          directAxiomPending += 1;
        }
      }
    }
    return {
      hotCopyParked,
      deadLetterAxiomOwed,
      directAxiomPending,
      incompleteScans,
      sequenceHoles,
      streamsChecked: ordered.length,
    };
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
        hourlyDeferredAttempts: 0,
        pendingHourly: null,
        hourlyGaps: [],
        dailyGaps: [],
        dailyGappedHours: [],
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
    const readGapStrings = (candidate: unknown, field: 'hourStart' | 'day'): string[] => {
      if (!Array.isArray(candidate)) return [];
      const result: string[] = [];
      for (const item of candidate) {
        if (typeof item === 'string') {
          result.push(field === 'day' ? item.slice(0, 10) : item);
          continue;
        }
        if (item === null || typeof item !== 'object') continue;
        const value = (item as { hourStart?: unknown; day?: unknown })[field];
        if (typeof value === 'string') result.push(field === 'day' ? value.slice(0, 10) : value);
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
        gaps: readGapStrings(fields.gaps, 'hourStart'),
      };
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
      hourlyDeferredAttempts?: unknown;
      pendingHourly?: unknown;
      hourlyGaps?: unknown;
      dailyGaps?: unknown;
      dailyGappedHours?: unknown;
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
      hourlyDeferredAttempts:
        typeof value.hourlyDeferredAttempts === 'number' &&
        Number.isInteger(value.hourlyDeferredAttempts) &&
        value.hourlyDeferredAttempts >= 0
          ? value.hourlyDeferredAttempts
          : 0,
      pendingHourly,
      hourlyGaps: readGapStrings(value.hourlyGaps, 'hourStart'),
      dailyGaps: readGapStrings(value.dailyGaps, 'day'),
      dailyGappedHours: readGapStrings(value.dailyGappedHours, 'hourStart'),
    };
  }

  async writeInfisicalAuditCursor(cursor: InfisicalAuditCursor): Promise<void> {
    await this.ctx.storage.put(INFISICAL_AUDIT_CURSOR, cursor);
  }
}

export function getRegistryDOStub(env: Pick<Env, 'AUDIT_REGISTRY'>): DurableObjectStub<RegistryDO> {
  return env.AUDIT_REGISTRY.getByName('registry');
}
