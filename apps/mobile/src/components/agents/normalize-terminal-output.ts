import { graphemePrefixWithin } from '@/lib/graphemes';

export {
  clearNormalizeTerminalOutputCache,
  normalizeTerminalOutput,
} from '@kilocode/app-shared/display-text';

/**
 * A bounded terminal display: the normalized output the renderer may keep
 * (capped on a grapheme boundary), whether the normalized output was cut, and
 * whether the complete normalized output holds any non-whitespace character.
 *
 * The retained text matches `normalizeTerminalOutput(output)` capped with
 * `prepareMonoScrollContent`, but only the capped prefix (plus the grapheme cut
 * window) is kept while scanning. Carriage-return frame selection and ANSI
 * stripping still scan far enough to preserve prefix semantics, including
 * controls beyond the display cap; the result never retains the full
 * normalized payload.
 */
export function normalizeTerminalOutputForDisplay(output: string, maxLength: number) {
  if (output.length === 0) {
    return { text: '', isTruncated: false, hasContent: false };
  }
  const cap = Math.max(0, maxLength);
  const hasEsc = output.includes('\u001B');
  const hasCr = output.includes('\r');
  if (!hasEsc && !hasCr) {
    const text = output.length <= cap ? output : graphemePrefixWithin(output, cap);
    return { text, isTruncated: text.length < output.length, hasContent: /\S/.test(output) };
  }

  // `graphemePrefixWithin` segments a window extending 1024 code units past the
  // cap, so retaining that much normalized output is enough for the cut
  // boundary to match normalizing the complete output first.
  const keepLimit = cap + 1024;
  const builder = createBoundedSink(keepLimit);
  const lineNormalizer = new BoundedLineNormalizer(keepLimit, builder);
  scanStrippedAnsi(output, lineNormalizer);
  if (!lineNormalizer.done) {
    lineNormalizer.finish();
  }
  const normalized = builder.parts.join('');
  const text = graphemePrefixWithin(normalized, cap);
  return {
    text,
    isTruncated: builder.overflow || text.length < builder.length,
    hasContent: builder.hasContent,
  };
}

type BoundedSink = {
  cap: number;
  parts: string[];
  length: number;
  overflow: boolean;
  hasContent: boolean;
};

function createBoundedSink(cap: number): BoundedSink {
  return { cap, parts: [], length: 0, overflow: false, hasContent: false };
}

function appendSinkText(sink: BoundedSink, text: string): void {
  if (text.length === 0) {
    return;
  }
  if (!sink.hasContent && /\S/.test(text)) {
    sink.hasContent = true;
  }
  if (sink.length >= sink.cap) {
    sink.overflow = true;
    return;
  }
  const remaining = sink.cap - sink.length;
  if (text.length <= remaining) {
    sink.parts.push(text);
    sink.length += text.length;
  } else {
    sink.parts.push(text.slice(0, remaining));
    sink.length = sink.cap;
    sink.overflow = true;
  }
}

class BoundedLineNormalizer {
  private readonly sink: BoundedSink;
  private readonly keepLimit: number;
  private current: BoundedSink;
  private saved: BoundedSink | null = null;
  done = false;

  isDone(): boolean {
    return this.done;
  }

  constructor(keepLimit: number, sink: BoundedSink) {
    this.keepLimit = keepLimit;
    this.sink = sink;
    this.current = createBoundedSink(keepLimit);
  }

  private get retaining(): boolean {
    return this.sink.length < this.keepLimit;
  }

  private commit(segment: BoundedSink): void {
    for (const part of segment.parts) {
      appendSinkText(this.sink, part);
    }
    if (segment.hasContent) {
      this.sink.hasContent = true;
    }
    if (segment.overflow) {
      this.sink.overflow = true;
    }
  }

  private finishSegment(): void {
    if (this.current.length > 0 || this.current.overflow) {
      this.saved = this.current;
      this.current = createBoundedSink(this.retaining ? this.keepLimit : 0);
    }
  }

  private finishLine(): void {
    const currentNonEmpty = this.current.length > 0 || this.current.overflow;
    const chosen = currentNonEmpty ? this.current : this.saved;
    if (chosen) {
      this.commit(chosen);
    }
    appendSinkText(this.sink, '\n');
    this.current = createBoundedSink(this.retaining ? this.keepLimit : 0);
    this.saved = null;
    if (this.sink.length >= this.keepLimit && this.sink.hasContent) {
      this.done = true;
    }
  }

  write(text: string): void {
    if (this.isDone() || text.length === 0) {
      return;
    }
    let start = 0;
    let cr = text.indexOf('\r');
    let nl = text.indexOf('\n');
    while (start < text.length) {
      if (this.isDone()) {
        return;
      }
      if (cr === -1 && nl === -1) {
        appendSinkText(this.current, text.slice(start));
        return;
      }
      const next = cr !== -1 && (nl === -1 || cr < nl) ? cr : nl;
      if (next > start) {
        appendSinkText(this.current, text.slice(start, next));
      }
      start = next + 1;
      if (next === cr) {
        this.finishSegment();
        cr = text.indexOf('\r', start);
      } else {
        this.finishLine();
        if (this.isDone()) {
          return;
        }
        nl = text.indexOf('\n', start);
      }
    }
  }

  finish(): void {
    if (this.isDone()) {
      return;
    }
    const currentNonEmpty = this.current.length > 0 || this.current.overflow;
    const chosen = currentNonEmpty ? this.current : this.saved;
    if (chosen) {
      this.commit(chosen);
    }
    this.done = true;
  }
}

function scanStrippedAnsi(output: string, normalizer: BoundedLineNormalizer): void {
  const length = output.length;
  let runStart = 0;
  let search = 0;

  for (;;) {
    if (normalizer.isDone()) {
      return;
    }
    const esc = output.indexOf('\u001B', search);
    if (esc === -1) {
      if (runStart < length) {
        normalizer.write(runStart === 0 ? output : output.slice(runStart));
      }
      return;
    }

    let end = -1;
    if (esc + 1 < length && output.codePointAt(esc + 1) === 91) {
      let j = esc + 2;
      while (j < length) {
        const code = output.codePointAt(j) ?? 0;
        if (code < 48 || code > 63) {
          break;
        }
        j += 1;
      }
      while (j < length) {
        const code = output.codePointAt(j) ?? 0;
        if (code < 32 || code > 47) {
          break;
        }
        j += 1;
      }
      if (j < length) {
        const code = output.codePointAt(j) ?? 0;
        if (code >= 64 && code <= 126) {
          end = j + 1;
        }
      }
    }

    if (end === -1) {
      search = esc + 1;
    } else {
      if (esc > runStart) {
        normalizer.write(output.slice(runStart, esc));
        if (normalizer.isDone()) {
          return;
        }
      }
      runStart = end;
      search = end;
    }
  }
}
