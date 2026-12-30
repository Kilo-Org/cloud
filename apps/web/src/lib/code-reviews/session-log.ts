import 'server-only';

import type { SessionSnapshot } from '@/lib/session-ingest-client';
import type { CloudMessage } from '@/components/cloud-agent-next/legacy-session-types';
import { convertToCloudMessages } from '@/components/cloud-agent-next/legacy-session-types';

// Shared log entry type (matches DisplayEvent in CodeReviewStreamView)

export type SessionLogEntry = {
  timestamp: string;
  eventType: string;
  message: string;
  content?: string;
};

export type SessionLogConversionOptions = {
  includeFullAssistantText?: boolean;
  errorsOnly?: boolean;
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function toIsoTimestamp(value: unknown): string {
  if (typeof value !== 'number' && typeof value !== 'string') return '';
  if (typeof value === 'number' && !Number.isFinite(value)) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toISOString();
}

function textOf(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

// V2 (cloud-agent-next / session-ingest) conversion

/**
 * Convert a v2 session snapshot into flat log entries for the terminal view.
 *
 * Walks each StoredMessage's parts array and extracts tool calls, text output,
 * and errors into timestamped log lines. Skips reasoning, compaction, and file
 * parts — those add noise without actionable context for end users.
 */
export function v2SnapshotToLogEntries(
  snapshot: Pick<SessionSnapshot, 'messages'> & { incompleteMessageCount?: number },
  options: SessionLogConversionOptions = {}
): SessionLogEntry[] {
  const entries: SessionLogEntry[] = [];

  const messages = Array.isArray(snapshot.messages) ? snapshot.messages : [];

  for (const msg of messages) {
    const message = asRecord(msg);
    if (!message) continue;
    const info = asRecord(message.info) ?? {};
    const role = typeof info.role === 'string' ? info.role : undefined;
    const time = asRecord(info.time);
    const baseTs = time?.created ? toIsoTimestamp(time.created) : '';
    const parts = Array.isArray(message.parts) ? message.parts : [];

    if (role === 'user') {
      if (options.errorsOnly || options.includeFullAssistantText) continue;
      const textContent = parts
        .map(asRecord)
        .filter((p): p is Record<string, unknown> => p?.type === 'text')
        .map(p => textOf(p.text))
        .join('')
        .trim();
      if (textContent) {
        entries.push({ timestamp: baseTs, eventType: 'info', message: textContent });
      }
      continue;
    }

    if (role !== 'assistant') continue;

    const error = asRecord(info.error);

    for (const part of parts) {
      const p = asRecord(part);
      if (!p) continue;
      const partType = typeof p.type === 'string' ? p.type : undefined;

      if (partType === 'tool') {
        const toolName =
          typeof p.tool === 'string' ? p.tool : typeof p.name === 'string' ? p.name : undefined;
        const state = asRecord(p.state);
        const status = typeof state?.status === 'string' ? state.status : undefined;

        let detail: string | undefined;
        const input =
          status === 'error' || !options.errorsOnly ? asRecord(state?.input) : undefined;
        if (input) {
          const filePath = input.filePath ?? input.file_path ?? input.path;
          const command = input.command;
          const query = input.query ?? input.pattern;
          if (typeof filePath === 'string') detail = filePath;
          else if (typeof command === 'string') detail = command;
          else if (typeof query === 'string') detail = query;
        }

        if (status === 'error') {
          const errorStr = typeof state?.error === 'string' ? state.error : undefined;
          entries.push({
            timestamp: baseTs,
            eventType: 'error',
            message: `Tool: ${toolName ?? 'unknown'} — error`,
            content: errorStr ?? detail,
          });
        } else if (!options.errorsOnly) {
          entries.push({
            timestamp: baseTs,
            eventType: 'tool',
            message: `Tool: ${toolName ?? 'unknown'}`,
            content: detail,
          });
        }
        continue;
      }

      if (partType === 'text') {
        if (options.errorsOnly) continue;
        const text = typeof p.text === 'string' ? p.text.trim() : undefined;
        if (!text) continue;
        if (options.includeFullAssistantText) {
          entries.push({
            timestamp: baseTs,
            eventType: 'text',
            message: 'Assistant response',
            content: text,
          });
          continue;
        }
        entries.push({ timestamp: baseTs, eventType: 'text', message: text });
        continue;
      }

      // Skip reasoning, compaction, file, step-start, step-finish, patch, subtask
    }

    if (error) {
      const data = asRecord(error.data);
      const errorMsg = typeof data?.message === 'string' ? data.message : 'An error occurred';
      entries.push({ timestamp: baseTs, eventType: 'error', message: `Error: ${errorMsg}` });
    }
  }

  if (options.errorsOnly) return entries;

  const omitted =
    typeof snapshot.incompleteMessageCount === 'number' &&
    Number.isFinite(snapshot.incompleteMessageCount)
      ? snapshot.incompleteMessageCount
      : 0;
  if (omitted > 0) {
    entries.push({
      timestamp: '',
      eventType: 'status',
      message: `Transcript incomplete: ${omitted} ${omitted === 1 ? 'message has' : 'messages have'} missing content.`,
    });
  }
  return entries;
}

// V1 (cloud-agent / R2 blob) conversion

export function v1CloudMessagesToLogEntries(
  cloudMessages: CloudMessage[],
  options: SessionLogConversionOptions = {}
): SessionLogEntry[] {
  const entries: SessionLogEntry[] = [];

  for (const msg of cloudMessages) {
    if (!msg || typeof msg !== 'object') continue;

    if (msg.type === 'user') {
      if (options.errorsOnly || options.includeFullAssistantText) continue;
      const ts = toIsoTimestamp(msg.ts);
      const text = (textOf(msg.text) || textOf(msg.content)).trim();
      if (text) {
        entries.push({ timestamp: ts, eventType: 'info', message: text });
      }
      continue;
    }

    if (msg.type !== 'assistant') continue;

    if (options.errorsOnly && msg.say !== 'error') continue;
    const ts = toIsoTimestamp(msg.ts);

    const logEntry = cloudMessageToLogEntry(msg, ts, options);
    if (logEntry) entries.push(logEntry);
  }

  return entries;
}

export function v1BlobToLogEntries(
  rawMessages: unknown,
  options: SessionLogConversionOptions = {}
): SessionLogEntry[] {
  if (!Array.isArray(rawMessages)) return [];

  const validMessages = rawMessages.filter(
    (m): m is Record<string, unknown> => m !== null && typeof m === 'object'
  );
  return v1CloudMessagesToLogEntries(convertToCloudMessages(validMessages), options);
}

function cloudMessageToLogEntry(
  msg: CloudMessage,
  ts: string,
  options: SessionLogConversionOptions
): SessionLogEntry | null {
  if (options.errorsOnly && msg.say !== 'error') return null;

  if (msg.say === 'error') {
    const text = (textOf(msg.text) || textOf(msg.content)).trim();
    return {
      timestamp: ts,
      eventType: 'error',
      message: `Error: ${text}`,
    };
  }

  if (msg.say === 'tool' || msg.ask === 'tool' || msg.ask === 'command') {
    const meta = asRecord(msg.metadata);
    const toolName =
      typeof meta?.tool === 'string' ? meta.tool : msg.ask === 'command' ? 'command' : 'tool';
    let detail: string | undefined;
    if (meta) {
      const filePath = meta.path ?? meta.filePath;
      const command = meta.command;
      if (typeof filePath === 'string') detail = filePath;
      else if (typeof command === 'string') detail = command;
    }
    return { timestamp: ts, eventType: 'tool', message: `Tool: ${toolName}`, content: detail };
  }

  if (msg.say === 'api_req_started') {
    return { timestamp: ts, eventType: 'status', message: 'API request started' };
  }

  // Completion result (the review output)
  if (msg.say === 'completion_result') {
    const text = (textOf(msg.text) || textOf(msg.content)).trim();
    if (!text) return null;
    if (options.includeFullAssistantText) {
      return { timestamp: ts, eventType: 'text', message: 'Assistant response', content: text };
    }
    return { timestamp: ts, eventType: 'text', message: text };
  }

  if (msg.say === 'text') {
    const text = (textOf(msg.text) || textOf(msg.content)).trim();
    if (!text) return null;
    if (options.includeFullAssistantText) {
      return { timestamp: ts, eventType: 'text', message: 'Assistant response', content: text };
    }
    return { timestamp: ts, eventType: 'text', message: text };
  }

  return null;
}
