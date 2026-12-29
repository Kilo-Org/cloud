/**
 * Pure helpers for one trigger delivery's detail sheet: captured request
 * formatting, transcript extraction for both session versions, and the polling
 * and access-error rules that govern execution log reads.
 */

import { z } from 'zod';

import { isTerminalTrpcCode, isTrpcClientError, readTrpcErrorField } from '@/lib/trpc-error';

import { type CloudTriggerDelivery, type CloudTriggerRequestLogs } from './trigger-draft';

/** How often an active delivery's execution logs refresh while its sheet is open. */
export const TRIGGER_LOGS_POLL_INTERVAL_MS = 3000;

/** The status copy each delivery outcome renders under its log list. */
export const TRIGGER_DELIVERY_STATUS_KEYS = {
  captured: 'cloudAgent.triggers.statusArrived',
  inprogress: 'common.running',
  success: 'common.completed',
  failed: 'common.failed',
} satisfies Record<CloudTriggerDelivery['processStatus'], string>;

type TriggerTranscriptRole = 'user' | 'assistant' | 'system';

type TriggerTranscriptEntry = {
  id: string;
  role: TriggerTranscriptRole;
  text: string;
};

type TriggerTranscriptSummary = {
  entries: TriggerTranscriptEntry[];
  incompleteMessageCount: number;
};

type TriggerErrorLog = {
  message: string;
  content?: string;
};

type TriggerTranscript = CloudTriggerRequestLogs['transcript'];
type TriggerV2Message = Extract<
  NonNullable<TriggerTranscript>,
  { version: 'v2' }
>['messages'][number];
type TriggerV1Message = Extract<
  NonNullable<TriggerTranscript>,
  { version: 'v1' }
>['messages'][number];

const toolInputSchema = z.object({
  filePath: z.string().optional(),
  file_path: z.string().optional(),
  path: z.string().optional(),
  command: z.string().optional(),
  query: z.string().optional(),
  pattern: z.string().optional(),
});

function toolPartText(part: Extract<TriggerV2Message['parts'][number], { type: 'tool' }>): string {
  const { state } = part;
  if (state.status === 'error') {
    return `${part.tool}: ${state.error}`;
  }
  const parsed = toolInputSchema.safeParse(state.input);
  const detail = parsed.success
    ? (parsed.data.filePath ??
      parsed.data.file_path ??
      parsed.data.path ??
      parsed.data.command ??
      parsed.data.query ??
      parsed.data.pattern)
    : undefined;
  return detail === undefined ? part.tool : `${part.tool}: ${detail}`;
}

function v2Entry(message: TriggerV2Message, index: number): TriggerTranscriptEntry | null {
  const role: TriggerTranscriptRole = message.info.role === 'user' ? 'user' : 'assistant';
  const lines: string[] = [];
  for (const part of message.parts) {
    if (part.type === 'text') {
      const text = part.text.trim();
      if (text !== '') {
        lines.push(text);
      }
    } else if (part.type === 'tool') {
      lines.push(toolPartText(part));
    }
  }
  if (lines.length === 0) {
    return null;
  }
  return { id: message.info.id || `v2-${index}`, role, text: lines.join('\n') };
}

function v1Entry(message: TriggerV1Message, index: number): TriggerTranscriptEntry | null {
  let role: TriggerTranscriptRole = 'assistant';
  if (message.type === 'user') {
    role = 'user';
  } else if (message.type === 'system') {
    role = 'system';
  }
  const text = (message.text ?? message.content ?? '').trim();
  if (text === '') {
    return null;
  }
  return { id: `v1-${index}`, role, text };
}

/** Captured request headers as readable JSON, or null when none were captured. */
export function formatRequestHeaders(headers: Record<string, string>): string | null {
  return Object.keys(headers).length === 0 ? null : JSON.stringify(headers, null, 2);
}

/** Captured body pretty-printed when it is JSON, raw otherwise, or null when empty. */
export function formatRequestBody(body: string): string | null {
  if (body.trim() === '') {
    return null;
  }
  try {
    return JSON.stringify(JSON.parse(body), null, 2);
  } catch {
    return body;
  }
}

/** A delivery still processing in the worker keeps polling for its execution logs. */
export function isActiveTriggerProcessStatus(status: string | null | undefined): boolean {
  return status === 'captured' || status === 'inprogress';
}

/** Access denials cannot succeed on retry, so the logs read must stop at once. */
export function isTriggerLogsAccessError(error: unknown): boolean {
  if (!isTrpcClientError(error)) {
    return false;
  }
  const code = readTrpcErrorField(error, 'code');
  return code === 'UNAUTHORIZED' || code === 'FORBIDDEN' || code === 'NOT_FOUND';
}

/** Whether a failed execution log read should be retried by the query client. */
export function shouldRetryTriggerLogs(failureCount: number, error: unknown): boolean {
  return (
    !isTriggerLogsAccessError(error) &&
    !isTerminalTrpcCode(readTrpcErrorField(error, 'code')) &&
    failureCount < 3
  );
}

/** Flatten a v1 or v2 execution transcript into displayable role/text entries. */
export function readTriggerTranscript(transcript: TriggerTranscript): TriggerTranscriptSummary {
  if (transcript === null) {
    return { entries: [], incompleteMessageCount: 0 };
  }
  if (transcript.version === 'v2') {
    const entries = transcript.messages
      .map((message, index) => v2Entry(message, index))
      .filter((entry): entry is TriggerTranscriptEntry => entry !== null);
    return {
      entries,
      incompleteMessageCount: transcript.incompleteMessageCount ?? 0,
    };
  }
  const entries = transcript.messages
    .map((message, index) => v1Entry(message, index))
    .filter((entry): entry is TriggerTranscriptEntry => entry !== null);
  return { entries, incompleteMessageCount: 0 };
}

/** Error-level log lines from the execution logs payload. */
export function readTriggerErrorLogs(logs: CloudTriggerRequestLogs['logs']): TriggerErrorLog[] {
  return logs
    .filter(entry => entry.eventType === 'error')
    .map(entry => {
      const errorLog: TriggerErrorLog = { message: entry.message };
      if (entry.content !== undefined) {
        errorLog.content = entry.content;
      }
      return errorLog;
    });
}
