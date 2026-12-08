import { retryable } from 'cloudflare:durable-objects';
import { DurableObject } from 'cloudflare:workers';
import { z } from 'zod';
import type { Env } from '../env';
import { pageArchiveHole } from '../page';
import { archiveObjectKey, archiveSequenceOf, archiveStreamPrefix } from '../relay/archive';
import { recheckPageCandidate, scanHoles, type HoleScanState } from '../relay/holes';
import { getRegistryDOStub } from './RegistryDO';
import { getStreamDOStub } from './StreamDO';

const STATE = 'sequence_holes';
const SCAN_COMPLETE = 'scan_complete';
const LEGACY_FLOOR = 'legacy_floor';
const LAST_PAGE = 'last_hole_page';
const SWEEP_CURSOR = 'sequence_sweep_cursor';
const COORDINATOR_NAME = 'verifier';
const DAY_MS = 24 * 60 * 60_000;

const LegacyFloorOverridesSchema = z.record(
  z.string().min(1),
  z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)
);

/**
 * A one-time pre-cutover boundary per stream: sequences at or below it were never archived by the
 * legacy writer, so the hourly check must not treat them as holes. The floor only ever rises; a
 * malformed override is ignored so holes keep reporting rather than disappearing.
 */
function legacyFloorOverride(env: Env, stream: string): number {
  const raw = env.AUDIT_LEGACY_FLOOR_OVERRIDES;
  if (raw === undefined || raw.length === 0) return 0;
  try {
    const value: unknown = JSON.parse(raw);
    const parsed = LegacyFloorOverridesSchema.safeParse(value);
    return parsed.success ? (parsed.data[stream] ?? 0) : 0;
  } catch {
    return 0;
  }
}

/**
 * Keeps post-cutover holes (and their ages) when a configured floor rises. Only ranges at or
 * below the new floor are dropped; cursor state is restarted above the floor.
 */
function trimHolesToFloor(state: HoleScanState, floor: number): HoleScanState | undefined {
  const holes = state.holes
    .filter(hole => hole.toSeq > floor)
    .map(hole =>
      hole.fromSeq <= floor ? { ...hole, fromSeq: Math.max(hole.fromSeq, floor + 1) } : hole
    );
  const highSeq = Math.max(state.highSeq, floor);
  if (holes.length === 0 && state.highSeq <= floor) return undefined;
  return { legacyFloor: floor, highSeq, holes, next: 'forward' };
}

/** The per-stream object name, shared by the stub helper and the `check` identity guard. */
function verifierName(stream: string): string {
  return `holes:${stream}`;
}

/** The class name preserves storage; there is no checkpoint verification or signing. */
export class VerifierDO extends DurableObject<Env> {
  static {
    /* oxlint-disable typescript/unbound-method -- Cloudflare needs the original prototype functions; a bound copy loses the mark. */
    retryable(this.prototype.readSweepCursor);
    /* oxlint-enable typescript/unbound-method */
  }

  private checking: Promise<void> | undefined;

  async check(stream: string): Promise<void> {
    if (!this.ctx.id.equals(this.env.AUDIT_VERIFIER.idFromName(verifierName(stream)))) {
      throw new Error('wrong stream object');
    }
    this.checking ??= this.checkOnce(stream).finally(() => {
      this.checking = undefined;
    });
    await this.checking;
  }

