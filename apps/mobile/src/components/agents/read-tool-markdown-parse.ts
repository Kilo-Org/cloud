import { z } from 'zod';

export type ReadFileDisplay = {
  path: string;
  text: string;
  lineStart: number;
  lineEnd: number;
  totalLines: number;
  truncated: boolean;
};

export function isMarkdownPath(filePath: string): boolean {
  return /\.mdx?$/i.test(filePath.trim());
}

/** Zod's validation `.catch()` fallback, not a Promise catch. */
function tolerant<T>(schema: z.ZodType<T>, fallback: T): z.ZodType<T> {
  // oxlint-disable-next-line promise/prefer-await-to-then -- zod schema fallback, not a Promise
  return schema.catch(fallback);
}

const readFileDisplaySchema = z.object({
  display: z.object({
    type: z.literal('file'),
    text: z.string(),
    path: tolerant(z.string(), ''),
    lineStart: z.number(),
    lineEnd: z.number(),
    totalLines: z.number(),
    truncated: tolerant(z.literal(true), false),
  }),
});

export function parseReadFileDisplay(metadata: unknown): ReadFileDisplay | undefined {
  const parsed = readFileDisplaySchema.safeParse(metadata);
  if (!parsed.success) {
    return undefined;
  }
  const { path, text, lineStart, lineEnd, totalLines, truncated } = parsed.data.display;
  return { path, text, lineStart, lineEnd, totalLines, truncated };
}

const LINE_PREFIX = /^(\d+): (.*)$/;
const TRAILER_PREFIXES = ['End of file', 'Showing lines', 'Output capped'] as const;
const MAX_TRAILER_LENGTH = 512;
const PATH_RE = /^<path>(.*)<\/path>$/m;

function findTrailer(body: string): { index: number; trailer: string } | undefined {
  if (!body.endsWith(')')) {
    return undefined;
  }
  const scanStart = Math.max(0, body.length - MAX_TRAILER_LENGTH);
  const tail = body.length > MAX_TRAILER_LENGTH ? body.slice(scanStart) : body;
  const lineStartInTail = tail.lastIndexOf('\n') + 1;
  if (
    lineStartInTail < 2 ||
    tail.codePointAt(lineStartInTail - 2) !== 10 ||
    tail.codePointAt(lineStartInTail) !== 40
  ) {
    return undefined;
  }
  const textStartInTail = lineStartInTail + 1;
  const matchesPrefix = TRAILER_PREFIXES.some(prefix => tail.startsWith(prefix, textStartInTail));
  if (!matchesPrefix || tail.indexOf(')', textStartInTail) !== tail.length - 1) {
    return undefined;
  }
  return {
    index: scanStart + lineStartInTail - 2,
    trailer: tail.slice(textStartInTail, -1),
  };
}

function contentBlockEnd(output: string, start: number): number {
  const closed = output.lastIndexOf('\n</content>');
  if (closed > start) {
    return closed;
  }
  const reminder = output.indexOf('\n\n<system-reminder>', start);
  return reminder !== -1 ? reminder : output.length;
}

function stripLinePrefixes(body: string):
  | {
      text: string;
      lineStart: number;
      lineEnd: number;
    }
  | undefined {
  const lines = body.split('\n');
  const stripped: string[] = [];
  let lineStart = 0;
  let lastMatchingNumber = 0;

  for (const [index, line] of lines.entries()) {
    const match = LINE_PREFIX.exec(line);
    if (index === 0 && !match) {
      return undefined;
    }
    if (match) {
      const num = Number(match[1]);
      if (index === 0) {
        lineStart = num;
      }
      lastMatchingNumber = num;
      stripped.push(match[2] ?? '');
    } else {
      stripped.push(line);
    }
  }

  return {
    text: stripped.join('\n'),
    lineStart,
    lineEnd: lastMatchingNumber,
  };
}

function trailerFields(trailer: string | undefined, lineEnd: number) {
  if (!trailer) {
    return { totalLines: lineEnd, truncated: false };
  }
  const totalMatch = /total (\d+) lines/.exec(trailer);
  if (totalMatch) {
    return { totalLines: Number(totalMatch[1]), truncated: false };
  }
  const ofMatch = /of (\d+)\./.exec(trailer);
  if (ofMatch) {
    return { totalLines: Number(ofMatch[1]), truncated: true };
  }
  if (trailer.startsWith('Output capped')) {
    return { totalLines: lineEnd, truncated: true };
  }
  return { totalLines: lineEnd, truncated: false };
}

export function parseReadOutputFallback(output: string): ReadFileDisplay | undefined {
  const marker = '<content>\n';
  const start = output.indexOf(marker);
  if (start === -1) {
    return undefined;
  }

  const pathMatch = PATH_RE.exec(output);
  const path = pathMatch?.[1] ?? '';
  const end = contentBlockEnd(output, start);

  let body = output.slice(start + marker.length, end);
  const trailerMatch = findTrailer(body);
  const trailer = trailerMatch?.trailer;
  if (trailerMatch) {
    body = body.slice(0, trailerMatch.index);
  }

  if (body === '') {
    return {
      path,
      text: '',
      lineStart: 1,
      lineEnd: 0,
      totalLines: 0,
      truncated: false,
    };
  }

  const parsed = stripLinePrefixes(body);
  if (!parsed) {
    return undefined;
  }

  const { totalLines, truncated } = trailerFields(trailer, parsed.lineEnd);
  return {
    path,
    text: parsed.text,
    lineStart: parsed.lineStart,
    lineEnd: parsed.lineEnd,
    totalLines,
    truncated,
  };
}

export function balanceCodeFences(text: string): string {
  const length = text.length;
  let fenceCount = 0;
  let lineStart = 0;
  while (lineStart <= length) {
    let index = lineStart;
    let code = index < length ? (text.codePointAt(index) ?? Number.NaN) : Number.NaN;
    // Match one line's leading /\s*/ using the JavaScript whitespace code points.
    while (
      code === 32 ||
      (code >= 9 && code <= 13 && code !== 10) ||
      code === 160 ||
      code === 5760 ||
      (code >= 8192 && code <= 8202) ||
      code === 8232 ||
      code === 8233 ||
      code === 8239 ||
      code === 8287 ||
      code === 12288 ||
      code === 65279
    ) {
      index += 1;
      code = index < length ? (text.codePointAt(index) ?? Number.NaN) : Number.NaN;
    }
    if (
      index + 2 < length &&
      text.codePointAt(index) === 96 &&
      text.codePointAt(index + 1) === 96 &&
      text.codePointAt(index + 2) === 96
    ) {
      fenceCount += 1;
    }
    if (lineStart === length) {
      break;
    }
    const nextLine = text.indexOf('\n', lineStart);
    if (nextLine === -1) {
      break;
    }
    lineStart = nextLine + 1;
  }
  if (fenceCount % 2 === 1) {
    return `${text}\n\`\`\``;
  }
  return text;
}
