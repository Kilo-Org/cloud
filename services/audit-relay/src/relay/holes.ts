import { AUDIT_BATCH_MAX_EVENTS } from '@kilocode/sts-contracts';
import { describeDirectBatchKey, directBatchPrefix } from './direct-archive';

const HOUR_MS = 60 * 60 * 1000;
const LIST_LIMIT = 1000;
const DEFAULT_PAGE_BUDGET = 4;
const MAX_FORWARD_HOLES = 256;
const MAX_TRACKED_HOLES = 4096;

export type SequenceHole = { fromSeq: number; toSeq: number; firstSeenAtMs: number };

type HoleRecheck = {
  startedAtMs: number;
  highSeq: number;
  nextSeq: number;
  cursor?: string;
};

export type HoleScanState = {
  legacyFloor: number;
  highSeq: number;
  holes: SequenceHole[];
  forwardCursor?: string;
  /**
   * A forward scan paused before its final page (the hole cap breaks mid-page and clears the
   * cursor), so no cursor remains to prove it unfinished. Cleared only after a forward page
   * is processed whole and untruncated.
   */
  forwardScanUnfinished?: boolean;
  recheck?: HoleRecheck;
  /**
   * A legacy-floor listing was cut short by its page budget. The next check must resume listing
   * from `legacyFloor` before completing or paging, so completeness stays false meanwhile.
   */
  legacyFloorUnfinished?: boolean;
  next: 'forward' | 'recheck';
};

export type HoleScanResult = {
  state: HoleScanState;
  agedHoles: SequenceHole[];
  pageCandidate: SequenceHole | null;
};

