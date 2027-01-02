/* eslint-disable no-bitwise, unicorn/prefer-code-point -- wildcard matching scans UTF-16 code units and splits character digits with byte masks. */

type SegmentSearch = Readonly<{
  segment: string;
  value: string;
  from: number;
  maxStart: number;
}>;

const DIRECT_SEGMENT_LENGTH = 32;
const DIRECT_WORK_LIMIT = 100_000;
const MIN_WINDOW = 512;
const SCORE_TOLERANCE = 5e-5;
const QUESTION_MARK = 63;

const DIGIT_COS = new Float64Array(256);
const DIGIT_SIN = new Float64Array(256);
for (let digit = 0; digit < 256; digit += 1) {
  const angle = (2 * Math.PI * digit) / 256;
  DIGIT_COS[digit] = Math.cos(angle);
  DIGIT_SIN[digit] = Math.sin(angle);
}

function segmentMatchesAt(segment: string, value: string, start: number): boolean {
  for (let index = 0; index < segment.length; index += 1) {
    const code = segment.charCodeAt(index);
    if (code !== QUESTION_MARK && code !== value.charCodeAt(start + index)) {
      return false;
    }
  }
  return true;
}

function findSegmentDirect(search: SegmentSearch): number {
  const { segment, value, from, maxStart } = search;
  let anchorOffset = -1;
  for (let index = 0; index < segment.length; index += 1) {
    if (segment.charCodeAt(index) !== QUESTION_MARK) {
      anchorOffset = index;
      break;
    }
  }
  if (anchorOffset === -1) {
    return from;
  }
  const anchor = segment.charAt(anchorOffset);
  const lastAnchor = maxStart + anchorOffset;
  let searchFrom = from + anchorOffset;
  while (searchFrom <= lastAnchor) {
    const found = value.indexOf(anchor, searchFrom);
    if (found === -1 || found > lastAnchor) {
      return -1;
    }
    const start = found - anchorOffset;
    if (segmentMatchesAt(segment, value, start)) {
      return start;
    }
    searchFrom = found + 1;
  }
  return -1;
}

function fft(real: Float64Array, imaginary: Float64Array, inverse: boolean): void {
  const size = real.length;
  let swapped = 0;
  for (let index = 1; index < size; index += 1) {
    let bit = size >> 1;
    for (; (swapped & bit) !== 0; bit >>= 1) {
      swapped ^= bit;
    }
    swapped ^= bit;
    if (index < swapped) {
      const realSwap = real[index] ?? 0;
      real[index] = real[swapped] ?? 0;
      real[swapped] = realSwap;
      const imaginarySwap = imaginary[index] ?? 0;
      imaginary[index] = imaginary[swapped] ?? 0;
      imaginary[swapped] = imaginarySwap;
    }
  }
  for (let length = 2; length <= size; length <<= 1) {
    const angle = ((inverse ? 2 : -2) * Math.PI) / length;
    const stepReal = Math.cos(angle);
    const stepImaginary = Math.sin(angle);
    const half = length >> 1;
    for (let block = 0; block < size; block += length) {
      let twiddleReal = 1;
      let twiddleImaginary = 0;
      for (let offset = 0; offset < half; offset += 1) {
        const leftReal = real[block + offset] ?? 0;
        const leftImaginary = imaginary[block + offset] ?? 0;
        const rightIndex = block + offset + half;
        const rightReal = real[rightIndex] ?? 0;
        const rightImaginary = imaginary[rightIndex] ?? 0;
        const productReal = rightReal * twiddleReal - rightImaginary * twiddleImaginary;
        const productImaginary = rightReal * twiddleImaginary + rightImaginary * twiddleReal;
        real[block + offset] = leftReal + productReal;
        imaginary[block + offset] = leftImaginary + productImaginary;
        real[rightIndex] = leftReal - productReal;
        imaginary[rightIndex] = leftImaginary - productImaginary;
        const nextReal = twiddleReal * stepReal - twiddleImaginary * stepImaginary;
        twiddleImaginary = twiddleReal * stepImaginary + twiddleImaginary * stepReal;
        twiddleReal = nextReal;
      }
    }
  }
  if (inverse) {
    for (let index = 0; index < size; index += 1) {
      real[index] = (real[index] ?? 0) / size;
      imaginary[index] = (imaginary[index] ?? 0) / size;
    }
  }
}

