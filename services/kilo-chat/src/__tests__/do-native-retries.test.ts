import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import type { ConversationDO } from '../do/conversation-do';
import type { MembershipDO } from '../do/membership-do';
import type { SandboxStatusDO } from '../do/sandbox-status-do';
import { getConversationContext } from '../services/event-push';
import { setTypingFor } from '../services/typing';

type ConversationStub = DurableObjectStub<ConversationDO>;
type MembershipStub = DurableObjectStub<MembershipDO>;
type SandboxStatusStub = DurableObjectStub<SandboxStatusDO>;

function uniqueSuffix(): string {
  return crypto.randomUUID().replaceAll('-', '');
}

/**
 * Every row of the object's own tables plus its alarm and KV entries. A
 * marked read may not change any of it, including lazily.
 */
function conversationSnapshot(stub: ConversationStub) {
  return runInDurableObject(stub, async (_instance, state) => {
    const tables = [
      'members',
      'conversation',
      'messages',
      'bot_message_notifications',
      'attachments',
      'reactions',
    ];
    return {
      alarm: await state.storage.getAlarm(),
      kv: [...(await state.storage.list())],
      rows: Object.fromEntries(
        tables.map(table => [
          table,
          [...state.storage.sql.exec(`SELECT * FROM ${table} ORDER BY rowid`)],
        ])
      ),
    };
  });
}

describe('ConversationDO marked reads', () => {
  it('answers repeated reads identically and leaves storage untouched', async () => {
    const suffix = uniqueSuffix();
    const stub = env.CONVERSATION_DO.get(env.CONVERSATION_DO.idFromName(`conv-${suffix}`));

    await stub.initialize({
      id: `conv-${suffix}`,
      title: 'Retryable reads',
      createdBy: 'user-alice',
      createdAt: 1000,
      members: [
        { id: 'user-alice', kind: 'user' },
        { id: 'bot-1', kind: 'bot' },
      ],
    });
    const created = await stub.createMessage({
      senderId: 'user-alice',
      content: [{ type: 'text', text: 'Hello' }],
    });
    if (!created.ok) throw new Error('seed message failed');

    const attachmentId = `att-${suffix}`;
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO attachments
           (id, uploader_id, r2_key, mime_type, size, filename, status, message_id,
            idempotency_key, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
        attachmentId,
        'user-alice',
        `attachments/conv-${suffix}/${attachmentId}`,
        'text/plain',
        5,
        'note.txt',
        'linked',
        created.messageId,
        1000
      );
    });

    const read = async () => ({
      info: await stub.getInfo(),
      isMember: await stub.isMember('user-alice'),
      isStrangerMember: await stub.isMember('user-stranger'),
      message: await stub.getMessage(created.messageId),
      latest: await stub.getLatestNonDeletedMessageId(),
      markRead: await stub.resolveMarkRead('user-alice', created.messageId),
      messages: await stub.listMessages({ limit: 10 }),
      messagesIfMember: await stub.listMessagesIfMember('user-alice', { limit: 10 }),
      messagesIfStranger: await stub.listMessagesIfMember('user-stranger', { limit: 10 }),
      typing: await stub.setTyping('user-alice'),
      attachment: await stub.getAttachmentForRead({
        requesterId: 'user-alice',
        attachmentId,
      }),
    });

    const before = await conversationSnapshot(stub);
    const first = await read();
    const second = await read();
    const after = await conversationSnapshot(stub);

    expect(second).toEqual(first);
    expect(after).toEqual(before);
    expect(first.latest).toBe(created.messageId);
    expect(first.messages.messages).toHaveLength(1);
    expect(first.attachment.ok && first.attachment.row?.id).toBe(attachmentId);
  });

  it('keeps mutating operations non-idempotent', async () => {
    const suffix = uniqueSuffix();
    const stub = env.CONVERSATION_DO.get(env.CONVERSATION_DO.idFromName(`conv-write-${suffix}`));
    await stub.initialize({
      id: `conv-write-${suffix}`,
      title: null,
      createdBy: 'user-alice',
      createdAt: 1000,
      members: [{ id: 'user-alice', kind: 'user' }],
    });

    const first = await stub.initAttachment({
      uploaderId: 'user-alice',
      mimeType: 'text/plain',
      size: 5,
      filename: 'one.txt',
    });
    const second = await stub.initAttachment({
      uploaderId: 'user-alice',
      mimeType: 'text/plain',
      size: 5,
      filename: 'one.txt',
    });

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.attachmentId).not.toBe(first.attachmentId);
  });
});

