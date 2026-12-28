import { ENKRYPT_MAX_SCAN_CHARACTERS } from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/detect';
import {
  renderedSegmentHeaderLength,
  renderedSegmentLength,
  renderSegment,
  renderSegmentBody,
  segmentHeaderLine,
  type RequestSegment,
} from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/request-text';

/**
 * A segment is split only when its header is at most this long, which every real header is, so
 * each slice has room for plenty of its body. A longer header comes from a pathological name, such
 * as a tool or file name; a segment with one that does not fit in a scan whole is sent as an
 * oversized unit, which `scanRequest` rejects.
 */
export const MAX_SPLIT_HEADER_CHARACTERS = 10_000;

/**
 * Text whose verdict is cached on its own: a whole segment, or a slice of a segment too long for
 * one Enkrypt call. `segment` is the index of the segment it belongs to. A slice has `bodyRange`,
 * the part of the segment's body it covers, so `body.slice(start, end)`; a whole segment has none.
 * Slices of a segment overlap, and their ranges rise in both `start` and `end`.
 */
export type ScanUnit = {
  text: string;
  segment: number;
  bodyRange?: { start: number; end: number };
  unscannable?: true;
};

/** Whether cutting `text` at `index` would separate the two halves of a surrogate pair. */
function splitsPair(text: string, index: number): boolean {
  const before = text.charCodeAt(index - 1);
  const after = text.charCodeAt(index);
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
}

const OMITTED_BEGINNING = ', beginning omitted';
const OMITTED_END = ', end omitted';
const BOTH_OMITTED = ', beginning and end omitted';

/**
 * Text repeated from the end of a slice at the start of the next slice of the same segment, so
 * content of up to this length that straddles a cut is still scanned whole in one slice. Keeping a
 * surrogate pair whole can shorten the overlap by up to two characters.
 */
export const ENKRYPT_SLICE_OVERLAP_CHARACTERS = 4_000;

/**
 * The units of one segment: the whole segment when it fits in one Enkrypt call, and otherwise
 * slices of its body, each at most `maxScanCharacters` long, its header marking the
 * beginning or end left out. Cuts fall at fixed positions from the start of the body, so a slice's
 * text, and its cache key, stay the same however the request around it changes. Each slice after
 * the first also repeats the last `ENKRYPT_SLICE_OVERLAP_CHARACTERS` of the text before its cut.
 * No slice starts or ends between the two halves of a surrogate pair.
 */
function segmentUnits(
  segment: RequestSegment,
  maxScanCharacters: number,
  segmentIndex: number,
  units: ScanUnit[]
): void {
  const { header, body } = segment;
  if (
    segment.unscannable ||
    body === null ||
    header.length > MAX_SPLIT_HEADER_CHARACTERS ||
    renderedSegmentLength(segment) <= maxScanCharacters
  ) {
    units.push({
      text: renderSegment(segment),
      segment: segmentIndex,
      ...(segment.unscannable ? { unscannable: true as const } : {}),
    });
    return;
  }
  const longestHeader = renderedSegmentHeaderLength(header, BOTH_OMITTED);
  const step = maxScanCharacters - longestHeader - ENKRYPT_SLICE_OVERLAP_CHARACTERS;
  const length = body.length;
  let startHeaderLine: string | undefined;
  let middleHeaderLine: string | undefined;
  let endHeaderLine: string | undefined;
  for (let cut = 0; cut < length; cut += step) {
    const overlapStart =
      cut > ENKRYPT_SLICE_OVERLAP_CHARACTERS ? cut - ENKRYPT_SLICE_OVERLAP_CHARACTERS : 0;
    const start = splitsPair(body, overlapStart) ? overlapStart + 1 : overlapStart;
    const next = cut + step;
    const end = next >= length ? length : splitsPair(body, next) ? next - 1 : next;
    const beginning = start > 0;
    const ending = end < length;
    let headerLine: string;
    if (!beginning) {
      headerLine = ending
        ? (startHeaderLine ??= segmentHeaderLine(header, OMITTED_END))
        : segmentHeaderLine(header);
    } else if (ending) {
      headerLine = middleHeaderLine ??= segmentHeaderLine(header, BOTH_OMITTED);
    } else {
      headerLine = endHeaderLine ??= segmentHeaderLine(header, OMITTED_BEGINNING);
    }
    units.push({
      text: renderSegmentBody(headerLine, body.slice(start, end)),
      segment: segmentIndex,
      bodyRange: { start, end },
    });
  }
}

/**
 * Splits a part into the units whose verdicts are cached individually: one per segment, or several
 * for a segment too long for one Enkrypt call. Enkrypt splits its input into chunks and judges each
 * on its own, so a unit's verdict does not depend on the text around it.
 */
export function scanUnits(
  segments: RequestSegment[],
  maxScanCharacters: number = ENKRYPT_MAX_SCAN_CHARACTERS
): ScanUnit[] {
  const units: ScanUnit[] = [];
  for (let index = 0; index < segments.length; index++) {
    const segment = segments[index];
    if (segment !== undefined) {
      segmentUnits(segment, maxScanCharacters, index, units);
    }
  }
  return units;
}
