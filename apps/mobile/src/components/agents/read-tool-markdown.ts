import { type ToolPart } from '@kilocode/cloud-agent-sdk';
import { z } from 'zod';

import { i18n } from '@/i18n';
import { formatNumber } from '@/lib/format';

export type ReadFileDisplay = {
  path: string;
  text: string;
  lineStart: number;
  lineEnd: number;
  totalLines: number;
  truncated: boolean;
};

export type MarkdownBody = {
  /** Raw markdown for the sheet body; ReadMarkdownBody balances fences after capping. */
  text: string;
  /** e.g. 'lines 201–400 of 1,450'. Undefined for a complete, untruncated read. */
  footer: string | undefined;
};

export type ReadCodeBody = {
  /** Raw file text for the highlighted code body; fences are NOT balanced. */
  text: string;
  /** Resolved path, used to pick the highlight language. */
  path: string;
  /** e.g. 'lines 201–400 of 1,450'. Undefined for a complete, untruncated read. */
  footer: string | undefined;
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
const TRAILER = /\n\n\((End of file[^)]*|Showing lines[^)]*|Output capped[^)]*)\)$/;
const PATH_RE = /^<path>(.*)<\/path>$/m;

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
  const trailerMatch = TRAILER.exec(body);
  const trailer = trailerMatch?.[1];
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
  const fenceCount = text.split('\n').filter(line => /^\s*```/.test(line)).length;
  if (fenceCount % 2 === 1) {
    return `${text}\n\`\`\``;
  }
  return text;
}

function formatGroupedNumber(n: number): string {
  return formatNumber(n, i18n.language);
}

function buildFooter(display: ReadFileDisplay): string | undefined {
  const { truncated, lineStart, lineEnd, totalLines } = display;
  if (!truncated && lineStart <= 1 && lineEnd >= totalLines) {
    return undefined;
  }
  const a = formatGroupedNumber(lineStart);
  const b = formatGroupedNumber(lineEnd);
  if (truncated && lineEnd >= totalLines) {
    return i18n.t('agentChat.readToolMarkdown.linesTruncated', { start: a, end: b });
  }
  const n = formatGroupedNumber(totalLines);
  return i18n.t('agentChat.readToolMarkdown.linesOf', { start: a, end: b, total: n });
}

export const READ_DISPLAY_CACHE_MAX_ENTRIES = 256;
export const READ_DISPLAY_CACHE_TTL_MS = 30_000;

type ReadDisplayCacheEntry = {
  display: ReadFileDisplay | undefined;
  createdAt: number;
  node: ReadDisplayRecencyNode;
};

type ReadDisplayRecencyNode = {
  createdAt: number;
  partRef: WeakRef<ToolPart>;
};

let readDisplayCache = new WeakMap<ToolPart, ReadDisplayCacheEntry>();
const readDisplayRecency: ReadDisplayRecencyNode[] = [];

function removeFromRecency(node: ReadDisplayRecencyNode): void {
  const index = readDisplayRecency.indexOf(node);
  if (index !== -1) {
    readDisplayRecency.splice(index, 1);
  }
}

function deleteCurrentCacheEntry(node: ReadDisplayRecencyNode): void {
  const part = node.partRef.deref();
  if (part && readDisplayCache.get(part)?.node === node) {
    readDisplayCache.delete(part);
  }
}

function pruneReadDisplayRecency(now: number): void {
  for (let index = readDisplayRecency.length - 1; index >= 0; index -= 1) {
    const node = readDisplayRecency[index];
    if (node) {
      const part = node.partRef.deref();
      const expired = now - node.createdAt >= READ_DISPLAY_CACHE_TTL_MS;
      if (!part || expired) {
        deleteCurrentCacheEntry(node);
        readDisplayRecency.splice(index, 1);
      }
    }
  }
}

function cacheReadDisplay(part: ToolPart, display: ReadFileDisplay | undefined): void {
  const existing = readDisplayCache.get(part);
  if (existing) {
    removeFromRecency(existing.node);
  }
  const now = Date.now();
  pruneReadDisplayRecency(now);
  const node: ReadDisplayRecencyNode = {
    createdAt: now,
    partRef: new WeakRef(part),
  };
  const entry: ReadDisplayCacheEntry = {
    display,
    createdAt: now,
    node,
  };
  readDisplayCache.set(part, entry);
  readDisplayRecency.push(node);
  while (readDisplayRecency.length > READ_DISPLAY_CACHE_MAX_ENTRIES) {
    const oldest = readDisplayRecency.shift();
    if (oldest) {
      deleteCurrentCacheEntry(oldest);
    }
  }
}

/** Clears every cached completed-read display and its recency list. */
export function invalidateReadDisplayCache(): void {
  readDisplayCache = new WeakMap<ToolPart, ReadDisplayCacheEntry>();
  readDisplayRecency.length = 0;
}

/** Shared completed-status display lookup for the markdown and code bodies. */
function resolveReadDisplay(part: ToolPart): ReadFileDisplay | undefined {
  if (part.state.status !== 'completed') {
    return undefined;
  }
  const cached = readDisplayCache.get(part);
  if (cached) {
    const now = Date.now();
    if (now - cached.createdAt < READ_DISPLAY_CACHE_TTL_MS) {
      removeFromRecency(cached.node);
      readDisplayRecency.push(cached.node);
      return cached.display;
    }
    readDisplayCache.delete(part);
    removeFromRecency(cached.node);
  }
  const display =
    parseReadFileDisplay(part.state.metadata) ?? parseReadOutputFallback(part.state.output);
  cacheReadDisplay(part, display);
  return display;
}

export function resolveMarkdownBody(part: ToolPart): MarkdownBody | undefined {
  const display = resolveReadDisplay(part);
  if (!display) {
    return undefined;
  }

  return { text: display.text, footer: buildFooter(display) };
}

export function resolveReadCodeBody(part: ToolPart): ReadCodeBody | undefined {
  const display = resolveReadDisplay(part);
  if (!display) {
    return undefined;
  }

  return { text: display.text, path: display.path, footer: buildFooter(display) };
}
