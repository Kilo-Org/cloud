import { AUDIT_BATCH_MAX_EVENTS } from '@kilocode/sts-contracts';
import { describeDirectBatchKey, directBatchPrefix } from './direct-archive';

const HOUR_MS = 60 * 60 * 1000;
const LIST_LIMIT = 1000;
const DEFAULT_PAGE_BUDGET = 4;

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
  recheck?: HoleRecheck;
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

function cover(holes: SequenceHole[], fromSeq: number, toSeq: number): void {
  let start = firstHoleAtOrAfter(holes, fromSeq);
  const first = holes[start];
  if (!first || first.fromSeq > toSeq) return;

  let end = start + 1;
  while (end < holes.length && holes[end].fromSeq <= toSeq) end++;
  const last = holes[end - 1];
  if (first.fromSeq < fromSeq) {
    holes[start] = { ...first, toSeq: fromSeq - 1 };
    start++;
  }
  if (last.toSeq > toSeq) {
    holes.splice(start, end - start, { ...last, fromSeq: toSeq + 1 });
  } else if (start < end) {
    holes.splice(start, end - start);
  }
}

function earliestBatchStart(seq: number): number {
  return Math.max(1, seq - (AUDIT_BATCH_MAX_EVENTS - 1));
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
  const list = (seq: number, cursor: string | undefined) =>
    bucket.list({
      prefix,
      limit: LIST_LIMIT,
      ...(cursor === undefined
        ? { startAfter: `${prefix}${String(earliestBatchStart(seq)).padStart(16, '0')}` }
        : { cursor }),
    });
  const batchOf = (key: string) => {
    const batch = describeDirectBatchKey(stream, key);
    return batch && batch.toSeq - batch.fromSeq < AUDIT_BATCH_MAX_EVENTS ? batch : null;
  };

  let highSeq = state?.highSeq ?? legacyFloor;
  const holes = state?.holes.slice() ?? [];
  let forwardCursor = state?.forwardCursor;
  let recheck = state?.recheck;
  let next = state?.next ?? 'forward';
  let tailDone = false;
  let completedRecheck: HoleRecheck | undefined;
  let pages = 0;

  while (pages < maxPages) {
    if (!completedRecheck && (tailDone || next === 'recheck')) {
      const pass: HoleRecheck = recheck ?? { startedAtMs: nowMs, highSeq, nextSeq: 1 };
      const hole = holes[firstHoleAtOrAfter(holes, pass.nextSeq)];
      if (hole && hole.fromSeq <= pass.highSeq) {
        const page = await list(Math.max(hole.fromSeq, pass.nextSeq), pass.cursor);
        pages++;
        next = 'forward';
        let lastStart = 0;
        for (const { key } of page.objects) {
          const batch = batchOf(key);
          if (!batch) continue;
          cover(holes, batch.fromSeq, batch.toSeq);
          lastStart = batch.fromSeq;
        }

        // A truncated page has not proved that all variants at its last starting sequence were seen.
        const nextSeq = Math.max(pass.nextSeq, lastStart);
        const pending = holes[firstHoleAtOrAfter(holes, nextSeq)];
        if (page.truncated && pending && pending.fromSeq <= pass.highSeq) {
          const seek = earliestBatchStart(Math.max(pending.fromSeq, nextSeq)) > lastStart;
          recheck = { ...pass, nextSeq, cursor: seek && lastStart > 0 ? undefined : page.cursor };
          continue;
        }
      }
      recheck = undefined;
      completedRecheck = pass;
    } else if (!tailDone) {
      if (highSeq === Number.MAX_SAFE_INTEGER && forwardCursor === undefined) {
        tailDone = true;
        continue;
      }
      // New coverage can start before the high sequence when the producer resegments a batch.
      const page = await list(
        highSeq === Number.MAX_SAFE_INTEGER ? highSeq : highSeq + 1,
        forwardCursor
      );
      pages++;
      for (const { key } of page.objects) {
        const batch = batchOf(key);
        if (!batch) continue;
        const { fromSeq, toSeq } = batch;
        cover(holes, fromSeq, toSeq);
        if (fromSeq - highSeq > 1) {
          holes.push({ fromSeq: highSeq + 1, toSeq: fromSeq - 1, firstSeenAtMs: nowMs });
        }
        if (toSeq > highSeq) highSeq = toSeq;
      }
      forwardCursor = page.truncated ? page.cursor : undefined;
      tailDone = !page.truncated;
      next = 'recheck';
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
    state: { legacyFloor, highSeq, holes, forwardCursor, recheck, next },
    agedHoles,
    pageCandidate,
  };
}
