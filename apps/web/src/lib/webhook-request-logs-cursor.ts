import type { SessionLogEntry } from '@/lib/code-reviews/session-log';
import type { CloudMessage } from '@/components/cloud-agent-next/legacy-session-types';
import type { StoredMessage } from '@/components/cloud-agent-next/types';
import type { WebhookProcessStatus } from '@kilocode/worker-utils/webhook-trigger-target';

export type WebhookRequestProcessStatus = WebhookProcessStatus;

export type WebhookRequestLogsTranscript =
  | { version: 'v2'; messages: StoredMessage[]; incompleteMessageCount?: number }
  | { version: 'v1'; messages: CloudMessage[] }
  | null;

export type WebhookRequestLogsDeltaFields = {
  incremental?: boolean;
  fromIndex?: number;
  logFromIndex?: number;
  nextCursor?: string;
};

export type WebhookRequestLogsSnapshot = {
  logs: SessionLogEntry[];
  transcript: WebhookRequestLogsTranscript;
  processStatus: WebhookRequestProcessStatus;
  logsReady: boolean;
} & WebhookRequestLogsDeltaFields;

export type WebhookRequestLogsResult = WebhookRequestLogsSnapshot;

export type WebhookRequestLogsLogScope = 'all' | 'errors';

export type ParsedCursor = {
  transcriptVersion: 'v1' | 'v2' | 'none';
  logScope: WebhookRequestLogsLogScope;
  messageCount: number;
  messageHash: string;
  messageStableHash: string;
  logCount: number;
  logHash: string;
  logStableHash: string;
};

const CURSOR_PREFIXES: Record<WebhookRequestLogsLogScope, string> = {
  all: 'k1',
  errors: 'k2',
};
const CURSOR_PREFIX_SCOPES = new Map<string, WebhookRequestLogsLogScope>([
  ['k1', 'all'],
  ['k2', 'errors'],
]);
const HASH_PATTERN = /^[0-9a-f]{16}$/;

function transcriptVersion(
  transcript: WebhookRequestLogsTranscript
): ParsedCursor['transcriptVersion'] {
  return transcript === null ? 'none' : transcript.version;
}

function transcriptMessages(transcript: WebhookRequestLogsTranscript): readonly unknown[] {
  return transcript === null ? [] : transcript.messages;
}

// Two independent 32-bit FNV-style hashes over each serialized item. Prefix
// hashes are computed in one pass so unchanged polls stay O(N) serialization
// without allocating slices or copied arrays.
type HashState = { h1: number; h2: number };

function createHashState(): HashState {
  return { h1: 0x811c9dc5, h2: 0x9e3779b9 };
}

function feed(state: HashState, value: string): void {
  state.h1 ^= value.length;
  state.h1 = Math.imul(state.h1, 0x01000193);
  state.h2 ^= value.length + 0x9e37;
  state.h2 = Math.imul(state.h2, 0x85ebca6b);
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    state.h1 ^= code;
    state.h1 = Math.imul(state.h1, 0x01000193);
    state.h2 ^= code;
    state.h2 = Math.imul(state.h2, 0x85ebca6b);
  }
}

function feedItem(state: HashState, item: unknown): void {
  let serialized: string;
  try {
    serialized = JSON.stringify(item) ?? 'null';
  } catch {
    serialized = 'null';
  }
  feed(state, serialized);
}

function formatHash(state: HashState): string {
  const first = (state.h1 >>> 0).toString(16).padStart(8, '0');
  const second = (state.h2 >>> 0).toString(16).padStart(8, '0');
  return `${first}${second}`;
}

const EMPTY_HASH = formatHash(createHashState());

type ScannedHashes = {
  exact: string;
  stable: string;
  match: number | null;
};

