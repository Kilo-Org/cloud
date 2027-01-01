import { z } from 'zod';
import type { Kilo2Message } from '@kilocode/session-ingest-contracts';
import { projectBackgroundResult } from './background-result';
import { projectKilo2ShellNotification } from './kilo2-shell-notification';
import { projectKilo2SubagentNotification } from './kilo2-subagent-notification';

const noticeSchema = z.object({
  type: z.literal('synthetic'),
  text: z.string(),
  description: z.string(),
  metadata: z.union([
    z.object({ source: z.string().min(1) }),
    z.object({ instruction: z.object({ paths: z.array(z.string().min(1)).min(1) }) }),
  ]),
});

// Cloud-originated prompt classifications that must remain user turns even when
// their metadata matches notice/instruction schemas or their text is a
// reminder-only system block, so they bypass both notice and reminder projection.
const preservedPromptSources = ['callback', 'review', 'wakeup', 'queued', 'optimistic'];

function hasPreservedPromptSource(metadata: unknown): boolean {
  if (typeof metadata !== 'object' || metadata === null || !('source' in metadata)) return false;
  const source = metadata.source;
  return typeof source === 'string' && preservedPromptSources.includes(source);
}

const reminderOpenTag = '<system-reminder>';
const reminderCloseTag = '</system-reminder>';

function readSystemReminder(
  message: Kilo2Message
): { description: string; output: string } | undefined {
  if (message.type !== 'synthetic' || typeof message.text !== 'string') return undefined;
  const text = message.text;
  const blocks: string[] = [];
  let cursor = 0;
  while (cursor <= text.length) {
    const open = text.indexOf(reminderOpenTag, cursor);
    if (open === -1) break;
    // Only a whole-message reminder is system context; a prompt with an appended reminder stays user content.
    if (text.slice(cursor, open).trim() !== '') return undefined;
    const bodyStart = open + reminderOpenTag.length;
    const close = text.indexOf(reminderCloseTag, bodyStart);
    if (close === -1) return undefined;
    blocks.push(text.slice(bodyStart, close));
    cursor = close + reminderCloseTag.length;
  }
  if (blocks.length === 0) return undefined;
  if (text.slice(cursor).trim() !== '') return undefined;
  const output = blocks
    .map(block => block.trim())
    .filter(Boolean)
    .join('\n\n');
  const description =
    output
      .split('\n')
      .find(line => line.trim() !== '')
      ?.trim() ?? 'System reminder';
  return { description, output };
}

export function projectKilo2Notification(message: Kilo2Message): Kilo2Message {
  // Every notification kind is a synthetic message; user, assistant,
  // compaction, and idle messages project unchanged without running schemas.
  if (message.type !== 'synthetic') return message;
  const metadata = Reflect.get(message, 'metadata');
  if (typeof metadata === 'object' && metadata !== null) {
    const source = Reflect.get(metadata, 'source');
    if (source === 'shell') {
      const shell = projectKilo2ShellNotification(message);
      if (shell !== message) return shell;
    } else if (source === 'subagent') {
      const subagent = projectKilo2SubagentNotification(message);
      if (subagent !== message) return subagent;
    }
  }
  if (
    typeof metadata === 'object' &&
    metadata !== null &&
    typeof Reflect.get(message, 'text') === 'string' &&
    typeof Reflect.get(message, 'description') === 'string' &&
    (typeof Reflect.get(metadata, 'source') === 'string' ||
      typeof Reflect.get(metadata, 'instruction') === 'object')
  ) {
    const notice = noticeSchema.safeParse(message);
    if (notice.success) {
      if (hasPreservedPromptSource(notice.data.metadata)) return message;
      return projectBackgroundResult(message, {
        kind: 'notice',
        state: 'unknown',
        outcome: 'unknown',
        description: notice.data.description,
        output: notice.data.text,
      });
    }
  }
  if (hasPreservedPromptSource(metadata)) return message;
  const reminder = readSystemReminder(message);
  if (reminder)
    return projectBackgroundResult(message, {
      kind: 'notice',
      state: 'unknown',
      outcome: 'unknown',
      description: reminder.description,
      output: reminder.output,
    });
  return message;
}
