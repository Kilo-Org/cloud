'use client';

import { useEffect, useLayoutEffect, useMemo, useState, useRef, useCallback, memo } from 'react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { AlertCircle, Loader2, Terminal, CheckCircle2, XCircle } from 'lucide-react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { TRPCClientError } from '@trpc/client';
import { useTRPC } from '@/lib/trpc/utils';
import { getQueryErrorCode, isRetryableQueryError } from '@/lib/trpc/query-error';
import { usePathname, useSearchParams } from 'next/navigation';
import {
  createWebSocketManager,
  type ConnectionState,
} from '@/lib/cloud-agent-next/websocket-manager';
import type { CloudAgentEvent, StreamError } from '@/lib/cloud-agent-next/event-types';
import { CLOUD_AGENT_NEXT_WS_URL } from '@kilocode/web-shared/lib/constants';
import {
  CODE_REVIEW_TRANSCRIPT_POLL_BASE_INTERVAL_MS,
  getCodeReviewDisplayBehavior,
  getCodeReviewTranscriptPollInterval,
  isInFlightReviewStatus,
  isTerminalReviewStatus,
  mergeSessionMessages as mergeSessionMessagesShared,
  type SessionMessagesEntriesAdapter,
  type SessionMessagesResult,
} from '@kilocode/app-shared/code-review';
import { useUtsBrowserStatus } from '@/components/auth/uts-browser-status-context';
import { isPeerSignOutNotice } from '@/lib/auth/browser-sign-out';
import { fetchStreamTicket } from './fetch-stream-ticket';
import {
  applyIncrementalTranscriptEntries,
  createCodeReviewEventBuffer,
  createPersistentTranscriptEntries,
  formatCodeReviewTimestamp,
  getTranscriptEntriesChange,
  toCodeReviewDisplayEvent,
  type CodeReviewDisplayEvent,
} from './code-review-stream-events';

type CodeReviewStreamViewProps = {
  reviewId: string;
  onComplete?: () => void;
  onStatusChange?: (status: string) => void;
  attempts?: CodeReviewAttemptSummary[];
  reviewStatusHint?: string;
  agentVersionHint?: string | null;
  organizationIdHint?: string | null;
  isOrganizationReviewHint?: boolean;
};

type CodeReviewAttemptSummary = {
  id: string;
  attempt_number: number;
  retry_reason: string | null;
  session_id: string | null;
  cli_session_id: string | null;
  status: string;
  error_message: string | null;
  terminal_reason: string | null;
};

type DisplayEvent = CodeReviewDisplayEvent;

type StreamInfoData = {
  cloudAgentSessionId: string | null;
  organizationId?: string;
  status: string;
  agentVersion: string;
};

type SessionMessagesData = SessionMessagesResult<DisplayEvent, StreamInfoData>;

const transcriptEntriesAdapter: SessionMessagesEntriesAdapter<DisplayEvent> = {
  create: createPersistentTranscriptEntries,
  applyIncremental: applyIncrementalTranscriptEntries,
};

type ViewerScope = {
  viewerId: string | null;
  viewerSession: string | null;
  identityReset: number;
};

const lastStreamViewerScopeByClient = new WeakMap<object, string>();

function encodeViewerScope(scope: ViewerScope): string {
  return JSON.stringify([scope.identityReset, scope.viewerId, scope.viewerSession]);
}

function decodeViewerScope(value: string): ViewerScope | null {
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed) || parsed.length !== 3) return null;
    const [identityReset, viewerId, viewerSession] = parsed;
    if (
      typeof identityReset !== 'number' ||
      (typeof viewerId !== 'string' && viewerId !== null) ||
      (typeof viewerSession !== 'string' && viewerSession !== null)
    ) {
      return null;
    }
    return { identityReset, viewerId, viewerSession };
  } catch {
    return null;
  }
}

function viewerScopeChanged(previous: string, current: ViewerScope): boolean {
  const previousScope = decodeViewerScope(previous);
  if (previousScope === null) return true;
  return (
    previousScope.identityReset !== current.identityReset ||
    previousScope.viewerId !== current.viewerId ||
    previousScope.viewerSession !== current.viewerSession
  );
}

function stripQueryKeyInput(queryKey: readonly unknown[]): readonly unknown[] {
  const head = queryKey[0];
  if (Array.isArray(head)) return [head];
  return queryKey.slice(0, 2);
}

type ViewerTracker = {
  initialized: boolean;
  viewerId: string | null;
  viewerSession: string | null;
  identityReset: number;
  everEstablished: boolean;
};

export function mergeSessionMessages(
  previous: SessionMessagesData | undefined,
  incoming: SessionMessagesData
): SessionMessagesData {
  return mergeSessionMessagesShared(previous, incoming, transcriptEntriesAdapter);
}

const TranscriptRow = memo(function TranscriptRow({ event }: { event: DisplayEvent }) {
  return (
    <div className="rounded px-2 py-1 transition-colors hover:bg-slate-900/50">
      <div className="flex gap-3 text-slate-300">
        <span className="shrink-0 text-slate-500 select-none">
          {formatCodeReviewTimestamp(event.timestamp)}
        </span>
        <span className="min-w-0 break-all whitespace-pre-wrap">{event.message}</span>
      </div>
      {event.content && (
        <div className="mt-1 ml-[72px] font-mono text-[11px] break-all whitespace-pre-wrap text-slate-400">
          {event.content}
        </div>
      )}
    </div>
  );
});

export const TRANSCRIPT_VIEWPORT_FALLBACK_HEIGHT = 500;
export const TRANSCRIPT_OVERSCAN_ROWS = 6;
export const TRANSCRIPT_ROW_GAP = 4;
export const TRANSCRIPT_ROW_HEIGHT_CACHE_MAX_ENTRIES = 512;
export const TRANSCRIPT_ROW_HEIGHT_CACHE_TTL_MS = 5 * 60 * 1000;

export type TranscriptLayout = {
  start: number;
  end: number;
  totalHeight: number;
};

export class TranscriptHeightIndex {
  private heights: number[] = [];
  private bit: number[] = [0];
  private count = 0;

  get length() {
    return this.count;
  }

  reset(): void {
    this.heights = [];
    this.bit = [0];
    this.count = 0;
  }

  rebuild(heights: readonly number[]): void {
    this.heights = heights.slice();
    this.count = this.heights.length;
    this.bit = new Array<number>(this.count + 1).fill(0);
    for (let index = 1; index <= this.count; index += 1) {
      this.bit[index] += this.heights[index - 1];
      const parent = index + (index & -index);
      if (parent <= this.count) this.bit[parent] += this.bit[index];
    }
  }

  prefixSum(length: number): number {
    let sum = 0;
    for (
      let index = Math.min(Math.max(0, length), this.count);
      index > 0;
      index -= index & -index
    ) {
      sum += this.bit[index];
    }
    return sum;
  }

  getHeight(index: number): number {
    return index >= 0 && index < this.count ? this.heights[index] : 0;
  }

  getOffset(index: number): number {
    return this.prefixSum(Math.max(0, Math.min(index, this.count)));
  }

  setHeight(index: number, height: number): boolean {
    if (index < 0 || index >= this.count || !Number.isFinite(height) || height <= 0) return false;
    const previous = this.heights[index];
    if (Math.abs(previous - height) < 0.01) return false;
    const delta = height - previous;
    this.heights[index] = height;
    for (let cursor = index + 1; cursor <= this.count; cursor += cursor & -cursor) {
      this.bit[cursor] += delta;
    }
    return true;
  }

  appendHeight(height: number): void {
    const nextCount = this.count + 1;
    const lowBit = nextCount & -nextCount;
    const rangeStart = nextCount - lowBit;
    const rangePrefix = this.prefixSum(this.count) - this.prefixSum(rangeStart);
    this.heights.push(height);
    this.bit.push(rangePrefix + height);
    this.count = nextCount;
  }

  truncate(newLength: number): void {
    const target = Math.max(0, Math.min(newLength, this.count));
    if (target === this.count) return;
    if (target === 0) {
      this.reset();
      return;
    }
    const removed = this.count - target;
    if (removed > 64 && removed > target / 2) {
      this.rebuild(this.heights.slice(0, target));
      return;
    }
    for (let index = this.count - 1; index >= target; index -= 1) {
      const height = this.heights[index];
      for (let cursor = index + 1; cursor <= this.count; cursor += cursor & -cursor) {
        this.bit[cursor] -= height;
      }
    }
    this.heights.length = target;
    this.bit.length = target + 1;
    this.count = target;
  }

