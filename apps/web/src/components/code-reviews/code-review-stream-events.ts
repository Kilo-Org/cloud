import { decodeCodeReviewStreamEvent } from '@kilocode/app-shared/code-review';
import type { CloudAgentEvent } from '@/lib/cloud-agent-next/event-types';

export type CodeReviewDisplayEvent = {
  timestamp: string;
  message: string;
  content?: string;
  eventType: string;
  key?: string;
};

const timestampFormatter = new Intl.DateTimeFormat('en-US', {
  hour12: false,
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});

export function formatCodeReviewTimestamp(timestamp: string): string {
  if (!timestamp) return '';
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return 'Invalid Date';
  return timestampFormatter.format(date);
}

export type CodeReviewEventBuffer = {
  readonly size: number;
  append: (next: CodeReviewDisplayEvent) => void;
  replaceWith: (entries: CodeReviewDisplayEvent[]) => void;
  clear: () => void;
  snapshot: () => CodeReviewDisplayEvent[];
};

export function createCodeReviewEventBuffer(
  initial: CodeReviewDisplayEvent[] = []
): CodeReviewEventBuffer {
  let entries = initial.slice();
  const indexByKey = new Map<string, number>();

  const rebuildIndex = () => {
    indexByKey.clear();
    for (let index = 0; index < entries.length; index += 1) {
      const key = entries[index].key;
      if (key && !indexByKey.has(key)) indexByKey.set(key, index);
    }
  };
  rebuildIndex();

  return {
    get size() {
      return entries.length;
    },
    append(next) {
      if (next.key) {
        const index = indexByKey.get(next.key);
        if (index !== undefined) {
          entries[index] = next;
          return;
        }
        indexByKey.set(next.key, entries.length);
      }
      entries.push(next);
    },
    replaceWith(nextEntries) {
      entries = nextEntries.slice();
      rebuildIndex();
    },
    clear() {
      entries = [];
      indexByKey.clear();
    },
    snapshot() {
      return entries.slice();
    },
  };
}

export function appendCodeReviewDisplayEvent(
  events: CodeReviewDisplayEvent[],
  next: CodeReviewDisplayEvent
): CodeReviewDisplayEvent[] {
  if (!next.key) return [...events, next];
  const index = events.findIndex(event => event.key === next.key);
  if (index < 0) return [...events, next];
  const updated = events.slice();
  updated[index] = next;
  return updated;
}

export function toCodeReviewDisplayEvent(event: CloudAgentEvent): CodeReviewDisplayEvent | null {
  const decoded = decodeCodeReviewStreamEvent(event);
  if (!decoded) return null;

  switch (decoded.kind) {
    case 'lifecycle': {
      const message =
        decoded.eventType === 'started'
          ? 'Execution started'
          : decoded.eventType === 'complete'
            ? 'Review completed'
            : 'Review interrupted';
      return { timestamp: decoded.timestamp, message, eventType: decoded.eventType };
    }
    case 'error':
      return {
        timestamp: decoded.timestamp,
        message: `Error: ${decoded.message ?? 'An error occurred'}`,
        eventType: 'error',
      };
    case 'status':
      return {
        timestamp: decoded.timestamp,
        message: `Status: ${decoded.status}`,
        eventType: 'status',
      };
    case 'tool':
      if (decoded.failed) {
        return {
          timestamp: decoded.timestamp,
          message: `Tool: ${decoded.toolName} — error`,
          content: decoded.detail,
          eventType: 'error',
          key: decoded.key,
        };
      }
      return {
        timestamp: decoded.timestamp,
        message: `Tool: ${decoded.toolName}`,
        content: decoded.detail,
        eventType: 'tool',
        key: decoded.key,
      };
    case 'text':
      return {
        timestamp: decoded.timestamp,
        message: decoded.text,
        eventType: 'text',
        key: decoded.key,
      };
    case 'session-status':
      if (decoded.status === 'idle') {
        return { timestamp: decoded.timestamp, message: 'Agent idle', eventType: 'status' };
      }
      if (decoded.status === 'busy') {
        return { timestamp: decoded.timestamp, message: 'Agent working...', eventType: 'status' };
      }
      return null;
    case 'session-error':
      return {
        timestamp: decoded.timestamp,
        message: `Session error: ${decoded.error ?? 'Unknown error'}`,
        eventType: 'error',
      };
  }
}
