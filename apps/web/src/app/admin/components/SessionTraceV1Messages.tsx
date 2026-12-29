'use client';

import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { UIEvent } from 'react';
import { MessageBubble } from '@/components/cloud-agent/MessageBubble';
import { MessageErrorBoundary } from '@/components/cloud-agent-next/MessageErrorBoundary';
import type { Message } from '@/components/cloud-agent/types';
import {
  V1TraceRowHeightCache,
  buildV1TraceRowOffsets,
  computeV1TraceMessageWindowFromOffsets,
  findV1TraceRowIndexAtOffset,
  V1_TRACE_VIEWPORT_HEIGHT,
} from './SessionTraceV1MessagesWindow';

export {
  computeV1TraceMessageWindow,
  V1_TRACE_OVERSCAN,
  V1_TRACE_ROW_STRIDE,
  V1_TRACE_VIEWPORT_HEIGHT,
} from './SessionTraceV1MessagesWindow';
export type { V1TraceMessageWindow } from './SessionTraceV1MessagesWindow';

export type SessionTraceV1Message = Message & {
  say?: string;
  ask?: string;
  metadata?: Record<string, unknown>;
  partial?: boolean;
};

function getMessageKey(message: SessionTraceV1Message, index: number): string {
  return `${message.role}-${message.timestamp}-${index}`;
}

type RegisterRow = (key: string, node: HTMLDivElement | null) => void;

function measureMountedRowHeight(node: HTMLDivElement): number | undefined {
  if (typeof node.getBoundingClientRect !== 'function') return undefined;
  const rect = node.getBoundingClientRect();
  return rect && Number.isFinite(rect.height) && rect.height > 0 ? rect.height : undefined;
}

const SessionTraceV1MessageRow = memo(function SessionTraceV1MessageRow({
  message,
  index,
  rowKey,
  registerRow,
}: {
  message: SessionTraceV1Message;
  index: number;
  rowKey: string;
  registerRow: RegisterRow;
}) {
  const setRowRef = useCallback(
    (node: HTMLDivElement | null) => {
      registerRow(rowKey, node);
    },
    [registerRow, rowKey]
  );

  return (
    <div ref={setRowRef} data-testid="v1-trace-row">
      <MessageErrorBoundary key={getMessageKey(message, index)}>
        <MessageBubble message={message} isStreaming={false} />
      </MessageErrorBoundary>
    </div>
  );
});

export const SessionTraceV1Messages = memo(function SessionTraceV1Messages({
  messages,
}: {
  messages: SessionTraceV1Message[];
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

  const offsets = useMemo(
    () =>
      buildV1TraceRowOffsets(messages.length, index => {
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
      }),
    // heightVersion invalidates the offsets whenever a row measurement changes.
    [heightCache, heightVersion, messages]
  );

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

  const handleScroll = (event: UIEvent<HTMLDivElement>) => {
    setScrollTop(event.currentTarget.scrollTop);
  };

  return (
    <div
      ref={scrollContainerRef}
      data-testid="v1-trace-messages-viewport"
      className="overflow-y-auto"
      style={{ height: V1_TRACE_VIEWPORT_HEIGHT, overflowAnchor: 'none' }}
      onScroll={handleScroll}
    >
      <div>
        <div aria-hidden="true" data-testid="v1-trace-top-spacer" style={{ height: topOffset }} />
        {messages.slice(start, end).map((message, offset) => {
          const index = start + offset;
          const rowKey = getMessageKey(message, index);
          return (
            <SessionTraceV1MessageRow
              key={rowKey}
              message={message}
              index={index}
              rowKey={rowKey}
              registerRow={registerRow}
            />
          );
        })}
        <div
          aria-hidden="true"
          data-testid="v1-trace-bottom-spacer"
          style={{ height: bottomOffset }}
        />
      </div>
    </div>
  );
});

Object.defineProperty(SessionTraceV1Messages, 'name', {
  value: 'SessionTraceV1Messages',
});