function scanItems(
  items: readonly unknown[],
  parsed: ParsedCursor | null,
  count: number,
  exactHash: string,
  stableHash: string
): ScannedHashes {
  const state = createHashState();
  const emptyHash = EMPTY_HASH;
  let nextStable = emptyHash;
  let matchExact = count === 0 ? emptyHash : undefined;
  let matchStable = count === 0 ? emptyHash : undefined;
  const canMatch = parsed !== null && count <= items.length;
  for (let index = 0; index < items.length; index++) {
    if (index === items.length - 1) nextStable = formatHash(state);
    if (canMatch && index === count - 1) {
      matchStable = formatHash(state);
      feedItem(state, items[index]);
      matchExact = formatHash(state);
      continue;
    }
    feedItem(state, items[index]);
  }
  if (canMatch && items.length === 0) {
    matchExact = emptyHash;
    matchStable = emptyHash;
  }
  let match: number | null = null;
  if (canMatch) {
    if (matchExact === exactHash) match = count;
    else if (count > 0 && matchStable === stableHash) match = count - 1;
  }
  return { exact: formatHash(state), stable: nextStable, match };
}

function formatCursor(
  logScope: WebhookRequestLogsLogScope,
  version: ParsedCursor['transcriptVersion'],
  messageCount: number,
  messageHashes: { exact: string; stable: string },
  logCount: number,
  logHashes: { exact: string; stable: string }
): string {
  return [
    CURSOR_PREFIXES[logScope],
    version,
    messageCount,
    messageHashes.exact,
    messageHashes.stable,
    logCount,
    logHashes.exact,
    logHashes.stable,
  ].join(':');
}

