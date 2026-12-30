import { type ToolPart } from '@kilocode/cloud-agent-sdk';

import { i18n } from '@/i18n';
import { formatNumber } from '@/lib/format';

import {
  parseReadFileDisplay,
  parseReadOutputFallback,
  type ReadFileDisplay,
} from './read-tool-markdown-parse';

export {
  balanceCodeFences,
  isMarkdownPath,
  parseReadFileDisplay,
  parseReadOutputFallback,
} from './read-tool-markdown-parse';
export type { ReadFileDisplay } from './read-tool-markdown-parse';

export type MarkdownBody = {
  /** Full markdown for the sheet body; fences are balanced on the visible cap. */
  text: string;
  /** e.g. 'lines 201–400 of 1,450'. Undefined for a complete, untruncated read. */
  footer: string | undefined;
  /**
   * True for a read display, which balances code fences on the capped visible
   * text even when it is not truncated. Write passes an unflagged body so its
   * existing truncation-only balancing stays intact.
   */
  balanceFences?: boolean;
};

export type ReadCodeBody = {
  /** Raw file text for the highlighted code body; fences are NOT balanced. */
  text: string;
  /** Resolved path, used to pick the highlight language. */
  path: string;
  /** e.g. 'lines 201–400 of 1,450'. Undefined for a complete, untruncated read. */
  footer: string | undefined;
};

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
export function resolveReadFileDisplay(part: ToolPart): ReadFileDisplay | undefined {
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

export function buildMarkdownBody(display: ReadFileDisplay): MarkdownBody {
  return { text: display.text, footer: buildFooter(display), balanceFences: true };
}

export function buildReadCodeBody(display: ReadFileDisplay): ReadCodeBody {
  return { text: display.text, path: display.path, footer: buildFooter(display) };
}

export function resolveMarkdownBody(part: ToolPart): MarkdownBody | undefined {
  const display = resolveReadFileDisplay(part);
  if (!display) {
    return undefined;
  }

  return buildMarkdownBody(display);
}

export function resolveReadCodeBody(part: ToolPart): ReadCodeBody | undefined {
  const display = resolveReadFileDisplay(part);
  if (!display) {
    return undefined;
  }

  return buildReadCodeBody(display);
}