  private async checkOnce(stream: string): Promise<void> {
    const nowMs = Date.now();
    const [stored, savedFloor] = await Promise.all([
      this.ctx.storage.get<HoleScanState>(STATE),
      this.ctx.storage.get<number>(LEGACY_FLOOR),
    ]);
    const floor = Math.max(
      savedFloor ?? 0,
      stored?.legacyFloor ?? 0,
      legacyFloorOverride(this.env, stream)
    );
    const state =
      stored === undefined || stored.legacyFloor === floor
        ? stored
        : trimHolesToFloor(stored, floor);
    let legacyFloor = floor;
    const previouslyInitialized = stored !== undefined || savedFloor !== undefined;
    if (previouslyInitialized && savedFloor !== floor) {
      await this.ctx.storage.put(LEGACY_FLOOR, floor);
    }
    if (state === undefined) {
      // Existing counters are the migration inventory. A new archive writes no custody rows.
      await getStreamDOStub(this.env, stream).resumeLegacyDrain(stream);
      if (savedFloor === undefined) {
        legacyFloor = Math.max(legacyFloor, await getRegistryDOStub(this.env).legacyFloor(stream));
      }
      const seed = await this.completeLegacyFloor(stream, legacyFloor);
      // The registry floor was read before this listing. A truncated listing keeps its progress
      // checkpoint so the next check resumes above the pages already scanned.
      if (seed === null) {
        await this.ctx.storage.put(SCAN_COMPLETE, false);
        return;
      }
      legacyFloor = seed;
      if (legacyFloor > (savedFloor ?? 0)) {
        await this.ctx.storage.put(LEGACY_FLOOR, legacyFloor);
      }
    }
    const result = await scanHoles(this.env.AUDIT_ARCHIVE, { stream, legacyFloor, nowMs, state });
    await this.ctx.storage.put(STATE, result.state);
    // Complete only when neither scan left a continuation: a forward cursor or an
    // in-flight recheck means the archive has not been proven end to end yet.
    await this.ctx.storage.put(
      SCAN_COMPLETE,
      result.state.forwardCursor === undefined && result.state.recheck === undefined
    );
    for (const hole of result.agedHoles) {
      console.warn(
        JSON.stringify({
          event: 'audit_relay.sequence_hole',
          stream,
          ...hole,
          ageMs: nowMs - hole.firstSeenAtMs,
        })
      );
    }
    const hole = result.pageCandidate;
    if (hole === null) return;
    const last = await this.ctx.storage.get<number>(LAST_PAGE);
    if (last !== undefined && nowMs - last < DAY_MS) return;

    // A legacy writer already in flight at cutover could have added one final old-format object.
    // Do not page for a range it covered, even if the old registry write was interrupted.
    const latest = await this.completeLegacyFloor(stream, legacyFloor);
    if (latest === null || latest > legacyFloor) return;
    const fresh = await recheckPageCandidate(this.env.AUDIT_ARCHIVE, stream, result.state, hole);
    if (fresh === 'changed') {
      await this.ctx.storage.put(STATE, result.state);
      return;
    }
    const unconfirmed = fresh === 'incomplete';
    const posted = await pageArchiveHole(this.env, stream, hole, this.ctx, unconfirmed);
    if (posted) await this.ctx.storage.put(LAST_PAGE, Date.now());
    console.warn(
      JSON.stringify({
        event: 'audit_relay.sequence_hole_page',
        stream,
        ...hole,
        unconfirmed,
        posted,
      })
    );
  }

  private async completeLegacyFloor(stream: string, start: number): Promise<number | null> {
    let floor = start;
    for (let chunk = 0; chunk < 8; chunk += 1) {
      const page = await this.env.AUDIT_ARCHIVE.list({
        prefix: archiveStreamPrefix(stream),
        delimiter: '/',
        startAfter: floor === 0 ? undefined : archiveObjectKey(stream, floor),
        limit: 1000,
      });
      for (const item of page.objects) {
        const seq = archiveSequenceOf(item.key);
        if (seq !== null && item.key === archiveObjectKey(stream, seq))
          floor = Math.max(floor, seq);
      }
      if (!page.truncated) {
        if (floor !== start || (await this.ctx.storage.get(LEGACY_FLOOR)) === undefined) {
          await this.ctx.storage.put(LEGACY_FLOOR, floor);
        }
        return floor;
      }
    }
    await this.ctx.storage.put(LEGACY_FLOOR, floor);
    return null;
  }

  /**
   * This stream's hole custody for the delete gate: `complete` is true only when a check
   * has stored state AND its last scan finished without truncation — no legacy-floor
   * listing cut short, no forward cursor, no in-flight recheck. Absent state is never
   * reported as zero holes proven.
   */
  async holeCustody(): Promise<{
    complete: boolean;
    unresolvedHoles: number;
    highSeq: number;
    legacyFloor: number;
  }> {
    const [state, scanComplete] = await Promise.all([
      this.ctx.storage.get<HoleScanState>(STATE),
      this.ctx.storage.get<boolean>(SCAN_COMPLETE),
    ]);
    if (state === undefined) {
      return { complete: false, unresolvedHoles: 0, highSeq: 0, legacyFloor: 0 };
    }
    return {
      complete: scanComplete === true,
      unresolvedHoles: state.holes.length,
      highSeq: state.highSeq,
      legacyFloor: state.legacyFloor,
    };
  }

  async readSweepCursor(): Promise<string | undefined> {
    return this.ctx.storage.get<string>(SWEEP_CURSOR);
  }

  async writeSweepCursor(cursor: string | undefined): Promise<void> {
    if (cursor === undefined) await this.ctx.storage.delete(SWEEP_CURSOR);
    else await this.ctx.storage.put(SWEEP_CURSOR, cursor);
  }

  /** Retire any alarm an older verification build scheduled before the cutover. */
  async alarm(): Promise<void> {
    await this.ctx.storage.deleteAlarm();
  }
}

/** The one hole-check object of `stream`; the name is the identity `check` guards on. */
export function getVerifierDOStub(
  env: Pick<Env, 'AUDIT_VERIFIER'>,
  stream: string
): DurableObjectStub<VerifierDO> {
  return env.AUDIT_VERIFIER.getByName(verifierName(stream));
}

/** The one coordinator object holding the hourly sweep cursor; it never runs `check`. */
export function getVerifierCoordinatorStub(
  env: Pick<Env, 'AUDIT_VERIFIER'>
): DurableObjectStub<VerifierDO> {
  return env.AUDIT_VERIFIER.getByName(COORDINATOR_NAME);
}
