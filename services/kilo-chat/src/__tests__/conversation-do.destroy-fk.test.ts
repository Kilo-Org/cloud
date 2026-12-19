import { describe, it, expect } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import { ulid } from 'ulid';
import { bootstrapConversationForTest } from './helpers';

const TABLES = [
  'members',
  'conversation',
  'messages',
  'bot_message_notifications',
  'attachments',
  'reactions',
] as const;

describe('ConversationDO.destroyAndReturnMembers foreign keys', () => {
  it('deletes bot_message_notifications and wipes all child rows without FK failure', async () => {
    const conversationId = ulid();
    const stub = env.CONVERSATION_DO.get(env.CONVERSATION_DO.idFromName(conversationId));
    await bootstrapConversationForTest(stub, {
      conversationId,
      creatorId: 'user-A',
      otherMembers: [{ id: 'bot-1', kind: 'bot' }],
    });

    const created = await stub.createMessage({
      senderId: 'user-A',
      content: [{ type: 'text', text: 'hello' }],
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO bot_message_notifications
           (message_id, bot_id, content, created_at, notify_after, notified_at, notified_reason)
         VALUES (?, ?, ?, ?, ?, NULL, NULL)`,
        created.messageId,
        'bot-1',
        JSON.stringify([{ type: 'text', text: 'hello' }]),
        1000,
        2000
      );
    });

    const result = await stub.destroyAndReturnMembers();
    expect(result).not.toBeNull();
    expect(result!.members).toHaveLength(2);

    const counts = await runInDurableObject(stub, (_instance, state) => {
      return Object.fromEntries(
        TABLES.map(table => [
          table,
          Number(
            state.storage.sql.exec(`SELECT COUNT(*) AS count FROM ${table}`).one()['count']
          ),
        ])
      );
    });
    expect(counts).toEqual({
      members: 0,
      conversation: 0,
      messages: 0,
      bot_message_notifications: 0,
      attachments: 0,
      reactions: 0,
    });
  });
});
