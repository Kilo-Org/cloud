'use client';

import {
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { UIEvent } from 'react';
import { CloudReadOnlyThread } from '@/components/cloud-agent-next/assistant-ui/CloudThread';
import { CloudMessage } from '@/components/cloud-agent-next/assistant-ui/CloudMessage';
import { useCloudMessagePresentation } from '@/components/cloud-agent-next/assistant-ui/cloud-presentation-context';
import { MessageErrorBoundary } from '@/components/cloud-agent-next/MessageErrorBoundary';
import type { StoredMessage } from '@/components/cloud-agent-next/types';
import {
  V1TraceRowHeightCache,
  buildV1TraceRowOffsets,
  computeV1TraceMessageWindowFromOffsets,
  findV1TraceRowIndexAtOffset,
  V1_TRACE_VIEWPORT_HEIGHT,
} from './SessionTraceV1MessagesWindow';

export type GetMessageModelLabel = (message: StoredMessage) => string | null;

type RegisterRow = (key: string, node: HTMLDivElement | null) => void;
type GetRowKey = (message: StoredMessage) => string | undefined;
type GetIsLastMessage = (message: StoredMessage) => boolean;

type V2TraceRowContextValue = {
  getModelLabel: GetMessageModelLabel;
  registerRow: RegisterRow;
  getRowKey: GetRowKey;
  getIsLastMessage: GetIsLastMessage;
};

const V2TraceRowContext = createContext<V2TraceRowContextValue | null>(null);

function useV2TraceRowContext(): V2TraceRowContextValue {
  const context = useContext(V2TraceRowContext);
  if (!context) throw new Error('V2 trace row requires row context');
  return context;
}

function getMessageKey(message: StoredMessage, index: number): string {
  const id = message?.info?.id;
  return `${typeof id === 'string' && id ? id : 'message'}-${index}`;
}

function measureMountedRowHeight(node: HTMLDivElement): number | undefined {
  if (typeof node.getBoundingClientRect !== 'function') return undefined;
  const rect = node.getBoundingClientRect();
  return rect && Number.isFinite(rect.height) && rect.height > 0 ? rect.height : undefined;
}

const V2TraceMessage = memo(function V2TraceMessage() {
  const presentation = useCloudMessagePresentation();
  const message = presentation.sources[0];
  const { getModelLabel, registerRow, getRowKey, getIsLastMessage } = useV2TraceRowContext();
  const rowKey = message ? getRowKey(message) : undefined;
  const isLastMessage = message ? getIsLastMessage(message) : false;
  const setRowRef = useCallback(
    (node: HTMLDivElement | null) => {
      if (rowKey) registerRow(rowKey, node);
    },
    [registerRow, rowKey]
  );
  const model = message?.info?.role === 'user' ? getModelLabel(message) : null;

  return (
    <div
      ref={setRowRef}
      data-testid="v2-trace-row"
      className={isLastMessage ? 'space-y-1' : 'space-y-1 pb-2'}
    >
      <MessageErrorBoundary>
        {model && (
          <div className="text-muted-foreground flex items-center gap-2 px-3 text-xs">
            <span className="font-medium">Model:</span>
            <code className="bg-muted rounded px-1 py-0.5 font-mono">{model}</code>
          </div>
        )}
        <CloudMessage />
      </MessageErrorBoundary>
    </div>
  );
});

export const SessionTraceV2Messages = memo(function SessionTraceV2Messages({
  messages,
  getModelLabel,
}: {
  messages: StoredMessage[];
  getModelLabel: GetMessageModelLabel;
}) {
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(V1_TRACE_VIEWPORT_HEIGHT);
  const [heightVersion, setHeightVersion] = useState(0);
  const scrollContainerRef = useRef<HTMLDivElement>(null);

  const heightCacheRef = useRef<V1TraceRowHeightCache | null>(null);
  if (!heightCacheRef.current) {
    heightCacheRef.current = new V1TraceRowHeightCache();
  }
  const heightCache = heightCacheRef.current;

  const rowNodesRef = useRef(new Map<string, HTMLDivElement>());
  const nodeKeysRef = useRef(new Map<HTMLDivElement, string>());
  const resizeObserverRef = useRef<ResizeObserver | null>(null);

  const registerRow = useCallback<RegisterRow>((key, node) => {
    const previous = rowNodesRef.current.get(key);
    if (previous && previous !== node) {
      nodeKeysRef.current.delete(previous);
      rowNodesRef.current.delete(key);
      resizeObserverRef.current?.unobserve(previous);
    }
    if (!node) return;

    rowNodesRef.current.set(key, node);
    nodeKeysRef.current.set(node, key);
    resizeObserverRef.current?.observe(node);
  }, []);

  useEffect(() => {
    if (typeof ResizeObserver !== 'undefined') return;
    let changed = false;
    for (const [key, node] of rowNodesRef.current) {
      const height = measureMountedRowHeight(node);
      if (height !== undefined && heightCache.set(key, height)) {
        changed = true;
      }
    }
    if (changed) setHeightVersion(version => version + 1);
  });

  useEffect(() => {
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(entries => {
      let changed = false;
      for (const entry of entries) {
        const key = nodeKeysRef.current.get(entry.target as HTMLDivElement);
        if (!key) continue;
        const borderBoxSize = entry.borderBoxSize as unknown as
          | readonly ResizeObserverSize[]
          | ResizeObserverSize
          | undefined;
        const borderBoxHeight = Array.isArray(borderBoxSize)
          ? borderBoxSize[0]?.blockSize
          : (borderBoxSize as ResizeObserverSize | undefined)?.blockSize;
        const height = borderBoxHeight ?? entry.contentRect?.height;
        if (
          typeof height === 'number' &&
          Number.isFinite(height) &&
          height > 0 &&
          heightCache.set(key, height)
        ) {
          changed = true;
        }
      }
      if (changed) setHeightVersion(version => version + 1);
    });
    resizeObserverRef.current = observer;
    for (const node of rowNodesRef.current.values()) {
      observer.observe(node);
    }
    return () => {
      observer.disconnect();
      if (resizeObserverRef.current === observer) {
        resizeObserverRef.current = null;
      }
    };
  }, [heightCache, messages]);

  useLayoutEffect(() => {
    if (heightCache.size > 0) {
      heightCache.clear();
      setHeightVersion(version => version + 1);
    }
    setScrollTop(0);
    const container = scrollContainerRef.current;
    if (!container) return;
    container.scrollTop = 0;
    if (container.clientHeight > 0) {
      setViewportHeight(container.clientHeight);
    }
  }, [heightCache, messages]);

  // heightVersion invalidates the offsets whenever a row measurement changes.
  const offsets = useMemo(() => {
    if (heightCache.size === 0 && rowNodesRef.current.size === 0) {
      return buildV1TraceRowOffsets(messages.length, () => undefined);
    }
    return buildV1TraceRowOffsets(messages.length, index => {
      const message = messages[index];
      if (!message) return undefined;
      const key = getMessageKey(message, index);
      const cached = heightCache.get(key);
      if (cached !== undefined) return cached;
      // An expired entry for a still-mounted row would otherwise fall back to
      // the default stride while the row keeps rendering at its real height,
      // desynchronizing the spacers and scroll height. Re-measure it in place.
      const node = rowNodesRef.current.get(key);
      if (!node) return undefined;
      const measured = measureMountedRowHeight(node);
      if (measured === undefined) return undefined;
      heightCache.set(key, measured);
      return measured;
    });
  }, [heightCache, heightVersion, messages]);

  const previousLayoutRef = useRef({ messages, offsets });

  useLayoutEffect(() => {
    const previous = previousLayoutRef.current;
    previousLayoutRef.current = { messages, offsets };

    if (previous.messages !== messages) return;
    if (
      previous.offsets.length !== offsets.length ||
      previous.offsets.length <= 1 ||
      scrollTop <= 0
    ) {
      return;
    }

    const anchorIndex = findV1TraceRowIndexAtOffset(previous.offsets, scrollTop);
    const offsetWithinRow = scrollTop - (previous.offsets[anchorIndex] ?? 0);
    const nextScrollTop = (offsets[anchorIndex] ?? scrollTop) + offsetWithinRow;
    if (Math.abs(nextScrollTop - scrollTop) <= 0.5) return;

    const container = scrollContainerRef.current;
    if (container) container.scrollTop = nextScrollTop;
    setScrollTop(nextScrollTop);
  }, [messages, offsets, scrollTop]);

  const layout = computeV1TraceMessageWindowFromOffsets(offsets, scrollTop, viewportHeight);
  const { start, end, topOffset, bottomOffset } = layout;

  const windowMessages = useMemo(() => messages.slice(start, end), [messages, start, end]);
  const windowMessageGroups = useMemo(
    () => windowMessages.map(message => [message]),
    [windowMessages]
  );

  // Build keys only for the mounted window so indexing stays O(window) while
  // the ref-backed lookup keeps a stable function identity for retained rows.
  const rowKeyByMessageRef = useRef<Map<StoredMessage, string> | null>(null);
  const windowRowKeys = useMemo(() => {
    const map = new Map<StoredMessage, string>();
    for (let index = start; index < end; index += 1) {
      const message = messages[index];
      if (!message) continue;
      map.set(message, getMessageKey(message, index));
    }
    return map;
  }, [messages, start, end]);
  rowKeyByMessageRef.current = windowRowKeys;

  const getRowKey = useCallback<GetRowKey>(message => rowKeyByMessageRef.current?.get(message), []);

  const lastMessage = messages[messages.length - 1];
  const getIsLastMessage = useCallback<GetIsLastMessage>(
    message => message === lastMessage,
    [lastMessage]
  );

  const rowContextValue = useMemo<V2TraceRowContextValue>(
    () => ({
      getModelLabel,
      registerRow,
      getRowKey,
      getIsLastMessage,
    }),
    // `messages` must invalidate the context so retained rows re-run `getRowKey`
    // and re-register under their new index keys when the transcript changes.
    // Scroll-window shifts keep `messages` stable, so retained rows still bail.
    [getModelLabel, registerRow, getRowKey, getIsLastMessage, messages]
  );

  const thread = useMemo(
    () => (
      <CloudReadOnlyThread
        messages={windowMessages}
        messageGroups={windowMessageGroups}
        messageComponent={V2TraceMessage}
      />
    ),
    [windowMessages, windowMessageGroups]
  );

  const handleScroll = (event: UIEvent<HTMLDivElement>) => {
    setScrollTop(event.currentTarget.scrollTop);
  };

  return (
    <div
      ref={scrollContainerRef}
      data-testid="v2-trace-messages-viewport"
      className="overflow-y-auto"
      style={{ height: V1_TRACE_VIEWPORT_HEIGHT, overflowAnchor: 'none' }}
      onScroll={handleScroll}
    >
      {messages.length > 0 && (
        <div>
          <div aria-hidden="true" data-testid="v2-trace-top-spacer" style={{ height: topOffset }} />
          <V2TraceRowContext.Provider value={rowContextValue}>{thread}</V2TraceRowContext.Provider>
          <div
            aria-hidden="true"
            data-testid="v2-trace-bottom-spacer"
            style={{ height: bottomOffset }}
          />
        </div>
      )}
    </div>
  );
});

Object.defineProperty(SessionTraceV2Messages, 'name', {
  value: 'SessionTraceV2Messages',
});
