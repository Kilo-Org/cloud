import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { Attachment, Message } from 'chat';
import type {
  discardUploadedAttachments as DiscardUploadedAttachments,
  extractAndUploadAttachments as ExtractAndUploadAttachments,
  linkUploadedAttachments as LinkUploadedAttachments,
} from './attachments';

type MockR2Command = {
  input: { Delete?: { Objects: { Key: string }[] } };
  name: string;
};

const mockSend = jest.fn<(command: MockR2Command) => Promise<unknown>>();

jest.mock('@kilocode/web-shared/lib/r2/client', () => ({
  getR2Client: async () => ({ send: mockSend }),
  r2CloudAgentAttachmentsBucketName: 'attachment-bucket',
}));

jest.mock('@aws-sdk/client-s3', () => ({
  PutObjectCommand: jest.fn((input: unknown) => ({ input, name: 'PutObjectCommand' })),
  DeleteObjectsCommand: jest.fn((input: unknown) => ({ input, name: 'DeleteObjectsCommand' })),
}));

import { and, eq, like, sql } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { cloud_agent_pending_uploads } from '@kilocode/db/schema';
import { CLOUD_AGENT_PENDING_UPLOADS_MAX_PER_ACCOUNT } from '@/lib/cloud-agent/constants';

let extractAndUploadAttachments: typeof ExtractAndUploadAttachments;
let discardUploadedAttachments: typeof DiscardUploadedAttachments;
let linkUploadedAttachments: typeof LinkUploadedAttachments;

function createAttachment(name: string, contents: string): Attachment {
  return {
    type: 'file',
    name,
    mimeType: 'text/plain',
    // A platform states a size with a body it lets the adapter fetch whole.
    size: Buffer.byteLength(contents),
    fetchData: jest.fn(async () => Buffer.from(contents)),
  };
}

function createMessage(attachments: Attachment[]): Message {
  return { attachments } as Message;
}

async function seedPendingRows(kiloUserId: string, rowCount: number): Promise<void> {
  const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  await db.insert(cloud_agent_pending_uploads).values(
    Array.from({ length: rowCount }, () => {
      const messageUuid = crypto.randomUUID();
      const attachmentId = crypto.randomUUID();
      return {
        id: crypto.randomUUID(),
        kilo_user_id: kiloUserId,
        object_key: `${kiloUserId}/cloud-agent/${messageUuid}/${attachmentId}.txt`,
        message_uuid: messageUuid,
        attachment_id: attachmentId,
        byte_size: 10,
        status: 'pending',
        expires_at: expiresAt,
      };
    })
  );
}

async function rowsFor(kiloUserId: string) {
  return db
    .select({
      object_key: cloud_agent_pending_uploads.object_key,
      status: cloud_agent_pending_uploads.status,
      byte_size: cloud_agent_pending_uploads.byte_size,
    })
    .from(cloud_agent_pending_uploads)
    .where(eq(cloud_agent_pending_uploads.kilo_user_id, kiloUserId));
}