  private findFirstVisible(scrollTop: number): number {
    if (this.count === 0) return 0;
    let index = 0;
    let sum = 0;
    let step = 1;
    while (step << 1 <= this.count) step <<= 1;
    for (; step > 0; step >>= 1) {
      const next = index + step;
      if (next <= this.count && sum + this.bit[next] <= scrollTop) {
        index = next;
        sum += this.bit[next];
      }
    }
    return Math.min(index, this.count - 1);
  }

  computeLayout(
    scrollTop: number,
    viewportHeight: number,
    overscan = TRANSCRIPT_OVERSCAN_ROWS
  ): TranscriptLayout {
    if (this.count === 0) return { start: 0, end: 0, totalHeight: 0 };
    const totalHeight = this.prefixSum(this.count);
    const viewport = Math.max(0, viewportHeight);
    const maxScrollTop = Math.max(0, totalHeight - viewport);
    const clampedScrollTop = Math.min(Math.max(0, scrollTop), maxScrollTop);
    const firstVisible = this.findFirstVisible(clampedScrollTop);
    const bottom = clampedScrollTop + viewport;
    let end = firstVisible;
    let offset = this.prefixSum(firstVisible);
    while (end < this.count && (end === firstVisible || offset < bottom)) {
      offset += this.heights[end];
      end += 1;
    }
    const clampedOverscan = Math.max(0, Math.floor(overscan));
    const start = Math.max(0, firstVisible - clampedOverscan);
    const boundedEnd = Math.min(this.count, Math.max(end, start + 1) + clampedOverscan);
    return { start, end: boundedEnd, totalHeight };
  }
}

type RowHeightCacheEntry = {
  height: number;
  signature: string;
  measuredAt: number;
};

type RowHeightCache = Map<string, RowHeightCacheEntry>;

function rowCacheKey(event: DisplayEvent, index: number): string {
  return event.key ? `k:${event.key}` : `i:${index}`;
}

function rowSignature(event: DisplayEvent): string {
  const fingerprint = (value: string): number => {
    let hash = 0x811c9dc5;
    for (let index = 0; index < value.length; index += 1) {
      hash ^= value.charCodeAt(index);
      hash = Math.imul(hash, 0x01000193);
    }
    return hash >>> 0;
  };
  return `${event.timestamp.length}:${fingerprint(event.timestamp)}|${event.eventType}|${
    event.key ?? ''
  }|${event.message.length}:${fingerprint(event.message)}|${
    event.content ? `${event.content.length}:${fingerprint(event.content)}` : ''
  }`;
}

function estimateLineCount(text: string, charactersPerLine: number): number {
  let lines = 0;
  let start = 0;
  for (let index = 0; index <= text.length; index += 1) {
    if (index === text.length || text.charCodeAt(index) === 10) {
      const length = index - start;
      lines += Math.max(1, Math.ceil(length / charactersPerLine));
      start = index + 1;
    }
  }
  return Math.max(1, lines);
}

export function estimateTranscriptRowHeight(event: DisplayEvent): number {
  const messageLines = estimateLineCount(event.message, 72);
  const contentLines = event.content ? estimateLineCount(event.content, 72) : 0;
  return Math.max(
    24,
    TRANSCRIPT_ROW_GAP + 8 + messageLines * 16 + (contentLines > 0 ? 4 + contentLines * 14 : 0)
  );
}

