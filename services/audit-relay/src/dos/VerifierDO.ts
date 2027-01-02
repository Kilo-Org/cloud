import { AUDIT_RELAY_SIGNAL_EVENTS } from '@kilocode/sts-contracts';
import { retryable } from 'cloudflare:durable-objects';
import { DurableObject } from 'cloudflare:workers';
import type { Env } from '../env';
import { auditVerifierNs } from '../env';
import { pageArchiveHole } from '../page';
import { archiveObjectKey, archiveSequenceOf, archiveStreamPrefix } from '../relay/archive';
import { recheckPageCandidate, scanHoles, type HoleScanState } from '../relay/holes';
import { getRegistryDOStub, REGISTRY_DO_NAME } from './RegistryDO';
import { getStreamDOStub } from './StreamDO';
import { assertDoCapability, mintDoCapability } from './capability-auth';

const STATE = 'sequence_holes';
const RETIRED_SCAN_COMPLETE = 'scan_complete';
const LEGACY_FLOOR = 'legacy_floor';
const LAST_PAGE = 'last_hole_page';
const SWEEP_CURSOR = 'sequence_sweep_cursor';
const CUSTODY_ACTIVATION_CURSOR = 'custody_activation_cursor';
export const VERIFIER_COORDINATOR_NAME = 'verifier';
const DAY_MS = 24 * 60 * 60_000;

type LegacyFloorListing = { floor: number; truncated: boolean };

export type HoleCustody = {
  complete: boolean;
  unresolvedHoles: number;
  highSeq: number;
  legacyFloor: number;
};

/** Whether an untrusted RPC value is a well-formed per-stream hole custody summary. */
export function isHoleCustody(value: unknown): value is HoleCustody {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Partial<HoleCustody>;
  const count = (input: unknown): input is number =>
    typeof input === 'number' && Number.isSafeInteger(input) && input >= 0;
  return (
    typeof candidate.complete === 'boolean' &&
    count(candidate.unresolvedHoles) &&
    count(candidate.highSeq) &&
    count(candidate.legacyFloor)
  );
}

function summarizeHoleCustody(state: HoleScanState | undefined, savedFloor = 0): HoleCustody {
  if (state === undefined) {
    return { complete: false, unresolvedHoles: 0, highSeq: 0, legacyFloor: 0 };
  }
  return {
    complete:
      savedFloor <= state.legacyFloor &&
      state.forwardCursor === undefined &&
      state.forwardScanUnfinished !== true &&
      state.recheck === undefined &&
      state.legacyFloorUnfinished !== true,
    unresolvedHoles: state.holes.length,
    highSeq: state.highSeq,
    legacyFloor: state.legacyFloor,
  };
}

/**
 * Keeps post-cutover holes (and their ages) when the persisted floor exceeds the scan state's
 * floor. Only ranges at or below the persisted floor are dropped; the scan restarts above it.
 */
function trimHolesToFloor(state: HoleScanState, floor: number): HoleScanState | undefined {
  const holes = state.holes
    .filter(hole => hole.toSeq > floor)
    .map(hole =>
      hole.fromSeq <= floor ? { ...hole, fromSeq: Math.max(hole.fromSeq, floor + 1) } : hole
    );
  const highSeq = Math.max(state.highSeq, floor);
  if (holes.length === 0 && state.highSeq <= floor) return undefined;
  return { legacyFloor: floor, highSeq, holes, forwardScanUnfinished: true, next: 'forward' };
}

/**
 * Reconciles the persisted scan state with a legacy-floor listing checkpoint: drops covered
 * holes, preserves post-cutover hole ages, deletes states the floor fully covers, and carries
 * the listing's completion marker so an incomplete listing cannot be reported complete.
 */