function nextPowerOfTwo(value: number): number {
  let size = 1;
  while (size < value) {
    size <<= 1;
  }
  return size;
}

type ComplexBuffer = Readonly<{ real: Float64Array; imaginary: Float64Array }>;

function fillPattern(buffer: ComplexBuffer, segment: string, shift: number): void {
  const { real, imaginary } = buffer;
  real.fill(0);
  imaginary.fill(0);
  const length = segment.length;
  for (let index = 0; index < length; index += 1) {
    const code = segment.charCodeAt(index);
    if (code !== QUESTION_MARK) {
      const digit = shift === 0 ? code & 255 : code >>> 8;
      const target = length - 1 - index;
      real[target] = DIGIT_COS[digit] ?? 0;
      imaginary[target] = -(DIGIT_SIN[digit] ?? 0);
    }
  }
  fft(real, imaginary, false);
}

/**
 * The first index in `[from, maxStart]` where `value` matches a literal
 * `segment` whose `?` characters match any single character.
 */
export function findSegment(search: SegmentSearch): number {
  const { segment, value, from, maxStart: maxStartInput } = search;
  if (from < 0) {
    return -1;
  }
  const maxStart = Math.min(maxStartInput, value.length - segment.length);
  if (maxStart < from) {
    return -1;
  }
  if (!segment.includes('?')) {
    const found = value.indexOf(segment, from);
    return found !== -1 && found <= maxStart ? found : -1;
  }
  if (segment === '?'.repeat(segment.length)) {
    return from;
  }
  const clamped = { segment, value, from, maxStart };
  if (segmentMatchesAt(segment, value, from)) {
    return from;
  }
  const candidateCount = maxStart - from + 1;
  if (
    segment.length <= DIRECT_SEGMENT_LENGTH ||
    segment.length * candidateCount <= DIRECT_WORK_LIMIT
  ) {
    return findSegmentDirect(clamped);
  }
  const length = segment.length;
  let literalCount = 0;
  for (let index = 0; index < length; index += 1) {
    if (segment.charCodeAt(index) !== QUESTION_MARK) {
      literalCount += 1;
    }
  }
  const windowSize = Math.max(MIN_WINDOW, length);
  const fftSize = nextPowerOfTwo(windowSize + length - 1);
  const patternReal = new Float64Array(fftSize);
  const patternImaginary = new Float64Array(fftSize);
  const textReal = new Float64Array(fftSize);
  const textImaginary = new Float64Array(fftSize);
  const scores = new Float64Array(candidateCount);

  for (let pass = 0; pass < 2; pass += 1) {
    const shift = pass === 0 ? 0 : 8;
    fillPattern({ real: patternReal, imaginary: patternImaginary }, segment, shift);
    let windowOffset = 0;
    while (windowOffset < candidateCount) {
      const windowCandidates = Math.min(windowSize, candidateCount - windowOffset);
      const windowValueLength = windowCandidates + length - 1;
      const valueStart = from + windowOffset;
      textReal.fill(0);
      textImaginary.fill(0);
      for (let index = 0; index < windowValueLength; index += 1) {
        const code = value.charCodeAt(valueStart + index);
        const digit = shift === 0 ? code & 255 : code >>> 8;
        textReal[index] = DIGIT_COS[digit] ?? 0;
        textImaginary[index] = DIGIT_SIN[digit] ?? 0;
      }
      fft(textReal, textImaginary, false);
      for (let index = 0; index < fftSize; index += 1) {
        const patternRe = patternReal[index] ?? 0;
        const patternIm = patternImaginary[index] ?? 0;
        const textRe = textReal[index] ?? 0;
        const textIm = textImaginary[index] ?? 0;
        textReal[index] = textRe * patternRe - textIm * patternIm;
        textImaginary[index] = textRe * patternIm + textIm * patternRe;
      }
      fft(textReal, textImaginary, true);
      for (let offset = 0; offset < windowCandidates; offset += 1) {
        const real = textReal[offset + length - 1] ?? 0;
        const score = literalCount - real;
        if (pass === 0) {
          scores[windowOffset + offset] = score;
        }
        if (
          pass === 1 &&
          (scores[windowOffset + offset] ?? 0) + score <= SCORE_TOLERANCE &&
          segmentMatchesAt(segment, value, valueStart + offset)
        ) {
          return valueStart + offset;
        }
      }
      windowOffset += windowCandidates;
    }
  }
  return -1;
}