describe('MembershipDO marked reads', () => {
  it('answers repeated listConversations identically and leaves storage untouched', async () => {
    const memberId = `user-membership-${uniqueSuffix()}`;
    const stub = env.MEMBERSHIP_DO.get(env.MEMBERSHIP_DO.idFromName(memberId));
    await stub.addConversation({
      conversationId: 'conv-1',
      title: 'One',
      sandboxId: 'sandbox-1',
      joinedAt: 1000,
    });

    const snapshot = async () =>
      runInDurableObject(stub, async (_instance, state) => ({
        alarm: await state.storage.getAlarm(),
        kv: [...(await state.storage.list())],
        rows: [...state.storage.sql.exec(`SELECT * FROM conversations ORDER BY rowid`)],
      }));

    const before = await snapshot();
    const first = await stub.listConversations({ sandboxId: 'sandbox-1' });
    const second = await stub.listConversations({ sandboxId: 'sandbox-1' });
    const after = await snapshot();

    expect(second).toEqual(first);
    expect(after).toEqual(before);
    expect(first.conversations).toHaveLength(1);
  });
});

describe('SandboxStatusDO marked reads', () => {
  it('answers repeated status reads identically and leaves storage untouched', async () => {
    const stub = env.SANDBOX_STATUS_DO.get(
      env.SANDBOX_STATUS_DO.idFromName(`sandbox-${uniqueSuffix()}`)
    );
    await stub.putBotStatus({ online: true, at: 1000 });
    await stub.putConversationStatus({
      conversationId: 'conv-1',
      contextTokens: 10,
      contextWindow: 100,
      model: 'gpt-4',
      provider: 'openai',
      at: 2000,
    });

    const snapshot = async () =>
      runInDurableObject(stub, async (_instance, state) => ({
        alarm: await state.storage.getAlarm(),
        kv: [...(await state.storage.list())],
        rows: {
          bot: [...state.storage.sql.exec(`SELECT * FROM bot_status ORDER BY rowid`)],
          conversation: [
            ...state.storage.sql.exec(`SELECT * FROM conversation_status ORDER BY rowid`),
          ],
        },
      }));

    const before = await snapshot();
    const first = {
      bot: await stub.getBotStatus(),
      conversation: await stub.getConversationStatus('conv-1'),
      missing: await stub.getConversationStatus('conv-missing'),
    };
    const second = {
      bot: await stub.getBotStatus(),
      conversation: await stub.getConversationStatus('conv-1'),
      missing: await stub.getConversationStatus('conv-missing'),
    };
    const after = await snapshot();

    expect(second).toEqual(first);
    expect(after).toEqual(before);
    expect(first.bot?.online).toBe(true);
    expect(first.conversation?.contextTokens).toBe(10);
    expect(first.missing).toBeNull();
  });
});

function fakeEnv(stub: object): Env {
  return {
    CONVERSATION_DO: { idFromName: (name: string) => name, get: () => stub },
  } as unknown as Env;
}

describe('DO callers', () => {
  it('calls a marked method once and surfaces a retryable failure', async () => {
    const failure = Object.assign(new Error('disconnected mid-call'), { retryable: true });
    const setTyping = vi.fn().mockRejectedValue(failure);

    await expect(
      setTypingFor(fakeEnv({ setTyping }), 'user-alice', { conversationId: 'conv-1' })
    ).rejects.toBe(failure);
    expect(setTyping).toHaveBeenCalledTimes(1);
    expect(setTyping).toHaveBeenCalledWith('user-alice');
  });

  it('calls a read once and surfaces an overloaded failure without retrying', async () => {
    const failure = Object.assign(new Error('overloaded'), {
      retryable: true,
      overloaded: true,
    });
    const getInfo = vi.fn().mockRejectedValue(failure);

    await expect(getConversationContext(fakeEnv({ getInfo }), 'conv-1')).rejects.toBe(failure);
    expect(getInfo).toHaveBeenCalledTimes(1);
  });
});