function reconcileHolesToFloor(
  state: HoleScanState,
  floor: number,
  listingTruncated: boolean
): HoleScanState | undefined {
  if (floor > state.legacyFloor) {
    const trimmed = trimHolesToFloor(state, floor);
    if (trimmed === undefined) return undefined;
    return listingTruncated ? { ...trimmed, legacyFloorUnfinished: true } : trimmed;
  }
  if (!listingTruncated) {
    if (state.legacyFloorUnfinished === undefined) return state;
    const rest: HoleScanState = { ...state };
    delete rest.legacyFloorUnfinished;
    return rest;
  }
  return state.legacyFloorUnfinished === true ? state : { ...state, legacyFloorUnfinished: true };
}

/** The per-stream object name, shared by the stub helper and the `check` identity guard. */
export function verifierName(stream: string): string {
  return `holes:${stream}`;
}

/** The class name preserves storage; there is no checkpoint verification or signing. */
export class VerifierDO extends DurableObject<Env> {
  static {
    /* oxlint-disable typescript/unbound-method -- Cloudflare needs the original prototype functions; a bound copy loses the mark. */
    retryable(this.prototype.readSweepCursor);
    retryable(this.prototype.legacyFloor);
    /* oxlint-enable typescript/unbound-method */
  }

  private checking: Promise<HoleCustody> | undefined;