function pruneRowHeightCache(
  cache: RowHeightCache,
  now: number,
  maxEntries = TRANSCRIPT_ROW_HEIGHT_CACHE_MAX_ENTRIES,
  ttlMs = TRANSCRIPT_ROW_HEIGHT_CACHE_TTL_MS
): void {
  for (const [key, entry] of cache) {
    if (now - entry.measuredAt > ttlMs) cache.delete(key);
  }
  while (cache.size > maxEntries) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

function resolveRowHeight(
  event: DisplayEvent,
  index: number,
  cache: RowHeightCache,
  now: number
): number {
  const key = rowCacheKey(event, index);
  const cached = cache.get(key);
  if (cached) {
    if (now - cached.measuredAt > TRANSCRIPT_ROW_HEIGHT_CACHE_TTL_MS) {
      cache.delete(key);
    } else if (cached.signature === rowSignature(event)) {
      return cached.height;
    } else {
      cache.delete(key);
    }
  }
  return estimateTranscriptRowHeight(event);
}

function recordMeasuredRowHeight(
  cache: RowHeightCache,
  event: DisplayEvent,
  index: number,
  height: number,
  now: number
): void {
  const key = rowCacheKey(event, index);
  cache.delete(key);
  cache.set(key, {
    height,
    signature: rowSignature(event),
    measuredAt: now,
  });
  pruneRowHeightCache(cache, now);
}

type HeightSyncState = {
  identityKey: string;
  entries: readonly DisplayEvent[] | undefined;
};

function syncTranscriptHeightIndex(
  index: TranscriptHeightIndex,
  cache: RowHeightCache,
  stateRef: { current: HeightSyncState },
  identityKey: string,
  entries: readonly DisplayEvent[]
): void {
  if (stateRef.current.identityKey !== identityKey) {
    stateRef.current = { identityKey, entries: undefined };
    index.reset();
    cache.clear();
  }
  const previous = stateRef.current.entries;
  if (previous === entries) return;
  const now = Date.now();
  const change = getTranscriptEntriesChange(previous, entries);
  const rebuildAll = () => {
    const heights = new Array<number>(entries.length);
    for (let row = 0; row < entries.length; row += 1) {
      const event = entries[row];
      heights[row] = event ? resolveRowHeight(event, row, cache, now) : 24;
    }
    index.rebuild(heights);
  };

  if (change.full) {
    rebuildAll();
  } else if (change.removed === 0 && change.added === 0) {
    // Reuse all existing heights.
  } else if (change.suffix === 0 && change.start <= index.length) {
    index.truncate(change.start);
    for (let row = change.start; row < entries.length; row += 1) {
      const event = entries[row];
      index.appendHeight(event ? resolveRowHeight(event, row, cache, now) : 24);
    }
  } else if (change.removed === change.added) {
    for (let row = change.start; row < change.start + change.added; row += 1) {
      const event = entries[row];
      index.setHeight(row, event ? resolveRowHeight(event, row, cache, now) : 24);
    }
  } else {
    rebuildAll();
  }
  stateRef.current.entries = entries;
}

export function buildAttemptParamUrl(
  pathname: string,
  currentSearch: string,
  attemptId: string | undefined,
  hash: string
): string {
  const nextParams = new URLSearchParams(currentSearch);
  if (attemptId) {
    nextParams.set('attemptId', attemptId);
  } else {
    nextParams.delete('attemptId');
  }
  const queryString = nextParams.toString();
  return `${queryString ? `${pathname}?${queryString}` : pathname}${hash}`;
}

function formatStatusLabel(status: string): string {
  return status.slice(0, 1).toUpperCase() + status.slice(1);
}

function isAccessDeniedError(error: unknown): boolean {
  if (!(error instanceof TRPCClientError)) return false;
  const code = getQueryErrorCode(error);
  return code === 'UNAUTHORIZED' || code === 'FORBIDDEN' || code === 'NOT_FOUND';
}

function formatAttemptLabel(attempt: CodeReviewAttemptSummary): string {
  const parts = [`Attempt ${attempt.attempt_number}`, formatStatusLabel(attempt.status)];
  const sessionId = attempt.session_id ?? attempt.cli_session_id;
  if (sessionId) {
    parts.push(sessionId.length > 12 ? `${sessionId.slice(0, 12)}...` : sessionId);
  } else if (attempt.terminal_reason) {
    parts.push(attempt.terminal_reason);
  } else if (attempt.retry_reason) {
    parts.push(attempt.retry_reason.replace(/_/g, ' '));
  }
  return parts.join(' · ');
}

function formatTranscriptForCopy(entries: readonly DisplayEvent[]): string {
  const lines: string[] = [];
  for (let index = 0; index < entries.length; index += 1) {
    const event = entries[index];
    if (!event) continue;
    const timestamp = formatCodeReviewTimestamp(event.timestamp);
    lines.push(timestamp ? `${timestamp} ${event.message}` : event.message);
    if (event.content) lines.push(event.content);
  }
  return lines.join('\n');
}

function eventMatchesSearch(event: DisplayEvent, query: string): boolean {
  if (event.message.toLowerCase().includes(query)) return true;
  if (event.content?.toLowerCase().includes(query)) return true;
  return formatCodeReviewTimestamp(event.timestamp).toLowerCase().includes(query);
}

const TRANSCRIPT_SCROLL_PADDING_Y = 16;

function getTranscriptMaxScrollTop(
  element: HTMLElement,
  contentHeight: number,
  viewportHeight: number
): number {
  const scrollHeight = element.scrollHeight;
  if (typeof scrollHeight === 'number' && scrollHeight > 0) {
    return Math.max(0, scrollHeight - element.clientHeight);
  }
  return Math.max(0, contentHeight + TRANSCRIPT_SCROLL_PADDING_Y * 2 - viewportHeight);
}

function readElementHeight(element: Element): number | null {
  if (typeof element.getBoundingClientRect === 'function') {
    const rect = element.getBoundingClientRect();
    if (Number.isFinite(rect.height) && rect.height > 0) return rect.height;
  }
  const htmlElement = element as HTMLElement;
  if (typeof htmlElement.offsetHeight === 'number' && htmlElement.offsetHeight > 0) {
    return htmlElement.offsetHeight;
  }
  return null;
}

export function CodeReviewStreamView({
  reviewId,
  onComplete,
  onStatusChange,
  attempts = [],
  reviewStatusHint,
  agentVersionHint,
  organizationIdHint,
  isOrganizationReviewHint,
}: CodeReviewStreamViewProps) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const utsStatus = useUtsBrowserStatus();
  const viewerId = utsStatus?.viewerUser?.id ?? null;
  const viewerSession = utsStatus?.viewerSession ?? null;
  const identityReset = utsStatus?.identityReset ?? 0;
  const browserStatus = utsStatus?.status;
  const viewerRetained = utsStatus?.viewerRetained;
  const checkSettled = utsStatus?.checkSettled === true;
  const currentViewerScope: ViewerScope = { viewerId, viewerSession, identityReset };
  const currentViewerScopeKey = encodeViewerScope(currentViewerScope);
  const [sessionRetired, setSessionRetired] = useState(false);
  const sessionRetiredRef = useRef(false);
  const viewerGenerationRef = useRef(0);
  const viewerIdRef = useRef(viewerId);
  viewerIdRef.current = viewerId;
  const [cacheScopePending, setCacheScopePending] = useState(() => {
    const previous = lastStreamViewerScopeByClient.get(queryClient);
    return previous !== undefined && viewerScopeChanged(previous, currentViewerScope);
  });
  const [events, setEvents] = useState<{
    reviewId: string;
    attemptId?: string;
    entries: DisplayEvent[];
    viewerId: string | null;
    viewerGeneration: number;
  }>({ reviewId, entries: [], viewerId, viewerGeneration: 0 });
  const [accessDenied, setAccessDenied] = useState(false);
  const [connectionState, setConnectionState] = useState<ConnectionState>({
    status: 'disconnected',
  });
  const [wsError, setWsError] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [autoScroll, setAutoScroll] = useState(true);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(TRANSCRIPT_VIEWPORT_FALLBACK_HEIGHT);
  const [layoutVersion, setLayoutVersion] = useState(0);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchMatchCursor, setSearchMatchCursor] = useState(0);
  const [searchNavigationNonce, setSearchNavigationNonce] = useState(0);
  const lastSearchScrollKeyRef = useRef<string | null>(null);
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copied' | 'failed'>('idle');
  const copyResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const wsManagerRef = useRef<ReturnType<typeof createWebSocketManager> | null>(null);
  const eventBufferRef = useRef<ReturnType<typeof createCodeReviewEventBuffer> | null>(null);
  const flushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const wasRunningRef = useRef(false);
  const reconcileUntilRef = useRef(0);
  const previousStatusRef = useRef<string | null>(null);
  const idleTranscriptPollsRef = useRef(0);
  const transcriptPollGenerationRef = useRef(0);
  const previousTranscriptPollRef = useRef<{
    entriesLength: number;
    lastEntryKey: string;
    lastEntryMessage: string;
    nextCursor?: string;
    status?: string;
  } | null>(null);
  const streamInfoFailureCountRef = useRef(0);
  const latestStreamInfoFailureCountRef = useRef(0);
  const awaitingTerminalStatusRef = useRef(false);
  const retainedTranscriptRef = useRef<{
    reviewId: string;
    attemptId?: string;
    entries: DisplayEvent[];
    viewerId: string | null;
    viewerGeneration: number;
  } | null>(null);
  const heightIndexRef = useRef<TranscriptHeightIndex | null>(null);
  if (heightIndexRef.current === null) heightIndexRef.current = new TranscriptHeightIndex();
  const heightIndex = heightIndexRef.current;
  const heightCacheRef = useRef<RowHeightCache>(new Map());
  const heightSyncRef = useRef<HeightSyncState>({ identityKey: '', entries: undefined });
  const viewerTrackerRef = useRef<ViewerTracker>({
    initialized: false,
    viewerId: null,
    viewerSession: null,
    identityReset,
    everEstablished: false,
  });
  const viewerTracker = viewerTrackerRef.current;
  let contextRetireTrigger = false;
  let contextTransientBlock = false;
  if (utsStatus) {
    if (browserStatus === 'unauthenticated') {
      contextRetireTrigger = true;
    } else if (!viewerTracker.initialized) {
      if (viewerRetained === false && checkSettled) contextTransientBlock = true;
    } else {
      if (viewerTracker.identityReset !== identityReset) contextRetireTrigger = true;
      if (
        viewerTracker.viewerId !== null &&
        viewerId !== null &&
        viewerId !== viewerTracker.viewerId
      ) {
        contextRetireTrigger = true;
      }
      if (
        viewerTracker.viewerSession !== null &&
        viewerSession !== null &&
        viewerSession !== viewerTracker.viewerSession
      ) {
        contextRetireTrigger = true;
      }
      const retentionLost =
        viewerRetained === false && (viewerTracker.everEstablished || checkSettled);
      const viewerIdentityLost =
        (viewerTracker.viewerId !== null && viewerId === null) ||
        (viewerTracker.viewerSession !== null && viewerSession === null);
      if (retentionLost || viewerIdentityLost) contextTransientBlock = true;
    }
  }
  const streamBlocked =
    sessionRetired ||
    sessionRetiredRef.current ||
    cacheScopePending ||
    contextRetireTrigger ||
    contextTransientBlock;
  const streamBlockedRef = useRef(streamBlocked);
  streamBlockedRef.current = streamBlocked;

  const orderedAttempts = [...attempts].sort((a, b) => a.attempt_number - b.attempt_number);
  const attemptIds = orderedAttempts.map(attempt => attempt.id).join('|');
  const latestAttempt = orderedAttempts.at(-1);
  const latestCompletedAttempt = [...orderedAttempts]
    .reverse()
    .find(attempt => attempt.status === 'completed');
  const defaultAttemptId =
    latestAttempt && isInFlightReviewStatus(latestAttempt.status)
      ? latestAttempt.id
      : (latestCompletedAttempt?.id ?? latestAttempt?.id);
  const queryAttemptId = searchParams.get('attemptId');
  const queryAttemptExists = orderedAttempts.some(attempt => attempt.id === queryAttemptId);
  const effectiveAttemptId = queryAttemptExists ? (queryAttemptId ?? undefined) : defaultAttemptId;
  const selectedAttempt = orderedAttempts.find(attempt => attempt.id === effectiveAttemptId);
  const isSelectedLatestAttempt = !selectedAttempt || selectedAttempt.id === latestAttempt?.id;

  const cancelReviewQueries = useCallback(() => {
    const streamInfoKey = trpc.codeReviews.getReviewStreamInfo.queryKey({
      reviewId,
      attemptId: effectiveAttemptId,
    });
    const sessionMessagesKey = trpc.codeReviews.getSessionMessages.queryKey({
      reviewId,
      attemptId: effectiveAttemptId,
    });
    for (const queryKey of [streamInfoKey, sessionMessagesKey]) {
      const prefix = stripQueryKeyInput(queryKey);
      void queryClient.cancelQueries({ queryKey: prefix });
      queryClient.removeQueries({ queryKey: prefix });
    }
  }, [queryClient, trpc, reviewId, effectiveAttemptId]);

  const retireTranscript = useCallback(() => {
    if (sessionRetiredRef.current) return;
    sessionRetiredRef.current = true;
    viewerGenerationRef.current += 1;
    transcriptPollGenerationRef.current += 1;
    if (flushTimerRef.current !== null) {
      clearTimeout(flushTimerRef.current);
      flushTimerRef.current = null;
    }
    if (copyResetTimerRef.current !== null) {
      clearTimeout(copyResetTimerRef.current);
      copyResetTimerRef.current = null;
    }
    wsManagerRef.current?.disconnect();
    wsManagerRef.current = null;
    eventBufferRef.current = null;
    retainedTranscriptRef.current = null;
    previousStatusRef.current = null;
    previousTranscriptPollRef.current = null;
    idleTranscriptPollsRef.current = 0;
    wasRunningRef.current = false;
    reconcileUntilRef.current = 0;
    awaitingTerminalStatusRef.current = false;
    streamInfoFailureCountRef.current = 0;
    latestStreamInfoFailureCountRef.current = 0;
    heightIndex.reset();
    heightCacheRef.current.clear();
    heightSyncRef.current = { identityKey: '', entries: undefined };
    lastSearchScrollKeyRef.current = null;
    setEvents({
      reviewId,
      attemptId: effectiveAttemptId,
      entries: [],
      viewerId: viewerIdRef.current,
      viewerGeneration: viewerGenerationRef.current,
    });
    setAccessDenied(false);
    setConnectionState({ status: 'disconnected' });
    setWsError(null);
    setAutoScroll(true);
    setScrollTop(0);
    setSearchQuery('');
    setSearchMatchCursor(0);
    setSearchNavigationNonce(0);
    setCopyStatus('idle');
    cancelReviewQueries();
    setSessionRetired(true);
  }, [reviewId, effectiveAttemptId, viewerId, heightIndex, cancelReviewQueries, setEvents]);

  const retireTranscriptRef = useRef(retireTranscript);
  useLayoutEffect(() => {
    retireTranscriptRef.current = retireTranscript;
  }, [retireTranscript]);

  useLayoutEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.storageArea && event.storageArea !== window.localStorage) return;
      if (!isPeerSignOutNotice(event.key, event.newValue)) return;
      retireTranscriptRef.current();
    };
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) retireTranscriptRef.current();
    };
    window.addEventListener('storage', onStorage);
    window.addEventListener('pageshow', onPageShow);
    return () => {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('pageshow', onPageShow);
    };
  }, []);

  useLayoutEffect(() => {
    if (contextRetireTrigger) {
      retireTranscript();
      return;
    }
    const tracker = viewerTrackerRef.current;
    tracker.initialized = true;
    if (viewerId !== null) tracker.viewerId = viewerId;
    if (viewerSession !== null) tracker.viewerSession = viewerSession;
    tracker.identityReset = identityReset;
    if (
      browserStatus === 'authenticated' ||
      viewerRetained === true ||
      viewerId !== null ||
      viewerSession !== null
    ) {
      tracker.everEstablished = true;
    }
  });

  useLayoutEffect(() => {
    if (cacheScopePending) {
      cancelReviewQueries();
      lastStreamViewerScopeByClient.set(queryClient, currentViewerScopeKey);
      setCacheScopePending(false);
      return;
    }
    lastStreamViewerScopeByClient.set(queryClient, currentViewerScopeKey);
  }, [cancelReviewQueries, cacheScopePending, currentViewerScopeKey, queryClient]);

  const updateAttemptParam = useCallback(
    (attemptId: string | undefined) => {
      if (typeof window === 'undefined') return;
      const nextUrl = buildAttemptParamUrl(
        pathname,
        searchParams.toString(),
        attemptId,
        window.location.hash ?? ''
      );
      window.history.replaceState(window.history.state, '', nextUrl);
    },
    [pathname, searchParams]
  );

  useEffect(() => {
    if (orderedAttempts.length > 1 && effectiveAttemptId && queryAttemptId !== effectiveAttemptId) {
      updateAttemptParam(effectiveAttemptId);
    }
    if (orderedAttempts.length <= 1 && queryAttemptId) {
      updateAttemptParam(undefined);
    }
  }, [attemptIds, effectiveAttemptId, orderedAttempts.length, queryAttemptId, updateAttemptParam]);

  useEffect(() => {
    if (sessionRetiredRef.current) return;
    if (flushTimerRef.current !== null) {
      clearTimeout(flushTimerRef.current);
      flushTimerRef.current = null;
    }
    if (copyResetTimerRef.current !== null) {
      clearTimeout(copyResetTimerRef.current);
      copyResetTimerRef.current = null;
    }
    eventBufferRef.current = createCodeReviewEventBuffer();
    setEvents({
      reviewId,
      attemptId: effectiveAttemptId,
      entries: [],
      viewerId: viewerIdRef.current,
      viewerGeneration: viewerGenerationRef.current,
    });
    setAccessDenied(false);
    setConnectionState({ status: 'disconnected' });
    setWsError(null);
    setAutoScroll(true);
    setScrollTop(0);
    setSearchQuery('');
    setSearchMatchCursor(0);
    setCopyStatus('idle');
    wasRunningRef.current = false;
    reconcileUntilRef.current = 0;
    previousStatusRef.current = null;
    transcriptPollGenerationRef.current += 1;
    idleTranscriptPollsRef.current = 0;
    previousTranscriptPollRef.current = null;
    retainedTranscriptRef.current = null;
    streamInfoFailureCountRef.current = 0;
    latestStreamInfoFailureCountRef.current = 0;
    awaitingTerminalStatusRef.current = false;
    wsManagerRef.current?.disconnect();
    wsManagerRef.current = null;
    return () => {
      if (flushTimerRef.current !== null) {
        clearTimeout(flushTimerRef.current);
        flushTimerRef.current = null;
      }
      if (copyResetTimerRef.current !== null) {
        clearTimeout(copyResetTimerRef.current);
        copyResetTimerRef.current = null;
      }
    };
  }, [reviewId, effectiveAttemptId]);

  const streamInfoOptions = trpc.codeReviews.getReviewStreamInfo.queryOptions({
    reviewId,
    attemptId: effectiveAttemptId,
  });
  const {
    data: streamInfo,
    error: streamInfoError,
    refetch: refetchStreamInfo,
  } = useQuery({
    ...streamInfoOptions,
    queryFn: async context => {
      if (sessionRetiredRef.current) {
        return { success: false as const, error: 'Session ended' };
      }
      if (!streamInfoOptions.queryFn) {
        throw new Error('Stream info query is unavailable');
      }
      try {
        const result = await streamInfoOptions.queryFn({
          ...context,
          queryKey: streamInfoOptions.queryKey,
        } as never);
        if (sessionRetiredRef.current) {
          return { success: false as const, error: 'Session ended' };
        }
        if (result?.success) {
          streamInfoFailureCountRef.current = 0;
        } else {
          streamInfoFailureCountRef.current = Math.min(streamInfoFailureCountRef.current + 1, 3);
        }
        return result;
      } catch (error) {
        if (sessionRetiredRef.current) {
          return { success: false as const, error: 'Session ended' };
        }
        if (!isAccessDeniedError(error)) {
          streamInfoFailureCountRef.current = Math.min(streamInfoFailureCountRef.current + 1, 3);
        }
        throw error;
      }
    },
    refetchInterval: query => {
      if (isAccessDeniedError(query.state.error)) return false;
      const data = query.state.data;
      if (query.state.error || (data && !data.success)) {
        return getCodeReviewTranscriptPollInterval(streamInfoFailureCountRef.current);
      }
      if (!data?.success) return CODE_REVIEW_TRANSCRIPT_POLL_BASE_INTERVAL_MS;
      if (!getCodeReviewDisplayBehavior(data).shouldPollStatus) return false;
      if (
        isSelectedLatestAttempt &&
        connectionState.status === 'connected' &&
        !wsError &&
        !awaitingTerminalStatusRef.current
      ) {
        return false;
      }
      return CODE_REVIEW_TRANSCRIPT_POLL_BASE_INTERVAL_MS;
    },
    retry: (failureCount, error) => isRetryableQueryError(error) && failureCount < 3,
    enabled: !!reviewId && !accessDenied && !streamBlocked,
  });

  const shouldTrackLatestAttemptStatus =
    !isSelectedLatestAttempt && !!latestAttempt && isInFlightReviewStatus(latestAttempt.status);
  const latestStreamInfoOptions = trpc.codeReviews.getReviewStreamInfo.queryOptions({
    reviewId,
    attemptId: latestAttempt?.id,
  });
  const { data: latestStreamInfo } = useQuery({
    ...latestStreamInfoOptions,
    queryFn: async context => {
      if (sessionRetiredRef.current) {
        return { success: false as const, error: 'Session ended' };
      }
      if (!latestStreamInfoOptions.queryFn) {
        throw new Error('Latest stream info query is unavailable');
      }
      try {
        const result = await latestStreamInfoOptions.queryFn({
          ...context,
          queryKey: latestStreamInfoOptions.queryKey,
        } as never);
        if (sessionRetiredRef.current) {
          return { success: false as const, error: 'Session ended' };
        }
        if (result?.success) {
          latestStreamInfoFailureCountRef.current = 0;
        } else {
          latestStreamInfoFailureCountRef.current = Math.min(
            latestStreamInfoFailureCountRef.current + 1,
            3
          );
        }
        return result;
      } catch (error) {
        if (sessionRetiredRef.current) {
          return { success: false as const, error: 'Session ended' };
        }
        if (!isAccessDeniedError(error)) {
          latestStreamInfoFailureCountRef.current = Math.min(
            latestStreamInfoFailureCountRef.current + 1,
            3
          );
        }
        throw error;
      }
    },
    refetchInterval: query => {
      if (isAccessDeniedError(query.state.error)) return false;
      const data = query.state.data;
      if (query.state.error || (data && !data.success)) {
        return getCodeReviewTranscriptPollInterval(latestStreamInfoFailureCountRef.current);
      }
      if (!data?.success) return CODE_REVIEW_TRANSCRIPT_POLL_BASE_INTERVAL_MS;

      // The selected attempt may be historical while the latest attempt is
      // still running; keep tracking the latest attempt status independently.
      return isInFlightReviewStatus(data.status)
        ? CODE_REVIEW_TRANSCRIPT_POLL_BASE_INTERVAL_MS
        : false;
    },
    retry: (failureCount, error) => isRetryableQueryError(error) && failureCount < 3,
    enabled: !!reviewId && shouldTrackLatestAttemptStatus && !accessDenied && !streamBlocked,
  });

  useEffect(() => {
    latestStreamInfoFailureCountRef.current = 0;
  }, [reviewId, latestAttempt?.id]);

  useEffect(() => {
    if (streamInfo?.success && isTerminalReviewStatus(streamInfo.status)) {
      awaitingTerminalStatusRef.current = false;
    }
  }, [streamInfo]);

  const initialStreamInfo = streamInfo?.success ? streamInfo : undefined;
  const initialDisplayBehavior = initialStreamInfo
    ? getCodeReviewDisplayBehavior(initialStreamInfo)
    : null;
  const hintStatus = selectedAttempt?.status ?? reviewStatusHint;
  const hasHintStatus = typeof hintStatus === 'string' && hintStatus.length > 0;
  const hasHintAgentVersion = typeof agentVersionHint === 'string' && agentVersionHint.length > 0;
  const hasHintOwnership = typeof isOrganizationReviewHint === 'boolean';
  const hintDisplayBehavior =
    hasHintStatus && hasHintAgentVersion && hasHintOwnership && hintStatus && agentVersionHint
      ? getCodeReviewDisplayBehavior({
          status: hintStatus,
          agentVersion: agentVersionHint,
          ...(isOrganizationReviewHint
            ? { organizationId: organizationIdHint ?? '__organization__' }
            : {}),
        })
      : null;
  const queryDisplayBehavior = initialDisplayBehavior ?? hintDisplayBehavior;
  const includeStreamInfo = initialStreamInfo
    ? Boolean(initialStreamInfo.organizationId)
    : isOrganizationReviewHint === true;
  const streamInfoAccessDenied = isAccessDeniedError(streamInfoError);
  const accessDeniedBeforeSession = accessDenied || streamInfoAccessDenied;
  const sessionMessagesOptions = trpc.codeReviews.getSessionMessages.queryOptions({
    reviewId,
    attemptId: effectiveAttemptId,
    ...(includeStreamInfo ? { includeStreamInfo: true } : {}),
  });
  const {
    data: sessionMessages,
    error: sessionMessagesError,
    isLoading: isLoadingMessages,
    refetch: refetchSessionMessages,
  } = useQuery({
    ...sessionMessagesOptions,
    structuralSharing: false,
    queryFn: async context => {
      if (sessionRetiredRef.current) {
        return { success: false as const, error: 'Session ended' };
      }
      const transcriptPollGeneration = transcriptPollGenerationRef.current;
      const viewerGeneration = viewerGenerationRef.current;
      const cached = queryClient.getQueryData<SessionMessagesData>(sessionMessagesOptions.queryKey);
      const cursor = cached?.success ? cached.nextCursor : undefined;
      const requestOptions = cursor
        ? trpc.codeReviews.getSessionMessages.queryOptions({
            reviewId,
            attemptId: effectiveAttemptId,
            ...(includeStreamInfo ? { includeStreamInfo: true } : {}),
            cursor,
          })
        : sessionMessagesOptions;
      if (!requestOptions.queryFn) {
        throw new Error('Session messages query is unavailable');
      }
      let result: SessionMessagesData;
      try {
        result = (await requestOptions.queryFn({
          ...context,
          queryKey: requestOptions.queryKey,
        } as never)) as SessionMessagesData;
      } catch (error) {
        if (sessionRetiredRef.current || viewerGeneration !== viewerGenerationRef.current) {
          return { success: false as const, error: 'Session ended' };
        }
        if (transcriptPollGeneration === transcriptPollGenerationRef.current) {
          if (previousTranscriptPollRef.current === null) {
            previousTranscriptPollRef.current = {
              entriesLength: 0,
              lastEntryKey: '',
              lastEntryMessage: '',
            };
          } else {
            idleTranscriptPollsRef.current = Math.min(idleTranscriptPollsRef.current + 1, 3);
          }
        }
        throw error;
      }
      if (sessionRetiredRef.current || viewerGeneration !== viewerGenerationRef.current) {
        return { success: false as const, error: 'Session ended' };
      }
      const merged = mergeSessionMessages(cached, result);
      if (transcriptPollGeneration !== transcriptPollGenerationRef.current) {
        return merged;
      }
      if (sessionRetiredRef.current) {
        return { success: false as const, error: 'Session ended' };
      }
      const previous = previousTranscriptPollRef.current;
      const status = merged.streamInfo?.status ?? previous?.status;
      if (!merged.success) {
        const statusChanged = previous !== null && status !== previous.status;
        if (previous === null) {
          idleTranscriptPollsRef.current = 0;
          previousTranscriptPollRef.current = {
            entriesLength: 0,
            lastEntryKey: '',
            lastEntryMessage: '',
            status,
          };
        } else {
          idleTranscriptPollsRef.current = statusChanged
            ? 0
            : Math.min(idleTranscriptPollsRef.current + 1, 3);
          previousTranscriptPollRef.current = { ...previous, status };
        }
      } else {
        const entries = merged.entries;
        const last = entries.length > 0 ? entries[entries.length - 1] : undefined;
        const nextSnapshot = {
          entriesLength: entries.length,
          lastEntryKey: last?.key ?? '',
          lastEntryMessage: last?.message ?? '',
          nextCursor: merged.nextCursor,
          status,
        };
        const hasNewEntries =
          entries.length > 0 &&
          (previous === null ||
            nextSnapshot.entriesLength !== previous.entriesLength ||
            nextSnapshot.lastEntryKey !== previous.lastEntryKey ||
            nextSnapshot.lastEntryMessage !== previous.lastEntryMessage);
        const changed =
          previous === null ||
          nextSnapshot.status !== previous.status ||
          nextSnapshot.nextCursor !== previous.nextCursor ||
          hasNewEntries;
        idleTranscriptPollsRef.current = changed
          ? 0
          : Math.min(idleTranscriptPollsRef.current + 1, 3);
        previousTranscriptPollRef.current = nextSnapshot;
      }
      return merged;
    },
    enabled:
      !!reviewId &&
      (queryDisplayBehavior?.shouldLoadMessages ?? false) &&
      !accessDeniedBeforeSession &&
      !streamBlocked,
    refetchInterval: query => {
      if (isAccessDeniedError(query.state.error)) return false;
      const queryStreamInfo =
        query.state.data && 'streamInfo' in query.state.data
          ? query.state.data.streamInfo
          : undefined;
      const queryStreamSource = queryStreamInfo ?? initialStreamInfo;
      const queryBehavior = queryStreamSource
        ? getCodeReviewDisplayBehavior(queryStreamSource)
        : null;
      if (queryBehavior?.shouldPollMessages ?? false) {
        return getCodeReviewTranscriptPollInterval(idleTranscriptPollsRef.current);
      }
      return (queryBehavior?.isTerminal ?? false) && Date.now() < reconcileUntilRef.current
        ? CODE_REVIEW_TRANSCRIPT_POLL_BASE_INTERVAL_MS
        : false;
    },
    retry: (failureCount, error) => isRetryableQueryError(error) && failureCount < 3,
  });

  useEffect(() => {
    if (!streamBlockedRef.current) return;
    if (flushTimerRef.current !== null) {
      clearTimeout(flushTimerRef.current);
      flushTimerRef.current = null;
    }
    eventBufferRef.current = null;
    wsManagerRef.current?.disconnect();
    wsManagerRef.current = null;
    cancelReviewQueries();
  });

  const sessionStreamInfo =
    sessionMessages && 'streamInfo' in sessionMessages ? sessionMessages.streamInfo : undefined;
  const selectedStreamInfo = sessionStreamInfo ?? initialStreamInfo;
  const cloudAgentSessionId = selectedStreamInfo?.cloudAgentSessionId ?? null;
  const organizationId = selectedStreamInfo?.organizationId;
  const reviewStatus = selectedStreamInfo?.status;
  const displayBehavior = selectedStreamInfo
    ? getCodeReviewDisplayBehavior(selectedStreamInfo)
    : null;
  const isHistoricalReview = displayBehavior?.isHistorical ?? false;
  const isComplete = displayBehavior?.isTerminal ?? false;
  const shouldLoadMessages = displayBehavior?.shouldLoadMessages ?? false;
  const sessionMessagesAccessDenied = isAccessDeniedError(sessionMessagesError);
  const accessDeniedNow = accessDeniedBeforeSession || sessionMessagesAccessDenied;
  const useWebSocket =
    !!displayBehavior &&
    !shouldLoadMessages &&
    isSelectedLatestAttempt &&
    !accessDeniedNow &&
    !streamBlocked;
  const reportedStatus =
    streamBlocked || accessDeniedNow
      ? undefined
      : isSelectedLatestAttempt
        ? reviewStatus
        : latestStreamInfo?.success
          ? latestStreamInfo.status
          : undefined;

  useEffect(() => {
    if (!reportedStatus) return;
    const previousStatus = previousStatusRef.current;
    previousStatusRef.current = reportedStatus;
    if (previousStatus === reportedStatus) return;
    onStatusChange?.(reportedStatus);
    if (previousStatus !== null && isTerminalReviewStatus(reportedStatus)) {
      onComplete?.();
    }
  }, [reportedStatus, onComplete, onStatusChange]);

  useEffect(() => {
    if (sessionRetiredRef.current || streamBlocked) return;
    if (sessionMessages?.success && sessionMessages.entries.length > 0) {
      retainedTranscriptRef.current = {
        reviewId,
        attemptId: effectiveAttemptId,
        entries: sessionMessages.entries,
        viewerId,
        viewerGeneration: viewerGenerationRef.current,
      };
    }
  }, [reviewId, effectiveAttemptId, sessionMessages, streamBlocked, viewerId]);

  const getTicket = useCallback(
    async (
      sessionId: string,
      signal?: AbortSignal
    ): Promise<{ ticket: string; expiresAt: number }> => {
      return fetchStreamTicket(sessionId, organizationId, signal ? { signal } : undefined);
    },
    [organizationId]
  );

  const handleEvent = useCallback(
    (event: CloudAgentEvent) => {
      if (sessionRetiredRef.current || streamBlockedRef.current) return;
      setWsError(null);
      const displayEvent = toCodeReviewDisplayEvent(event);
      if (displayEvent) {
        const buffer = eventBufferRef.current ?? createCodeReviewEventBuffer();
        eventBufferRef.current = buffer;
        buffer.append(displayEvent);
        if (flushTimerRef.current === null) {
          const flushViewerGeneration = viewerGenerationRef.current;
          const flushViewerId = viewerIdRef.current;
          flushTimerRef.current = setTimeout(() => {
            flushTimerRef.current = null;
            if (eventBufferRef.current !== buffer) return;
            if (
              sessionRetiredRef.current ||
              streamBlockedRef.current ||
              flushViewerGeneration !== viewerGenerationRef.current
            ) {
              return;
            }
            setEvents({
              reviewId,
              attemptId: effectiveAttemptId,
              entries: buffer.snapshot(),
              viewerId: flushViewerId,
              viewerGeneration: flushViewerGeneration,
            });
          }, 0);
        }
      }
      if (event.streamEventType === 'complete' || event.streamEventType === 'interrupted') {
        awaitingTerminalStatusRef.current = true;
        void refetchStreamInfo();
      }
    },
    [reviewId, effectiveAttemptId, refetchStreamInfo]
  );

  const handleWsError = useCallback((error: StreamError) => {
    if (sessionRetiredRef.current) return;
    setWsError(`${error.code}: ${error.message}`);
  }, []);

  useEffect(() => {
    if (!useWebSocket || !cloudAgentSessionId || streamBlocked) return;
    if (!CLOUD_AGENT_NEXT_WS_URL) {
      setWsError('Live stream is unavailable.');
      return;
    }

    let cancelled = false;
    const abortController = new AbortController();
    const connectionViewerGeneration = viewerGenerationRef.current;
    setWsError(null);

    async function connect() {
      if (
        cancelled ||
        !cloudAgentSessionId ||
        sessionRetiredRef.current ||
        connectionViewerGeneration !== viewerGenerationRef.current
      ) {
        return;
      }
      try {
        const result = await getTicket(cloudAgentSessionId, abortController.signal);
        if (
          cancelled ||
          sessionRetiredRef.current ||
          connectionViewerGeneration !== viewerGenerationRef.current
        ) {
          return;
        }

        const url = new URL('/stream', CLOUD_AGENT_NEXT_WS_URL);
        url.searchParams.set('cloudAgentSessionId', cloudAgentSessionId);

        const manager = createWebSocketManager({
          url: url.toString(),
          ticket: result.ticket,
          onEvent: event => {
            if (
              !cancelled &&
              !sessionRetiredRef.current &&
              connectionViewerGeneration === viewerGenerationRef.current
            ) {
              handleEvent(event);
            }
          },
          onError: error => {
            if (
              !cancelled &&
              !sessionRetiredRef.current &&
              connectionViewerGeneration === viewerGenerationRef.current
            ) {
              handleWsError(error);
            }
          },
          onStateChange: state => {
            if (
              !cancelled &&
              !sessionRetiredRef.current &&
              connectionViewerGeneration === viewerGenerationRef.current
            ) {
              setConnectionState(state);
            }
          },
          onRefreshTicket: async () => {
            const refreshed = await getTicket(cloudAgentSessionId, abortController.signal);
            if (
              cancelled ||
              sessionRetiredRef.current ||
              connectionViewerGeneration !== viewerGenerationRef.current
            ) {
              throw new Error('Review stream disconnected');
            }
            return refreshed.ticket;
          },
        });

        wsManagerRef.current = manager;
        manager.connect();
      } catch (err) {
        if (
          !cancelled &&
          !sessionRetiredRef.current &&
          connectionViewerGeneration === viewerGenerationRef.current
        ) {
          setWsError(err instanceof Error ? err.message : 'Failed to connect');
        }
      }
    }

    void connect();

    return () => {
      cancelled = true;
      abortController.abort();
      wsManagerRef.current?.disconnect();
      wsManagerRef.current = null;
    };
  }, [
    reviewId,
    effectiveAttemptId,
    useWebSocket,
    cloudAgentSessionId,
    getTicket,
    handleEvent,
    handleWsError,
    streamBlocked,
  ]);

  const isTrackingLiveReview =
    (displayBehavior?.shouldPollStatus ?? false) || (displayBehavior?.shouldPollMessages ?? false);

  useEffect(() => {
    if (isTrackingLiveReview) {
      wasRunningRef.current = true;
    } else if (isComplete && wasRunningRef.current && !accessDeniedNow) {
      wasRunningRef.current = false;
      reconcileUntilRef.current = Date.now() + 10_000;
      void refetchSessionMessages();
    }
  }, [
    reviewId,
    effectiveAttemptId,
    isTrackingLiveReview,
    isComplete,
    accessDeniedNow,
    refetchSessionMessages,
  ]);

  useEffect(() => {
    if (streamBlocked && accessDenied) {
      setAccessDenied(false);
    }
  }, [streamBlocked, accessDenied]);

  useEffect(() => {
    if (streamBlocked) return;
    if (streamInfoAccessDenied || sessionMessagesAccessDenied) {
      setAccessDenied(true);
      retainedTranscriptRef.current = null;
    }
  }, [streamBlocked, streamInfoAccessDenied, sessionMessagesAccessDenied]);

  const sessionEnded = sessionRetired || sessionRetiredRef.current;
  const currentViewerGeneration = viewerGenerationRef.current;
  const retainedTranscript = streamBlocked || sessionEnded ? null : retainedTranscriptRef.current;
  const retainedMatchesIdentity =
    retainedTranscript !== null &&
    retainedTranscript.reviewId === reviewId &&
    retainedTranscript.attemptId === effectiveAttemptId &&
    retainedTranscript.viewerId === viewerId &&
    retainedTranscript.viewerGeneration === currentViewerGeneration;
  const persistedEvents =
    !streamBlocked &&
    !sessionEnded &&
    shouldLoadMessages &&
    sessionMessages?.success &&
    sessionMessages.entries.length > 0
      ? sessionMessages.entries
      : null;
  const liveEvents =
    !streamBlocked &&
    !sessionEnded &&
    events.reviewId === reviewId &&
    events.attemptId === effectiveAttemptId &&
    (events.viewerId === null || events.viewerId === viewerId) &&
    events.viewerGeneration === currentViewerGeneration
      ? events.entries
      : [];
  const displayEvents: DisplayEvent[] =
    accessDeniedNow || streamBlocked || sessionEnded
      ? []
      : (persistedEvents ??
        (retainedMatchesIdentity && retainedTranscript ? retainedTranscript.entries : liveEvents));
  const displayError = streamBlocked
    ? null
    : (streamInfoError?.message ??
      (streamInfo && !streamInfo.success ? streamInfo.error : null) ??
      (shouldLoadMessages || sessionMessagesAccessDenied
        ? (sessionMessagesError?.message ??
          (sessionMessages && !sessionMessages.success ? sessionMessages.error : null))
        : (wsError ?? (connectionState.status === 'error' ? connectionState.error : null))));
  const showLiveIndicator =
    !displayError && displayEvents.length > 0 && !isComplete && !isHistoricalReview;
  const liveIndicatorHeight = showLiveIndicator ? 28 : 0;
  const identityKey = `${reviewId}:${effectiveAttemptId ?? ''}`;
  syncTranscriptHeightIndex(
    heightIndex,
    heightCacheRef.current,
    heightSyncRef,
    identityKey,
    displayEvents
  );
  const layout = useMemo(
    () => heightIndex.computeLayout(scrollTop, viewportHeight, TRANSCRIPT_OVERSCAN_ROWS),
    [heightIndex, displayEvents, scrollTop, viewportHeight, layoutVersion]
  );
  const visibleRows = useMemo(() => {
    const rows: Array<{ index: number; event: DisplayEvent; top: number }> = [];
    let top = heightIndex.getOffset(layout.start);
    for (let index = layout.start; index < layout.end; index += 1) {
      const event = displayEvents[index];
      if (!event) continue;
      rows.push({ index, event, top });
      top += heightIndex.getHeight(index);
    }
    return rows;
  }, [displayEvents, heightIndex, layout.start, layout.end, layoutVersion]);

  const normalizedSearchQuery = searchQuery.trim().toLowerCase();
  const searchMatches = useMemo(() => {
    if (!normalizedSearchQuery) return [];
    const matches: number[] = [];
    for (let index = 0; index < displayEvents.length; index += 1) {
      const event = displayEvents[index];
      if (event && eventMatchesSearch(event, normalizedSearchQuery)) matches.push(index);
    }
    return matches;
  }, [displayEvents, normalizedSearchQuery]);
  const boundedSearchCursor =
    searchMatches.length === 0 ? 0 : Math.min(searchMatchCursor, searchMatches.length - 1);
  const selectedSearchRow =
    searchMatches.length > 0 ? searchMatches[boundedSearchCursor] : undefined;

  useEffect(() => {
    setSearchMatchCursor(0);
  }, [normalizedSearchQuery]);

  useEffect(() => {
    setSearchMatchCursor(previous =>
      searchMatches.length === 0 ? 0 : Math.min(previous, searchMatches.length - 1)
    );
  }, [searchMatches.length]);

  useEffect(() => {
    if (!normalizedSearchQuery || selectedSearchRow === undefined) {
      lastSearchScrollKeyRef.current = null;
      return;
    }
    const element = scrollRef.current;
    if (!element) return;
    const scrollKey = `${normalizedSearchQuery}:${selectedSearchRow}:${searchNavigationNonce}`;
    if (lastSearchScrollKeyRef.current === scrollKey) return;
    lastSearchScrollKeyRef.current = scrollKey;
    const totalContentHeight = layout.totalHeight + liveIndicatorHeight;
    const maxScrollTop = getTranscriptMaxScrollTop(element, totalContentHeight, viewportHeight);
    const nextScrollTop = Math.min(heightIndex.getOffset(selectedSearchRow), maxScrollTop);
    element.scrollTop = nextScrollTop;
    setScrollTop(previous => (Math.abs(previous - nextScrollTop) < 0.5 ? previous : nextScrollTop));
    setAutoScroll(false);
  }, [
    normalizedSearchQuery,
    selectedSearchRow,
    searchNavigationNonce,
    heightIndex,
    layout.totalHeight,
    liveIndicatorHeight,
    viewportHeight,
  ]);

  const isLoadingCard = (streamBlocked || !streamInfo?.success) && !displayError;
  const accessDeniedCard =
    !!displayError &&
    (accessDeniedNow ||
      isAccessDeniedError(streamInfoError) ||
      isAccessDeniedError(sessionMessagesError));
  const logVisible = !streamBlocked && !sessionEnded && !isLoadingCard && !accessDeniedCard;

  useEffect(() => {
    if (!logVisible) return;
    const element = scrollRef.current;
    if (!element) return;
    const updateViewport = () => {
      const height = element.clientHeight;
      if (height > 0) {
        setViewportHeight(previous => (Math.abs(previous - height) < 0.5 ? previous : height));
      }
    };
    updateViewport();
    if (typeof window !== 'undefined') {
      window.addEventListener('resize', updateViewport);
    }
    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(updateViewport);
      observer.observe(element);
      return () => {
        observer.disconnect();
        if (typeof window !== 'undefined') window.removeEventListener('resize', updateViewport);
      };
    }
    return () => {
      if (typeof window !== 'undefined') window.removeEventListener('resize', updateViewport);
    };
  }, [logVisible]);

  useEffect(() => {
    if (!logVisible) return;
    const container = scrollRef.current;
    if (!container) return;
    const measure = (elements: Iterable<Element>) => {
      const now = Date.now();
      let changed = false;
      for (const element of elements) {
        const indexAttribute = element.getAttribute('data-transcript-index');
        if (indexAttribute === null) continue;
        const rowIndex = Number(indexAttribute);
        if (!Number.isInteger(rowIndex) || rowIndex < 0 || rowIndex >= displayEvents.length) {
          continue;
        }
        const event = displayEvents[rowIndex];
        if (!event) continue;
        const height = readElementHeight(element);
        if (height === null) continue;
        const strideHeight = Math.max(24, Math.round((height + TRANSCRIPT_ROW_GAP) * 100) / 100);
        recordMeasuredRowHeight(heightCacheRef.current, event, rowIndex, strideHeight, now);
        if (heightIndex.setHeight(rowIndex, strideHeight)) changed = true;
      }
      if (changed) setLayoutVersion(version => version + 1);
    };
    const rowElements = Array.from(container.querySelectorAll('[data-transcript-row]'));
    measure(rowElements);
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(entries => {
      measure(entries.map(entry => entry.target));
    });
    for (const row of rowElements) observer.observe(row);
    return () => observer.disconnect();
  }, [logVisible, displayEvents, layout.start, layout.end, heightIndex]);

  useEffect(() => {
    if (!autoScroll || !logVisible) return;
    const element = scrollRef.current;
    if (!element) return;
    const totalContentHeight = layout.totalHeight + liveIndicatorHeight;
    const maxScrollTop = getTranscriptMaxScrollTop(element, totalContentHeight, viewportHeight);
    element.scrollTop = maxScrollTop;
    setScrollTop(previous => (Math.abs(previous - maxScrollTop) < 0.5 ? previous : maxScrollTop));
  }, [autoScroll, logVisible, layout.totalHeight, liveIndicatorHeight, viewportHeight]);

  const handleScroll = useCallback(
    (element: HTMLDivElement) => {
      const nextScrollTop = element.scrollTop;
      setScrollTop(nextScrollTop);
      const totalContentHeight = layout.totalHeight + liveIndicatorHeight;
      const maxScrollTop = getTranscriptMaxScrollTop(element, totalContentHeight, viewportHeight);
      const isAtBottom = nextScrollTop >= maxScrollTop - 1;
      setAutoScroll(previous => (previous === isAtBottom ? previous : isAtBottom));
    },
    [layout.totalHeight, liveIndicatorHeight, viewportHeight]
  );

  const handleCopyTranscript = useCallback(async () => {
    const text = formatTranscriptForCopy(displayEvents);
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else if (typeof document !== 'undefined') {
        const textarea = document.createElement('textarea');
        textarea.value = text;
        textarea.setAttribute('readonly', '');
        textarea.style.position = 'fixed';
        textarea.style.opacity = '0';
        document.body.appendChild(textarea);
        textarea.select();
        document.execCommand?.('copy');
        document.body.removeChild(textarea);
      }
      setCopyStatus('copied');
    } catch {
      setCopyStatus('failed');
    }
    if (copyResetTimerRef.current !== null) clearTimeout(copyResetTimerRef.current);
    copyResetTimerRef.current = setTimeout(() => {
      copyResetTimerRef.current = null;
      setCopyStatus('idle');
    }, 1500);
  }, [displayEvents]);

  const moveSearchMatch = useCallback(
    (delta: number) => {
      if (searchMatches.length === 0) return;
      setSearchMatchCursor(
        (boundedSearchCursor + delta + searchMatches.length) % searchMatches.length
      );
      setSearchNavigationNonce(previous => previous + 1);
    },
    [boundedSearchCursor, searchMatches.length]
  );

  if (sessionEnded) {
    return (
      <Card className="border-l-4 border-l-slate-500">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <AlertCircle className="h-4 w-4" />
            Session ended
          </CardTitle>
        </CardHeader>
        <CardContent className="pt-0">
          <p className="text-muted-foreground text-sm">
            Sign in again to view this review transcript.
          </p>
        </CardContent>
      </Card>
    );
  }

  if (isLoadingCard) {
    return (
      <Card className="border-l-4 border-l-blue-500">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <Loader2 className="h-4 w-4 animate-spin" />
            Loading...
          </CardTitle>
        </CardHeader>
      </Card>
    );
  }

  if (accessDeniedCard) {
    return (
      <Card className="border-l-4 border-l-red-500">
        <CardHeader className="pb-3">
          <div className="flex items-center gap-2">
            <XCircle className="h-4 w-4 text-red-500" />
            <CardTitle className="text-sm font-medium text-red-500">Stream error</CardTitle>
          </div>
        </CardHeader>
        <CardContent className="pt-0">
          <div role="alert" className="rounded-md bg-slate-950 p-4 font-mono text-xs text-red-400">
            {displayError}
          </div>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card className="border-l-4 border-l-blue-500">
      <CardHeader className="pb-3">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Terminal className="h-4 w-4" />
            <CardTitle className="shrink-0 text-sm font-medium">
              {isHistoricalReview || isComplete ? 'Session Log' : 'Code Review Progress'}
            </CardTitle>
            {cloudAgentSessionId && (
              <span
                title={cloudAgentSessionId}
                className="bg-muted text-muted-foreground min-w-0 rounded px-2 py-0.5 font-mono text-xs font-normal break-all"
              >
                {cloudAgentSessionId}
              </span>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2 sm:justify-end">
            {orderedAttempts.length > 1 && effectiveAttemptId && (
              <div className="flex items-center gap-2">
                <span className="sr-only">Select session attempt</span>
                <Select value={effectiveAttemptId} onValueChange={updateAttemptParam}>
                  <SelectTrigger size="sm" className="h-8 w-full min-w-56 sm:w-64">
                    <SelectValue placeholder="Select attempt" />
                  </SelectTrigger>
                  <SelectContent>
                    {orderedAttempts.map(attempt => (
                      <SelectItem key={attempt.id} value={attempt.id}>
                        {formatAttemptLabel(attempt)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}
            {isHistoricalReview && !isComplete ? (
              <Badge variant="secondary" className="gap-1.5" role="status" aria-live="polite">
                <AlertCircle className="h-3 w-3" />
                Historical
              </Badge>
            ) : isComplete ? (
              reviewStatus === 'failed' ? (
                <Badge variant="destructive" className="gap-1.5" role="status" aria-live="polite">
                  <XCircle className="h-3 w-3" />
                  Failed
                </Badge>
              ) : reviewStatus === 'cancelled' ? (
                <Badge variant="secondary" className="gap-1.5" role="status" aria-live="polite">
                  <XCircle className="h-3 w-3" />
                  Cancelled
                </Badge>
              ) : reviewStatus === 'interrupted' ? (
                <Badge variant="secondary" className="gap-1.5" role="status" aria-live="polite">
                  <AlertCircle className="h-3 w-3" />
                  Interrupted
                </Badge>
              ) : (
                <Badge
                  variant="default"
                  className="gap-1.5 bg-emerald-500 hover:bg-emerald-600"
                  role="status"
                  aria-live="polite"
                >
                  <CheckCircle2 className="h-3 w-3" />
                  Complete
                </Badge>
              )
            ) : (
              <Badge variant="secondary" className="gap-1.5" role="status" aria-live="polite">
                <Loader2 className="h-3 w-3 animate-spin" />
                {useWebSocket
                  ? connectionState.status === 'connecting' ||
                    connectionState.status === 'reconnecting'
                    ? 'Connecting...'
                    : 'Running'
                  : 'Running'}
              </Badge>
            )}
          </div>
        </div>
      </CardHeader>
      <CardContent className="pt-0">
        {!displayError && displayEvents.length > 0 ? (
          <div className="mb-2 flex flex-wrap items-center gap-2">
            <label className="sr-only" htmlFor={`transcript-search-${reviewId}`}>
              Search transcript
            </label>
            <input
              id={`transcript-search-${reviewId}`}
              type="search"
              value={searchQuery}
              onInput={event => setSearchQuery(event.currentTarget.value)}
              onKeyDown={event => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  moveSearchMatch(event.shiftKey ? -1 : 1);
                }
              }}
              placeholder="Search transcript"
              aria-label="Search transcript"
              className="bg-background text-foreground placeholder:text-muted-foreground h-7 min-w-40 flex-1 rounded border border-slate-700 px-2 font-mono text-xs sm:max-w-64"
            />
            {normalizedSearchQuery && (
              <div className="flex items-center gap-1 font-mono text-xs text-slate-400">
                <span role="status" aria-live="polite">
                  {searchMatches.length === 0
                    ? 'No matches'
                    : `${boundedSearchCursor + 1} of ${searchMatches.length}`}
                </span>
                <button
                  type="button"
                  aria-label="Previous match"
                  disabled={searchMatches.length === 0}
                  onClick={() => moveSearchMatch(-1)}
                  className="rounded border border-slate-700 px-1.5 py-0.5 text-slate-300 hover:bg-slate-800 disabled:opacity-40"
                >
                  Previous
                </button>
                <button
                  type="button"
                  aria-label="Next match"
                  disabled={searchMatches.length === 0}
                  onClick={() => moveSearchMatch(1)}
                  className="rounded border border-slate-700 px-1.5 py-0.5 text-slate-300 hover:bg-slate-800 disabled:opacity-40"
                >
                  Next
                </button>
              </div>
            )}
            <button
              type="button"
              onClick={() => void handleCopyTranscript()}
              className="rounded border border-slate-700 px-2 py-0.5 font-mono text-xs text-slate-300 hover:bg-slate-800"
            >
              Copy transcript
            </button>
            <span role="status" aria-live="polite" className="font-mono text-xs text-slate-400">
              {copyStatus === 'copied' ? 'Copied' : copyStatus === 'failed' ? 'Copy failed' : ''}
            </span>
          </div>
        ) : null}
        <div
          ref={scrollRef}
          role="log"
          aria-live="polite"
          className="max-h-[500px] overflow-y-auto rounded-md bg-slate-950 p-4 font-mono text-xs dark:bg-slate-950"
          onScroll={event => handleScroll(event.currentTarget)}
        >
          {displayError ? (
            <div role="alert" className="text-red-400">
              {displayError}
            </div>
          ) : displayEvents.length === 0 && !isHistoricalReview && !isComplete ? (
            <div className="flex items-center gap-2 text-slate-400">
              <Loader2 className="h-4 w-4 animate-spin" />
              <span>Waiting for events...</span>
            </div>
          ) : displayEvents.length === 0 ? (
            <div className="text-slate-500">
              {isLoadingMessages ? (
                <div className="flex items-center gap-2">
                  <Loader2 className="h-4 w-4 animate-spin" />
                  <span>Loading session log...</span>
                </div>
              ) : (
                <span>No session logs available.</span>
              )}
            </div>
          ) : (
            <>
              <div className="relative" style={{ height: layout.totalHeight }}>
                {visibleRows.map(row => (
                  <div
                    key={row.event.key ?? row.index}
                    data-transcript-row=""
                    data-transcript-index={row.index}
                    className="absolute right-0 left-0"
                    style={{ top: row.top }}
                  >
                    <TranscriptRow event={row.event} />
                  </div>
                ))}
              </div>
              {!isComplete && !isHistoricalReview && (
                <div className="mt-1 flex items-center gap-2 px-2 py-1 text-slate-500">
                  <div className="h-1.5 w-1.5 animate-pulse rounded-full bg-blue-500" />
                  <span>Live</span>
                </div>
              )}
            </>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