function parseCount(value: string | undefined): number | null {
  if (!value || !/^(0|[1-9][0-9]*)$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

export function decodeWebhookRequestLogsCursor(cursor: string): ParsedCursor | null {
  const parts = cursor.split(':');
  if (parts.length !== 8) return null;
  const logScope = CURSOR_PREFIX_SCOPES.get(parts[0] ?? '');
  if (!logScope) return null;
  const [
    ,
    version,
    messageCountRaw,
    messageHash,
    messageStableHash,
    logCountRaw,
    logHash,
    logStableHash,
  ] = parts;
  if (version !== 'v1' && version !== 'v2' && version !== 'none') return null;
  if (
    !messageHash ||
    !messageStableHash ||
    !logHash ||
    !logStableHash ||
    !HASH_PATTERN.test(messageHash) ||
    !HASH_PATTERN.test(messageStableHash) ||
    !HASH_PATTERN.test(logHash) ||
    !HASH_PATTERN.test(logStableHash)
  ) {
    return null;
  }
  const messageCount = parseCount(messageCountRaw);
  const logCount = parseCount(logCountRaw);
  if (messageCount === null || logCount === null) return null;
  return {
    transcriptVersion: version,
    logScope,
    messageCount,
    messageHash,
    messageStableHash,
    logCount,
    logHash,
    logStableHash,
  };
}

function fullSnapshot(snapshot: WebhookRequestLogsSnapshot, nextCursor: string) {
  return {
    ...snapshot,
    incremental: false,
    fromIndex: 0,
    logFromIndex: 0,
    nextCursor,
  };
}

export function applyWebhookRequestLogsCursor(
  snapshot: WebhookRequestLogsSnapshot,
  cursor?: string | null,
  options?: { errorsOnly?: boolean }
): WebhookRequestLogsResult {
  if (!snapshot.logsReady) return snapshot;

  const logScope: WebhookRequestLogsLogScope = options?.errorsOnly ? 'errors' : 'all';
  const version = transcriptVersion(snapshot.transcript);
  const decoded = cursor ? decodeWebhookRequestLogsCursor(cursor) : null;
  const parsed =
    decoded && decoded.transcriptVersion === version && decoded.logScope === logScope
      ? decoded
      : null;
  const messages = transcriptMessages(snapshot.transcript);
  const messageCount = messages.length;
  const logCount = snapshot.logs.length;
  const messageScan = scanItems(
    messages,
    parsed,
    parsed?.messageCount ?? 0,
    parsed?.messageHash ?? '',
    parsed?.messageStableHash ?? ''
  );
  const logScan: ScannedHashes =
    logCount === 0 && (!parsed || parsed.logCount === 0)
      ? {
          exact: EMPTY_HASH,
          stable: EMPTY_HASH,
          match: parsed && parsed.logCount === 0 && parsed.logHash === EMPTY_HASH ? 0 : null,
        }
      : scanItems(
          snapshot.logs,
          parsed,
          parsed?.logCount ?? 0,
          parsed?.logHash ?? '',
          parsed?.logStableHash ?? ''
        );
  const nextCursor = formatCursor(logScope, version, messageCount, messageScan, logCount, logScan);
  const fromIndex = messageScan.match;
  const logFromIndex = logScan.match;
  if (!parsed || fromIndex === null || logFromIndex === null) {
    return fullSnapshot(snapshot, nextCursor);
  }

  const transcript: WebhookRequestLogsTranscript =
    snapshot.transcript === null
      ? null
      : snapshot.transcript.version === 'v2'
        ? {
            version: 'v2',
            messages: snapshot.transcript.messages.slice(fromIndex),
            ...(snapshot.transcript.incompleteMessageCount !== undefined
              ? { incompleteMessageCount: snapshot.transcript.incompleteMessageCount }
              : {}),
          }
        : {
            version: 'v1',
            messages: snapshot.transcript.messages.slice(fromIndex),
          };

  return {
    ...snapshot,
    logs: snapshot.logs.slice(logFromIndex),
    transcript,
    incremental: true,
    fromIndex,
    logFromIndex,
    nextCursor,
  };
}

function sameTranscriptMeta(
  previous: WebhookRequestLogsTranscript,
  next: WebhookRequestLogsTranscript
): boolean {
  if (previous === null || next === null) return previous === next;
  if (previous.version !== next.version) return false;
  if (previous.version === 'v2' && next.version === 'v2') {
    return previous.incompleteMessageCount === next.incompleteMessageCount;
  }
  return true;
}

export function mergeWebhookRequestLogs(
  previous: WebhookRequestLogsSnapshot | undefined | null,
  next: WebhookRequestLogsSnapshot
): WebhookRequestLogsSnapshot | null {
  if (!next.incremental) return next;
  if (!previous || !previous.logsReady) return null;
  if (previous.transcript?.version !== next.transcript?.version) return null;

  const { fromIndex, logFromIndex } = next;
  if (
    typeof fromIndex !== 'number' ||
    typeof logFromIndex !== 'number' ||
    !Number.isSafeInteger(fromIndex) ||
    !Number.isSafeInteger(logFromIndex) ||
    fromIndex < 0 ||
    logFromIndex < 0
  ) {
    return null;
  }
  const previousMessages = transcriptMessages(previous.transcript);
  const previousLogs = previous.logs;
  if (fromIndex > previousMessages.length || logFromIndex > previousLogs.length) return null;

  const deltaMessages = transcriptMessages(next.transcript);
  const messagesUnchanged = fromIndex === previousMessages.length && deltaMessages.length === 0;
  const logsUnchanged = logFromIndex === previousLogs.length && next.logs.length === 0;

  const mergedMessages = messagesUnchanged
    ? previousMessages
    : [...previousMessages.slice(0, fromIndex), ...deltaMessages];
  const mergedLogs = logsUnchanged
    ? previousLogs
    : [...previousLogs.slice(0, logFromIndex), ...next.logs];
  const transcriptMetaUnchanged = sameTranscriptMeta(previous.transcript, next.transcript);

  if (
    messagesUnchanged &&
    logsUnchanged &&
    transcriptMetaUnchanged &&
    previous.processStatus === next.processStatus &&
    previous.logsReady === next.logsReady
  ) {
    return previous;
  }

  let transcript: WebhookRequestLogsTranscript;
  if (next.transcript === null) {
    transcript = null;
  } else if (messagesUnchanged && transcriptMetaUnchanged && previous.transcript) {
    transcript = previous.transcript;
  } else if (next.transcript.version === 'v2') {
    transcript = {
      version: 'v2',
      messages: mergedMessages as StoredMessage[],
      ...(next.transcript.incompleteMessageCount !== undefined
        ? { incompleteMessageCount: next.transcript.incompleteMessageCount }
        : {}),
    };
  } else {
    transcript = {
      version: 'v1',
      messages: mergedMessages as CloudMessage[],
    };
  }

  return {
    ...next,
    logs: mergedLogs as SessionLogEntry[],
    transcript,
    incremental: false,
    fromIndex: 0,
    logFromIndex: 0,
    nextCursor: next.nextCursor ?? previous.nextCursor,
  };
}