  async check(stream: string, capability?: string): Promise<HoleCustody> {
    await assertDoCapability(this.env, 'VerifierDO', 'check', verifierName(stream), capability);
    if (!this.ctx.id.equals(auditVerifierNs(this.env).idFromName(verifierName(stream)))) {
      throw new Error('wrong stream object');
    }
    this.checking ??= this.#checkOnce(stream).finally(() => {
      this.checking = undefined;
    });
    return this.checking;
  }

  async #checkOnce(stream: string): Promise<HoleCustody> {
    return this.#scanOnce(stream);
  }

  /**
   * Atomically persists the scan state or pre-state legacy-floor checkpoint and retires the
   * old flag. Once scan state exists, its `legacyFloor` is the single canonical floor.
   */
  #commitCheckpoint(state: HoleScanState | undefined, legacyFloor: number): void {
    this.ctx.storage.transactionSync(() => {
      const kv = this.ctx.storage.kv;
      kv.delete(RETIRED_SCAN_COMPLETE);
      if (state === undefined) {
        kv.delete(STATE);
        kv.put(LEGACY_FLOOR, legacyFloor);
      } else {
        kv.put(STATE, state);
        kv.delete(LEGACY_FLOOR);
      }
    });
  }

  async #scanOnce(stream: string): Promise<HoleCustody> {
    const nowMs = Date.now();
    // Every hourly check activates the stream actor: an actor holding only parked retained rows
    // gets its expiry wake re-armed even after eviction, not just on its first scan.
    // Activation is independent of the scan's reads and checkpoints. Start it first, and keep
    // its rejection observed while those reads are still in flight.
    const resume = (async () => {
      const resumeCap = await mintDoCapability(this.env, 'StreamDO', 'resumeLegacyDrain', stream);
      await getStreamDOStub(this.env, stream).resumeLegacyDrain(stream, resumeCap);
    })();
    void resume.catch(() => {});

    const [stored, savedFloor] = await Promise.all([
      this.ctx.storage.get<HoleScanState>(STATE),
      this.ctx.storage.get<number>(LEGACY_FLOOR),
    ]);
    const floor = Math.max(savedFloor ?? 0, stored?.legacyFloor ?? 0);
    let state =
      stored === undefined || stored.legacyFloor === floor
        ? stored
        : reconcileHolesToFloor(stored, floor, stored.legacyFloorUnfinished === true);
    let legacyFloor = floor;
    // Skip the pre-commit once state is canonical: only a lingering legacy checkpoint or a
    // reconciliation change needs an atomic rewrite before scanning.
    const needsPreCommit = state !== stored || (savedFloor !== undefined && savedFloor !== floor);
    // Independent reads run while activation is in flight. They mutate nothing; every checkpoint
    // waits for activation so a failed resume leaves storage untouched.
    let preparation:
      | { kind: 'initial'; listing: LegacyFloorListing }
      | { kind: 'resume-legacy'; state: HoleScanState; listing: LegacyFloorListing }
      | undefined;
    if (state === undefined) {
      if (savedFloor === undefined) {
        const headCap = await mintDoCapability(
          this.env,
          'RegistryDO',
          'legacyHead',
          REGISTRY_DO_NAME
        );
        const legacyHead = await getRegistryDOStub(this.env).legacyHead(stream, headCap);
        legacyFloor = Math.max(legacyFloor, legacyHead ?? 0);
      }
      preparation = { kind: 'initial', listing: await this.#listLegacyFloor(stream, legacyFloor) };
    } else if (state.legacyFloorUnfinished === true) {
      preparation = {
        kind: 'resume-legacy',
        state,
        listing: await this.#listLegacyFloor(stream, legacyFloor),
      };
    } else {
      preparation = undefined;
    }
    await resume;
    if (needsPreCommit) {
      this.#commitCheckpoint(state, floor);
    }
    if (preparation?.kind === 'initial') {
      legacyFloor = preparation.listing.floor;
      // Existing counters are the migration inventory. A new archive writes no custody rows.
      // The registry floor was read before this listing. A truncated listing keeps its progress
      // checkpoint so the next check resumes above the pages already scanned.
      this.#commitCheckpoint(undefined, legacyFloor);
      if (preparation.listing.truncated) return summarizeHoleCustody(undefined);
    } else if (preparation?.kind === 'resume-legacy') {
      legacyFloor = preparation.listing.floor;
      state = reconcileHolesToFloor(preparation.state, legacyFloor, preparation.listing.truncated);
      this.#commitCheckpoint(state, legacyFloor);
      if (preparation.listing.truncated) return summarizeHoleCustody(state);
    }
    const result = await scanHoles(this.env.AUDIT_ARCHIVE, { stream, legacyFloor, nowMs, state });
    // Complete is derived from this state plus the floor checkpoint, not stored separately.
    this.#commitCheckpoint(result.state, legacyFloor);
    for (const hole of result.agedHoles) {
      console.warn(
        JSON.stringify({
          event: AUDIT_RELAY_SIGNAL_EVENTS.sequenceHole,
          stream,
          ...hole,
          ageMs: nowMs - hole.firstSeenAtMs,
        })
      );
    }
    const hole = result.pageCandidate;
    if (hole === null) return summarizeHoleCustody(result.state);
    const last = await this.ctx.storage.get<number>(LAST_PAGE);
    if (last !== undefined && nowMs - last < DAY_MS) return summarizeHoleCustody(result.state);

    // A legacy writer already in flight at cutover could have added one final old-format object.
    // Do not page for a range it covered, even if the old registry write was interrupted.
    const listing = await this.#listLegacyFloor(stream, legacyFloor);
    if (listing.truncated || listing.floor > legacyFloor) {
      state = reconcileHolesToFloor(result.state, listing.floor, listing.truncated);
      this.#commitCheckpoint(state, listing.floor);
      return summarizeHoleCustody(state);
    }
    const fresh = await recheckPageCandidate(this.env.AUDIT_ARCHIVE, stream, result.state, hole);
    if (fresh === 'changed') {
      this.#commitCheckpoint(result.state, legacyFloor);
      return summarizeHoleCustody(result.state);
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
    return summarizeHoleCustody(result.state);
  }

  /** Lists legacy archive keys purely; the caller commits the resulting checkpoint atomically. */
  async #listLegacyFloor(stream: string, start: number): Promise<LegacyFloorListing> {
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
      if (!page.truncated) return { floor, truncated: false };
    }
    return { floor, truncated: true };
  }

  async legacyFloor(stream?: string, capability?: string): Promise<number> {
    const objectName = stream !== undefined ? verifierName(stream) : '';
    await assertDoCapability(this.env, 'VerifierDO', 'legacyFloor', objectName, capability);
    if (
      stream !== undefined &&
      !this.ctx.id.equals(auditVerifierNs(this.env).idFromName(objectName))
    ) {
      throw new Error('wrong stream object');
    }
    const [stored, savedFloor] = await Promise.all([
      this.ctx.storage.get<HoleScanState>(STATE),
      this.ctx.storage.get<number>(LEGACY_FLOOR),
    ]);
    return Math.max(savedFloor ?? 0, stored?.legacyFloor ?? 0);
  }

  /**
   * This stream's hole custody for the delete gate: `complete` is true only when a check
   * has stored state AND its last scan finished without truncation — no legacy-floor
   * listing cut short, no forward cursor, no in-flight recheck. Absent state is never
   * reported as zero holes proven.
   */
  async holeCustody(stream?: string, capability?: string): Promise<HoleCustody> {
    const objectName = stream !== undefined ? verifierName(stream) : '';
    await assertDoCapability(this.env, 'VerifierDO', 'holeCustody', objectName, capability);
    if (
      stream !== undefined &&
      !this.ctx.id.equals(auditVerifierNs(this.env).idFromName(objectName))
    ) {
      throw new Error('wrong stream object');
    }
    return this.#summarizeHoleCustody();
  }

  async #summarizeHoleCustody(): Promise<HoleCustody> {
    const [state, savedFloor] = await Promise.all([
      this.ctx.storage.get<HoleScanState>(STATE),
      this.ctx.storage.get<number>(LEGACY_FLOOR),
    ]);
    return summarizeHoleCustody(state, savedFloor ?? 0);
  }

  async readSweepCursor(capability?: string): Promise<string | undefined> {
    await assertDoCapability(
      this.env,
      'VerifierDO',
      'readSweepCursor',
      VERIFIER_COORDINATOR_NAME,
      capability
    );
    return this.ctx.storage.get<string>(SWEEP_CURSOR);
  }

  async writeSweepCursor(cursor: string | undefined, capability?: string): Promise<void> {
    await assertDoCapability(
      this.env,
      'VerifierDO',
      'writeSweepCursor',
      VERIFIER_COORDINATOR_NAME,
      capability
    );
    if (cursor === undefined) await this.ctx.storage.delete(SWEEP_CURSOR);
    else await this.ctx.storage.put(SWEEP_CURSOR, cursor);
  }

  async readCustodyActivationCursor(capability?: string): Promise<string | undefined> {
    await assertDoCapability(
      this.env,
      'VerifierDO',
      'readCustodyActivationCursor',
      VERIFIER_COORDINATOR_NAME,
      capability
    );
    return this.ctx.storage.get<string>(CUSTODY_ACTIVATION_CURSOR);
  }

  async writeCustodyActivationCursor(
    cursor: string | undefined,
    capability?: string
  ): Promise<void> {
    await assertDoCapability(
      this.env,
      'VerifierDO',
      'writeCustodyActivationCursor',
      VERIFIER_COORDINATOR_NAME,
      capability
    );
    if (cursor === undefined) await this.ctx.storage.delete(CUSTODY_ACTIVATION_CURSOR);
    else await this.ctx.storage.put(CUSTODY_ACTIVATION_CURSOR, cursor);
  }

  /** Retire any alarm an older verification build scheduled before the cutover. */
  async alarm(): Promise<void> {
    await this.ctx.storage.deleteAlarm();
  }
}

/** The one hole-check object of `stream`; the name is the identity `check` guards on. */
export function getVerifierDOStub(
  env: Pick<Env, 'AUDIT_VERIFIER' | 'AUDIT_DO_JURISDICTION'>,
  stream: string
): DurableObjectStub<VerifierDO> {
  return auditVerifierNs(env).getByName(verifierName(stream));
}

/** The one coordinator object holding the hourly sweep cursor; it never runs `check`. */
export function getVerifierCoordinatorStub(
  env: Pick<Env, 'AUDIT_VERIFIER' | 'AUDIT_DO_JURISDICTION'>
): DurableObjectStub<VerifierDO> {
  return auditVerifierNs(env).getByName(VERIFIER_COORDINATOR_NAME);
}
