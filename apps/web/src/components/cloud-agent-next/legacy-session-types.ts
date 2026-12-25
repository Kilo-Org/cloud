/**
 * Legacy Session Types
 *
 * Types and conversion functions for viewing legacy/V1 session data.
 * New sessions use OpenCode Part[] format (see types.ts).
 */

import type { CloudMessage } from '@/components/cloud-agent/types';
import { isToolAskSubtype } from '@/lib/cloud-agent/message-utils';

export type {
  CloudMessage,
  KilocodeEvent,
  SystemStatusEvent,
  SystemOutputEvent,
  SystemErrorEvent,
  SystemCompleteEvent,
  SystemKilocodeEvent,
  SystemInterruptedEvent,
  StreamEvent,
} from '@/components/cloud-agent/types';

/**
 * Convert database message format to CloudMessage format.
 *
 * Used for viewing legacy sessions in the admin panel and session viewer.
 * Database messages (from R2 ui_messages blob) have a different structure
 * than the CloudMessage type used for streaming/display.
 *
 * CLI messages use:
 * - type: 'say' with say: 'user_feedback' for user messages
 * - type: 'say' with other say values for assistant messages
 * - type: 'ask' for system messages asking for input
 *
 * @param dbMessages - Messages from the database/R2
 * @returns Array of CloudMessage objects
 */
export function convertToCloudMessages(dbMessages: Array<Record<string, unknown>>): CloudMessage[] {
  if (!Array.isArray(dbMessages)) {
    return [];
  }

  const shouldParseTextMetadata = (ask?: string, say?: string) =>
    isToolAskSubtype(ask) || say === 'api_req_started' || say === 'tool';

  const parseTextMetadata = (rawText?: string): Record<string, unknown> | undefined => {
    if (!rawText) return undefined;
    const trimmed = rawText.trim();
    if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return undefined;
    try {
      const parsed = JSON.parse(rawText);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return undefined;
    }
    return undefined;
  };

  return dbMessages
    .map((msg): CloudMessage | null => {
      const ts = msg.ts as number | undefined;
      const timestampStr = msg.timestamp as string | undefined;
      const timestamp = ts || (timestampStr ? new Date(timestampStr).getTime() : Date.now());

      const text = (msg.text as string) || (msg.content as string) || '';
      const content = (msg.content as string) || (msg.text as string) || '';
      const say = msg.say as string | undefined;
      const ask = msg.ask as string | undefined;
      // Preserve the partial value from DB (default to false if not present)
      const partial = (msg.partial as boolean | undefined) ?? false;
      const rawMetadata = msg.metadata;
      const parsedStringMetadata =
        typeof rawMetadata === 'string' ? parseTextMetadata(rawMetadata) : undefined;
      let metadata =
        rawMetadata && typeof rawMetadata === 'object' && !Array.isArray(rawMetadata)
          ? (rawMetadata as Record<string, unknown>)
          : parsedStringMetadata;

      if (!metadata && shouldParseTextMetadata(ask, say)) {
        const rawText =
          typeof msg.text === 'string' ? msg.text : (msg.content as string | undefined);
        metadata = parseTextMetadata(rawText);
      }

      const rawType = msg.type as string | undefined;
      const rawRole = msg.role as string | undefined;

      let messageType: 'user' | 'assistant' | 'system';

      // Handle CLI extension format (type: 'say' | 'ask')
      if (rawType === 'say') {
        // CLI 'say' messages - check the say field for user_feedback
        if (say === 'user_feedback') {
          messageType = 'user';
        } else {
          messageType = 'assistant';
        }
      } else if (rawType === 'ask') {
        // CLI 'ask' messages - these are assistant messages asking for input
        messageType = 'assistant';
      } else if (rawType === 'user' || rawRole === 'user') {
        messageType = 'user';
      } else if (rawType === 'assistant' || rawRole === 'assistant') {
        messageType = 'assistant';
      } else if (rawType === 'system' || rawRole === 'system') {
        messageType = 'system';
      } else {
        messageType = 'assistant';
      }

      return {
        ts: timestamp,
        type: messageType,
        say,
        ask,
        text,
        content,
        partial,
        metadata,
      };
    })
    .filter((msg): msg is CloudMessage => msg !== null);
}