describe('bot attachment uploads against the pending-upload ledger', () => {
  beforeAll(async () => {
    const uploader = await import('./attachments');
    extractAndUploadAttachments = uploader.extractAndUploadAttachments;
    discardUploadedAttachments = uploader.discardUploadedAttachments;
    linkUploadedAttachments = uploader.linkUploadedAttachments;
  });

  beforeEach(() => {
    mockSend.mockReset();
    mockSend.mockResolvedValue({});
  });

  afterEach(async () => {
    await db
      .delete(cloud_agent_pending_uploads)
      .where(like(cloud_agent_pending_uploads.kilo_user_id, 'bot-user-%'));
    jest.clearAllMocks();
  });

  it('refuses a bot upload once the account holds its live-upload ceiling', async () => {
    const kiloUserId = `bot-user-${crypto.randomUUID()}`;
    await seedPendingRows(kiloUserId, CLOUD_AGENT_PENDING_UPLOADS_MAX_PER_ACCOUNT);
    const notesFetch = jest.fn(async () => Buffer.from('notes'));
    const moreFetch = jest.fn(async () => Buffer.from('more'));

    const result = await extractAndUploadAttachments(
      createMessage([
        {
          type: 'file',
          name: 'notes.md',
          mimeType: 'text/plain',
          size: 5,
          fetchData: notesFetch,
        },
        {
          type: 'file',
          name: 'more.txt',
          mimeType: 'text/plain',
          size: 4,
          fetchData: moreFetch,
        },
      ]),
      kiloUserId
    );

    expect(result).toEqual({
      objectKeys: [],
      declinedFilenames: ['notes.md', 'more.txt'],
    });
    // Nothing is retrieved and nothing reaches the bucket: the ceiling answer
    // arrives before any body work, and the existing rows are untouched.
    expect(notesFetch).not.toHaveBeenCalled();
    expect(moreFetch).not.toHaveBeenCalled();
    expect(mockSend).not.toHaveBeenCalled();
    expect(await rowsFor(kiloUserId)).toHaveLength(CLOUD_AGENT_PENDING_UPLOADS_MAX_PER_ACCOUNT);
    expect((await rowsFor(kiloUserId)).every(row => row.status === 'pending')).toBe(true);
  });

  it('admits a bot message below the ceiling and deletes what no session took', async () => {
    const kiloUserId = `bot-user-${crypto.randomUUID()}`;

    const uploaded = await extractAndUploadAttachments(
      createMessage([
        createAttachment('notes.md', 'notes'),
        createAttachment('more.txt', 'more text'),
      ]),
      kiloUserId
    );

    expect(uploaded?.attachments?.files).toHaveLength(2);
    const admitted = await rowsFor(kiloUserId);
    expect(admitted.map(row => row.status)).toEqual(['pending', 'pending']);
    expect(admitted.map(row => row.byte_size).sort()).toEqual([5, 9]);
    expect(admitted.map(row => row.object_key).sort()).toEqual([...uploaded!.objectKeys].sort());

    await discardUploadedAttachments(kiloUserId, uploaded);

    // Bot writes have no presigned URL, so deleting each object reaps its row
    // immediately and returns the account slot.
    expect((await rowsFor(kiloUserId)).map(row => row.status)).toEqual(['reaped', 'reaped']);
    const deletedKeys = mockSend.mock.calls
      .filter(([command]) => command.name === 'DeleteObjectsCommand')
      .flatMap(([command]) => (command.input.Delete?.Objects ?? []).map(object => object.Key))
      .sort();
    expect(deletedKeys).toEqual([...uploaded!.objectKeys].sort());
  });

  it('keeps the rows a session linked out of the run-level cleanup', async () => {
    const kiloUserId = `bot-user-${crypto.randomUUID()}`;

    const uploaded = await extractAndUploadAttachments(
      createMessage([createAttachment('notes.md', 'notes')]),
      kiloUserId
    );
    expect(uploaded).toBeDefined();

    const linkedKeys = await linkUploadedAttachments(kiloUserId, uploaded?.attachments);
    expect(linkedKeys).toEqual(uploaded?.objectKeys);

    await discardUploadedAttachments(kiloUserId, uploaded);

    expect((await rowsFor(kiloUserId)).map(row => row.status)).toEqual(['linked']);
    expect(mockSend.mock.calls.some(([command]) => command.name === 'DeleteObjectsCommand')).toBe(
      false
    );
  });

  it('does not let a linked message keep counting against the ceiling', async () => {
    const kiloUserId = `bot-user-${crypto.randomUUID()}`;

    const first = await extractAndUploadAttachments(
      createMessage([createAttachment('first.md', 'first')]),
      kiloUserId
    );
    await linkUploadedAttachments(kiloUserId, first?.attachments);
    await seedPendingRows(kiloUserId, CLOUD_AGENT_PENDING_UPLOADS_MAX_PER_ACCOUNT - 1);

    const second = await extractAndUploadAttachments(
      createMessage([createAttachment('second.md', 'second')]),
      kiloUserId
    );

    expect(second?.attachments?.files).toHaveLength(1);
    expect(
      await db
        .select({ count: sql<number>`count(*)::int` })
        .from(cloud_agent_pending_uploads)
        .where(
          and(
            eq(cloud_agent_pending_uploads.kilo_user_id, kiloUserId),
            eq(cloud_agent_pending_uploads.status, 'pending')
          )
        )
    ).toEqual([{ count: CLOUD_AGENT_PENDING_UPLOADS_MAX_PER_ACCOUNT }]);
  });

  it('records the measured body size instead of the reserved size', async () => {
    const kiloUserId = `bot-user-${crypto.randomUUID()}`;

    const uploaded = await extractAndUploadAttachments(
      createMessage([
        {
          type: 'file',
          name: 'notes.md',
          mimeType: 'text/plain',
          size: 100,
          fetchData: jest.fn(async () => Buffer.from('abcde')),
        },
      ]),
      kiloUserId
    );

    expect(uploaded?.attachments?.files).toHaveLength(1);
    const rows = await rowsFor(kiloUserId);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.byte_size).toBe(5);
  });

  it('keeps the message attachment order when bodies finish out of order', async () => {
    const kiloUserId = `bot-user-${crypto.randomUUID()}`;
    const pending = new Map<string, () => void>();
    let started = 0;
    let resolveAllStarted: (() => void) | undefined;
    const allStarted = new Promise<void>(resolve => {
      resolveAllStarted = resolve;
    });
    const attachments = [
      { name: 'one.txt', size: 1, body: 'a' },
      { name: 'two.txt', size: 2, body: 'bb' },
      { name: 'three.txt', size: 3, body: 'ccc' },
    ].map(item => ({
      type: 'file' as const,
      name: item.name,
      mimeType: 'text/plain' as const,
      size: item.size,
      fetchData: () =>
        new Promise<Buffer>(resolve => {
          pending.set(item.name, () => resolve(Buffer.from(item.body)));
          started += 1;
          if (started === 3) resolveAllStarted?.();
        }),
    }));

    const resultPromise = extractAndUploadAttachments(createMessage(attachments), kiloUserId);
    await allStarted;
    for (const [name, resolve] of [...pending.entries()].reverse()) {
      pending.delete(name);
      resolve();
    }
    const uploaded = await resultPromise;

    expect(uploaded?.attachments?.files).toHaveLength(3);
    const rows = await rowsFor(kiloUserId);
    const sizeByKey = new Map(rows.map(row => [row.object_key, row.byte_size]));
    expect(uploaded?.objectKeys.map(key => sizeByKey.get(key))).toEqual([1, 2, 3]);
  });

  it('reuses freed per-account capacity for a quota-refused attachment after an early failure', async () => {
    const kiloUserId = `bot-user-${crypto.randomUUID()}`;
    await seedPendingRows(kiloUserId, CLOUD_AGENT_PENDING_UPLOADS_MAX_PER_ACCOUNT - 1);

    const uploaded = await extractAndUploadAttachments(
      createMessage([
        {
          type: 'file',
          name: 'broken.txt',
          mimeType: 'text/plain',
          size: 5,
          fetchData: jest.fn(async () => {
            throw new Error('download failed');
          }),
        },
        createAttachment('kept.txt', 'hello'),
      ]),
      kiloUserId
    );

    expect(uploaded?.attachments?.files).toHaveLength(1);
    expect(uploaded?.declinedFilenames).toEqual(['broken.txt']);
    const rows = await rowsFor(kiloUserId);
    expect(rows.filter(row => row.status === 'pending')).toHaveLength(
      CLOUD_AGENT_PENDING_UPLOADS_MAX_PER_ACCOUNT
    );
    // The failed reservation is reaped immediately, freeing its account slot
    // for the retried attachment instead of holding quota until the reaper.
    expect(rows.filter(row => row.status === 'reaped')).toHaveLength(1);
    expect(rows.find(row => row.object_key === uploaded?.objectKeys[0])).toEqual({
      object_key: uploaded?.objectKeys[0],
      status: 'pending',
      byte_size: 5,
    });
  });

  it('returns the account slot when a discarded bot upload is cleaned up', async () => {
    const kiloUserId = `bot-user-${crypto.randomUUID()}`;
    await seedPendingRows(kiloUserId, CLOUD_AGENT_PENDING_UPLOADS_MAX_PER_ACCOUNT - 1);

    const first = await extractAndUploadAttachments(
      createMessage([createAttachment('first.md', 'first')]),
      kiloUserId
    );
    expect(first?.attachments?.files).toHaveLength(1);

    await discardUploadedAttachments(kiloUserId, first);

    const second = await extractAndUploadAttachments(
      createMessage([createAttachment('second.md', 'second')]),
      kiloUserId
    );
    expect(second?.attachments?.files).toHaveLength(1);
  });
});