function firstHoleAtOrAfter(holes: SequenceHole[], seq: number): number {
  let lo = 0;
  let hi = holes.length;
  while (lo < hi) {
    const mid = lo + Math.floor((hi - lo) / 2);
    if (holes[mid].toSeq < seq) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function cover(
  holes: SequenceHole[],
  fromSeq: number,
  toSeq: number
): 'unchanged' | 'changed' | 'split-limit' {
  let start = firstHoleAtOrAfter(holes, fromSeq);
  const first = holes[start];
  if (!first || first.fromSeq > toSeq) return 'unchanged';

  let end = start + 1;
  while (end < holes.length && holes[end].fromSeq <= toSeq) end++;
  const last = holes[end - 1];
  if (
    holes.length >= MAX_TRACKED_HOLES &&
    first === last &&
    first.fromSeq < fromSeq &&
    last.toSeq > toSeq
  ) {
    return 'split-limit';
  }
  if (first.fromSeq < fromSeq) {
    holes[start] = { ...first, toSeq: fromSeq - 1 };
    start++;
  }
  if (last.toSeq > toSeq) {
    holes.splice(start, end - start, { ...last, fromSeq: toSeq + 1 });
  } else if (start < end) {
    holes.splice(start, end - start);
  }
  return 'changed';
}

function earliestBatchStart(seq: number): number {
  return Math.max(1, seq - (AUDIT_BATCH_MAX_EVENTS - 1));
}

function listBatches(
  bucket: Pick<R2Bucket, 'list'>,
  prefix: string,
  seq: number,
  cursor?: string
): Promise<R2Objects> {
  return bucket.list({
    prefix,
    limit: LIST_LIMIT,
    ...(cursor === undefined
      ? { startAfter: `${prefix}${String(earliestBatchStart(seq)).padStart(16, '0')}` }
      : { cursor }),
  });
}

function batchOf(stream: string, key: string) {
  const batch = describeDirectBatchKey(stream, key);
  return batch && batch.toSeq - batch.fromSeq < AUDIT_BATCH_MAX_EVENTS ? batch : null;
}

/** A resumed scan may have missed an insert behind its cursor. Recheck only the range it would page. */
export async function recheckPageCandidate(
  bucket: Pick<R2Bucket, 'list'>,
  stream: string,
  state: HoleScanState,
  hole: SequenceHole
): Promise<'missing' | 'changed' | 'incomplete'> {
  const prefix = directBatchPrefix(stream);
  let cursor: string | undefined;
  let result: 'missing' | 'changed' | 'incomplete' = 'missing';
  for (let i = 0; i < DEFAULT_PAGE_BUDGET; i++) {
    const page = await listBatches(bucket, prefix, hole.fromSeq, cursor);
    for (const { key } of page.objects) {
      const batch = batchOf(stream, key);
      if (!batch) continue;
      if (batch.fromSeq > hole.toSeq) return result;
      if (batch.toSeq < hole.fromSeq) continue;
      const coverage = cover(state.holes, batch.fromSeq, batch.toSeq);
      if (coverage === 'changed') result = 'changed';
      else if (coverage === 'split-limit' && result === 'missing') result = 'incomplete';
    }
    if (!page.truncated) return result;
    cursor = page.cursor;
  }
  return result === 'changed' ? result : 'incomplete';
}

/**
 * Rechecks missing ranges, not the covered history. Pass state back for the same stream.
 * Use the returned aged holes and page candidate for reporting, not the provisional state.
 */
export async function scanHoles(
  bucket: Pick<R2Bucket, 'list'>,
  options: {
    stream: string;
    legacyFloor: number;
    nowMs: number;
    state?: HoleScanState;
    maxPages?: number;
  }
): Promise<HoleScanResult> {
  const { stream, legacyFloor, nowMs, state, maxPages = DEFAULT_PAGE_BUDGET } = options;
  if (
    !Number.isSafeInteger(legacyFloor) ||
    legacyFloor < 0 ||
    (state && state.legacyFloor !== legacyFloor)
  ) {
    throw new RangeError('hole scan requires a stable, positively established legacy floor');
  }
  if (!Number.isSafeInteger(maxPages) || maxPages < 1) {
    throw new RangeError('hole scan requires a positive page budget');
  }

  const prefix = directBatchPrefix(stream);

  const progress: HoleScanState = state
    ? { ...state, holes: state.holes.slice() }
    : { legacyFloor, highSeq: legacyFloor, holes: [], next: 'forward' };
  const { holes } = progress;
  let tailDone = false;
  let completedRecheck: HoleRecheck | undefined;
  let pages = 0;

  while (pages < maxPages) {
    if (!completedRecheck && (tailDone || progress.next === 'recheck')) {
      const pass: HoleRecheck = progress.recheck ?? {
        startedAtMs: nowMs,
        highSeq: progress.highSeq,
        nextSeq: 1,
      };
      const hole = holes[firstHoleAtOrAfter(holes, pass.nextSeq)];
      if (hole && hole.fromSeq <= pass.highSeq) {
        const page = await listBatches(
          bucket,
          prefix,
          Math.max(hole.fromSeq, pass.nextSeq),
          pass.cursor
        );
        pages++;
        progress.next = 'forward';
        let lastStart = 0;
        for (const { key } of page.objects) {
          const batch = batchOf(stream, key);
          if (!batch) continue;
          cover(holes, batch.fromSeq, batch.toSeq);
          lastStart = batch.fromSeq;
        }

        // A truncated page has not proved that all variants at its last starting sequence were seen.
        const nextSeq = Math.max(pass.nextSeq, lastStart);
        const pending = holes[firstHoleAtOrAfter(holes, nextSeq)];
        if (page.truncated && pending && pending.fromSeq <= pass.highSeq) {
          const seek = earliestBatchStart(Math.max(pending.fromSeq, nextSeq)) > lastStart;
          progress.recheck = {
            ...pass,
            nextSeq,
            cursor: seek && lastStart > 0 ? undefined : page.cursor,
          };
          continue;
        }
      }
      progress.recheck = undefined;
      completedRecheck = pass;
    } else if (!tailDone) {
      if (progress.highSeq === Number.MAX_SAFE_INTEGER && progress.forwardCursor === undefined) {
        tailDone = true;
        continue;
      }
      // New coverage can start before the high sequence when the producer resegments a batch.
      const page = await listBatches(
        bucket,
        prefix,
        progress.highSeq === Number.MAX_SAFE_INTEGER ? progress.highSeq : progress.highSeq + 1,
        progress.forwardCursor
      );
      pages++;
      let paused = false;
      for (const { key } of page.objects) {
        const batch = batchOf(stream, key);
        if (!batch) continue;
        const { fromSeq, toSeq } = batch;
        cover(holes, fromSeq, toSeq);
        if (fromSeq - progress.highSeq > 1) {
          if (holes.length >= MAX_FORWARD_HOLES) {
            paused = true;
            break;
          }
          holes.push({ fromSeq: progress.highSeq + 1, toSeq: fromSeq - 1, firstSeenAtMs: nowMs });
        }
        if (toSeq > progress.highSeq) progress.highSeq = toSeq;
      }
      progress.forwardCursor = !paused && page.truncated ? page.cursor : undefined;
      progress.forwardScanUnfinished = paused || page.truncated ? true : undefined;
      tailDone = paused || !page.truncated;
      progress.next = 'recheck';
    } else {
      break;
    }
  }

  const agedHoles: SequenceHole[] = [];
  let pageCandidate: SequenceHole | null = null;
  if (completedRecheck) {
    for (const hole of holes) {
      if (hole.fromSeq > completedRecheck.highSeq) break;
      // Append-only LIST pages prove a missing range as of the start, not the end, of a recheck.
      const age = completedRecheck.startedAtMs - hole.firstSeenAtMs;
      if (age >= HOUR_MS) agedHoles.push(hole);
      if (
        age >= 24 * HOUR_MS &&
        (!pageCandidate || hole.firstSeenAtMs < pageCandidate.firstSeenAtMs)
      ) {
        pageCandidate = hole;
      }
    }
  }
  return {
    state: progress,
    agedHoles,
    pageCandidate,
  };
}
