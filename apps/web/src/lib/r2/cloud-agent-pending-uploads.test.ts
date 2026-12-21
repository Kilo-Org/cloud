import { afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { TRPCError } from '@trpc/server';
import type {
  admitPendingUpload as AdmitPendingUpload,
  admitPendingUploads as AdmitPendingUploads,
  linkAttachmentsForDispatch as LinkAttachmentsForDispatch,
  linkPendingUploads as LinkPendingUploads,
  purgeUserPendingUploads as PurgeUserPendingUploads,
  reapAbandonedUploads as ReapAbandonedUploads,
  reapPendingUploads as ReapPendingUploads,
  releasePendingUploads as ReleasePendingUploads,
  releaseUnadmittedUploads as ReleaseUnadmittedUploads,
  updatePendingUploadByteSize as UpdatePendingUploadByteSize,
} from './cloud-agent-pending-uploads';

type DeleteObjectsInput = {
  Bucket: string;
  Delete: { Objects: { Key: string }[]; Quiet: boolean };
};

type MockR2Command = { input: DeleteObjectsInput; name: string };

const mockSend = jest.fn<(command: MockR2Command) => Promise<unknown>>();
const mockDeleteObjectsCommand = jest.fn<(input: unknown) => MockR2Command>(input => ({
  input: input as DeleteObjectsInput,
  name: 'DeleteObjectsCommand',
}));

jest.mock('@kilocode/web-shared/lib/r2/client', () => ({
  getR2Client: async () => ({ send: mockSend }),
  r2CloudAgentAttachmentsBucketName: 'attachment-bucket',
}));

jest.mock('@aws-sdk/client-s3', () => ({
  DeleteObjectsCommand: mockDeleteObjectsCommand,
}));

function sentDeleteKeys(): string[] {
  return mockSend.mock.calls.flatMap(([command]) =>
    command.input.Delete.Objects.map(object => object.Key)
  );
}

import { and, eq, inArray, like } from 'drizzle-orm';
import {
  CLOUD_AGENT_ATTACHMENT_MAX_COUNT,
  CLOUD_AGENT_ATTACHMENT_MAX_SIZE_BYTES,
  CLOUD_AGENT_ATTACHMENT_PRESIGNED_URL_EXPIRY_SECONDS,
  CLOUD_AGENT_PENDING_UPLOADS_MAX_PER_ACCOUNT,
  CLOUD_AGENT_PENDING_UPLOAD_PURGE_BATCH,
} from '@/lib/cloud-agent/constants';
import { db, pool } from '@kilocode/web-shared/lib/drizzle';
import { cloud_agent_pending_uploads } from '@kilocode/db/schema';

let admitPendingUpload: typeof AdmitPendingUpload;
let admitPendingUploads: typeof AdmitPendingUploads;
let linkAttachmentsForDispatch: typeof LinkAttachmentsForDispatch;
let updatePendingUploadByteSize: typeof UpdatePendingUploadByteSize;
let linkPendingUploads: typeof LinkPendingUploads;
let purgeUserPendingUploads: typeof PurgeUserPendingUploads;
let reapAbandonedUploads: typeof ReapAbandonedUploads;
let reapPendingUploads: typeof ReapPendingUploads;
let releasePendingUploads: typeof ReleasePendingUploads;
let releaseUnadmittedUploads: typeof ReleaseUnadmittedUploads;

function buildObjectKey(kiloUserId: string, messageUuid: string, attachmentId: string): string {
  return `${kiloUserId}/cloud-agent/${messageUuid}/${attachmentId}.bin`;
}

/** Admit with a random fresh key, as the presign helper does. */
function admit(
  params: Omit<Parameters<typeof AdmitPendingUpload>[0], 'freshObjectKey'>
): Promise<string> {
  return admitPendingUpload({
    ...params,
    freshObjectKey: buildObjectKey(params.kiloUserId, params.messageUuid, crypto.randomUUID()),
  });
}

async function insertPendingRow(values: {
  kiloUserId: string;
  messageUuid: string;
  attachmentId: string;
  expiresAt: string;
  status?: 'pending' | 'linked' | 'released' | 'reaped';
}): Promise<string> {
  const id = crypto.randomUUID();
  await db.insert(cloud_agent_pending_uploads).values({
    id,
    kilo_user_id: values.kiloUserId,
    object_key: buildObjectKey(values.kiloUserId, values.messageUuid, values.attachmentId),
    message_uuid: values.messageUuid,
    attachment_id: values.attachmentId,
    byte_size: 42,
    status: values.status ?? 'pending',
    expires_at: values.expiresAt,
  });
  return id;
}

describe('cloud-agent pending-upload ledger', () => {
  beforeAll(async () => {
    const pendingUploadsModule = await import('./cloud-agent-pending-uploads');
    admitPendingUpload = pendingUploadsModule.admitPendingUpload;
    admitPendingUploads = pendingUploadsModule.admitPendingUploads;
    linkAttachmentsForDispatch = pendingUploadsModule.linkAttachmentsForDispatch;
    updatePendingUploadByteSize = pendingUploadsModule.updatePendingUploadByteSize;
    linkPendingUploads = pendingUploadsModule.linkPendingUploads;
    purgeUserPendingUploads = pendingUploadsModule.purgeUserPendingUploads;
    reapAbandonedUploads = pendingUploadsModule.reapAbandonedUploads;
    reapPendingUploads = pendingUploadsModule.reapPendingUploads;
    releasePendingUploads = pendingUploadsModule.releasePendingUploads;
    releaseUnadmittedUploads = pendingUploadsModule.releaseUnadmittedUploads;
  });

  afterEach(async () => {
    await db
      .delete(cloud_agent_pending_uploads)
      .where(like(cloud_agent_pending_uploads.kilo_user_id, 'ca-user-%'));
    jest.clearAllMocks();
  });

  it('admits exactly the landed file-count bound and rejects the next admit', async () => {
    const kiloUserId = `ca-user-${crypto.randomUUID()}`;
    const messageUuid = crypto.randomUUID();

    for (let i = 0; i < CLOUD_AGENT_ATTACHMENT_MAX_COUNT; i++) {
      await admit({
        kiloUserId,
        messageUuid,
        attachmentId: crypto.randomUUID(),
        objectKey: buildObjectKey(kiloUserId, messageUuid, crypto.randomUUID()),
        byteSize: 42,
      });
    }

    await expect(
      admit({
        kiloUserId,
        messageUuid,
        attachmentId: crypto.randomUUID(),
        objectKey: buildObjectKey(kiloUserId, messageUuid, crypto.randomUUID()),
        byteSize: 42,
      })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: `Maximum ${CLOUD_AGENT_ATTACHMENT_MAX_COUNT} attachments allowed per message`,
    });

    const rows = await db
      .select()
      .from(cloud_agent_pending_uploads)
      .where(
        and(
          eq(cloud_agent_pending_uploads.kilo_user_id, kiloUserId),
          eq(cloud_agent_pending_uploads.message_uuid, messageUuid)
        )
      );
    expect(rows).toHaveLength(CLOUD_AGENT_ATTACHMENT_MAX_COUNT);
  });

  it('rejects an upload above the landed size bound and presigns none', async () => {
    const kiloUserId = `ca-user-${crypto.randomUUID()}`;
    const messageUuid = crypto.randomUUID();

    await expect(
      admit({
        kiloUserId,
        messageUuid,
        attachmentId: crypto.randomUUID(),
        objectKey: buildObjectKey(kiloUserId, messageUuid, crypto.randomUUID()),
        byteSize: CLOUD_AGENT_ATTACHMENT_MAX_SIZE_BYTES + 1,
      })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'Attachment exceeds the maximum size',
    });

    await expect(
      db
        .select()
        .from(cloud_agent_pending_uploads)
        .where(eq(cloud_agent_pending_uploads.kilo_user_id, kiloUserId))
    ).resolves.toHaveLength(0);
  });

  it('rejects negative, fractional, and non-finite sizes without writing a row', async () => {
    const kiloUserId = `ca-user-${crypto.randomUUID()}`;
    const messageUuid = crypto.randomUUID();

    for (const byteSize of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(
        admit({
          kiloUserId,
          messageUuid,
          attachmentId: crypto.randomUUID(),
          objectKey: buildObjectKey(kiloUserId, messageUuid, crypto.randomUUID()),
          byteSize,
        })
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: 'Attachment size is invalid',
      });
    }

    await expect(
      db
        .select()
        .from(cloud_agent_pending_uploads)
        .where(eq(cloud_agent_pending_uploads.kilo_user_id, kiloUserId))
    ).resolves.toHaveLength(0);
  });

  it('refreshes a pending row when the same key is admitted again', async () => {
    const kiloUserId = `ca-user-${crypto.randomUUID()}`;
    const messageUuid = crypto.randomUUID();
    const attachmentId = crypto.randomUUID();
    const objectKey = buildObjectKey(kiloUserId, messageUuid, attachmentId);
    const soon = new Date(Date.now() + 60_000).toISOString();
    await insertPendingRow({ kiloUserId, messageUuid, attachmentId, expiresAt: soon });

    await expect(
      admit({ kiloUserId, messageUuid, attachmentId, objectKey, byteSize: 99 })
    ).resolves.toBe(objectKey);

    const rows = await db
      .select()
      .from(cloud_agent_pending_uploads)
      .where(eq(cloud_agent_pending_uploads.object_key, objectKey));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'pending', byte_size: 99 });
    expect(new Date(rows[0]?.expires_at ?? 0).getTime()).toBeGreaterThan(
      Date.now() + 23 * 60 * 60 * 1000
    );
  });

  it('admits a same-key retry at the file-count bound', async () => {
    const kiloUserId = `ca-user-${crypto.randomUUID()}`;
    const messageUuid = crypto.randomUUID();
    const attachmentIds = Array.from({ length: CLOUD_AGENT_ATTACHMENT_MAX_COUNT }, () =>
      crypto.randomUUID()
    );
    for (const attachmentId of attachmentIds) {
      await admit({
        kiloUserId,
        messageUuid,
        attachmentId,
        objectKey: buildObjectKey(kiloUserId, messageUuid, attachmentId),
        byteSize: 42,
      });
    }

    const retriedId = attachmentIds[0] ?? '';
    await admit({
      kiloUserId,
      messageUuid,
      attachmentId: retriedId,
      objectKey: buildObjectKey(kiloUserId, messageUuid, retriedId),
      byteSize: 42,
    });

    const rows = await db
      .select()
      .from(cloud_agent_pending_uploads)
      .where(eq(cloud_agent_pending_uploads.message_uuid, messageUuid));
    expect(rows).toHaveLength(CLOUD_AGENT_ATTACHMENT_MAX_COUNT);
  });

  it('refreshes a pending row at the per-account ceiling without consuming another slot', async () => {
    const kiloUserId = `ca-user-${crypto.randomUUID()}`;
    const messageUuid = crypto.randomUUID();
    const attachmentId = crypto.randomUUID();
    const objectKey = buildObjectKey(kiloUserId, messageUuid, attachmentId);

    for (let i = 0; i < CLOUD_AGENT_PENDING_UPLOADS_MAX_PER_ACCOUNT; i++) {
      const rowMessageUuid = i === 0 ? messageUuid : crypto.randomUUID();
      const rowAttachmentId = i === 0 ? attachmentId : crypto.randomUUID();
      await admit({
        kiloUserId,
        messageUuid: rowMessageUuid,
        attachmentId: rowAttachmentId,
        objectKey: buildObjectKey(kiloUserId, rowMessageUuid, rowAttachmentId),
        byteSize: 1,
      });
    }

    const retried = await admit({
      kiloUserId,
      messageUuid,
      attachmentId,
      objectKey,
      byteSize: 99,
    });

    expect(retried).toBe(objectKey);
    const rows = await db
      .select()
      .from(cloud_agent_pending_uploads)
      .where(eq(cloud_agent_pending_uploads.kilo_user_id, kiloUserId));
    expect(rows).toHaveLength(CLOUD_AGENT_PENDING_UPLOADS_MAX_PER_ACCOUNT);
    expect(rows.find(row => row.object_key === objectKey)).toMatchObject({
      status: 'pending',
      byte_size: 99,
    });
  });

  it('admits a fresh key after the client released the key before a retry', async () => {
    mockSend.mockResolvedValue({});
    const kiloUserId = `ca-user-${crypto.randomUUID()}`;
    const messageUuid = crypto.randomUUID();
    const attachmentId = crypto.randomUUID();
    const objectKey = buildObjectKey(kiloUserId, messageUuid, attachmentId);
    await admit({ kiloUserId, messageUuid, attachmentId, objectKey, byteSize: 42 });
    await releasePendingUploads(kiloUserId, [objectKey]);

    const admittedKey = await admit({
      kiloUserId,
      messageUuid,
      attachmentId,
      objectKey,
      byteSize: 99,
    });

    expect(admittedKey).not.toBe(objectKey);
    const rows = await db
      .select({
        object_key: cloud_agent_pending_uploads.object_key,
        status: cloud_agent_pending_uploads.status,
        byte_size: cloud_agent_pending_uploads.byte_size,
      })
      .from(cloud_agent_pending_uploads)
      .where(eq(cloud_agent_pending_uploads.message_uuid, messageUuid));
    expect(rows).toEqual(
      expect.arrayContaining([
        { object_key: objectKey, status: 'released', byte_size: 42 },
        { object_key: admittedKey, status: 'pending', byte_size: 99 },
      ])
    );
    expect(rows).toHaveLength(2);
  });

  it('refreshes the fresh-key row when a retry presigns again without a release', async () => {
    mockSend.mockResolvedValue({});
    const kiloUserId = `ca-user-${crypto.randomUUID()}`;
    const messageUuid = crypto.randomUUID();
    const attachmentId = crypto.randomUUID();
    const objectKey = buildObjectKey(kiloUserId, messageUuid, attachmentId);
    for (let i = 1; i < CLOUD_AGENT_ATTACHMENT_MAX_COUNT; i++) {
      const otherId = crypto.randomUUID();
      await admit({
        kiloUserId,
        messageUuid,
        attachmentId: otherId,
        objectKey: buildObjectKey(kiloUserId, messageUuid, otherId),
        byteSize: 1,
      });
    }
    await admit({ kiloUserId, messageUuid, attachmentId, objectKey, byteSize: 42 });
    await releasePendingUploads(kiloUserId, [objectKey]);
    const freshKey = await admit({
      kiloUserId,
      messageUuid,
      attachmentId,
      objectKey,
      byteSize: 42,
    });

    // The release of freshKey failed, so the client retries with the same ids.
    await expect(
      admit({ kiloUserId, messageUuid, attachmentId, objectKey, byteSize: 99 })
    ).resolves.toBe(freshKey);

    const rows = await db
      .select({
        object_key: cloud_agent_pending_uploads.object_key,
        byte_size: cloud_agent_pending_uploads.byte_size,
      })
      .from(cloud_agent_pending_uploads)
      .where(
        and(
          eq(cloud_agent_pending_uploads.attachment_id, attachmentId),
          eq(cloud_agent_pending_uploads.status, 'pending')
        )
      );
    expect(rows).toEqual([{ object_key: freshKey, byte_size: 99 }]);
  });

  it('admits a fresh key when a retry lands while the release still deletes the old object', async () => {
    const kiloUserId = `ca-user-${crypto.randomUUID()}`;
    const messageUuid = crypto.randomUUID();
    const attachmentId = crypto.randomUUID();
    const objectKey = buildObjectKey(kiloUserId, messageUuid, attachmentId);
    await admit({ kiloUserId, messageUuid, attachmentId, objectKey, byteSize: 42 });

    let retryKey: string | undefined;
    mockSend.mockImplementation(async () => {
      retryKey = await admit({ kiloUserId, messageUuid, attachmentId, objectKey, byteSize: 99 });
      return {};
    });
    await releasePendingUploads(kiloUserId, [objectKey]);

    expect(retryKey).toBeDefined();
    expect(retryKey).not.toBe(objectKey);
    expect(sentDeleteKeys()).toEqual([objectKey]);
    const [retryRow] = await db
      .select({ status: cloud_agent_pending_uploads.status })
      .from(cloud_agent_pending_uploads)
      .where(eq(cloud_agent_pending_uploads.object_key, retryKey ?? ''));
    expect(retryRow?.status).toBe('pending');
  });

  it('never re-admits a key already linked to a sent message', async () => {
    const kiloUserId = `ca-user-${crypto.randomUUID()}`;
    const messageUuid = crypto.randomUUID();
    const attachmentId = crypto.randomUUID();
    const objectKey = buildObjectKey(kiloUserId, messageUuid, attachmentId);
    const future = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    await insertPendingRow({
      kiloUserId,
      messageUuid,
      attachmentId,
      expiresAt: future,
      status: 'linked',
    });

    const admittedKey = await admit({
      kiloUserId,
      messageUuid,
      attachmentId,
      objectKey,
      byteSize: 99,
    });

    expect(admittedKey).not.toBe(objectKey);
    const [linkedRow] = await db
      .select()
      .from(cloud_agent_pending_uploads)
      .where(eq(cloud_agent_pending_uploads.object_key, objectKey));
    expect(linkedRow).toMatchObject({ status: 'linked', byte_size: 42 });
  });

  it('links only the supplied object keys and leaves unmatched rows pending', async () => {
    const kiloUserId = `ca-user-${crypto.randomUUID()}`;
    const messageUuid = crypto.randomUUID();
    const attachmentA = crypto.randomUUID();
    const attachmentB = crypto.randomUUID();
    const attachmentC = crypto.randomUUID();
    const future = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();

    const rowA = await insertPendingRow({
      kiloUserId,
      messageUuid,
      attachmentId: attachmentA,
      expiresAt: future,
    });
    const rowB = await insertPendingRow({
      kiloUserId,
      messageUuid,
      attachmentId: attachmentB,
      expiresAt: future,
    });
    const rowC = await insertPendingRow({
      kiloUserId,
      messageUuid,
      attachmentId: attachmentC,
      expiresAt: future,
    });

    await linkPendingUploads(kiloUserId, messageUuid, [
      buildObjectKey(kiloUserId, messageUuid, attachmentA),
      buildObjectKey(kiloUserId, messageUuid, attachmentB),
    ]);

    const linked = await db
      .select({ id: cloud_agent_pending_uploads.id, status: cloud_agent_pending_uploads.status })
      .from(cloud_agent_pending_uploads)
      .where(eq(cloud_agent_pending_uploads.kilo_user_id, kiloUserId));

    const byId = new Map(linked.map(row => [row.id, row.status]));
    expect(byId.get(rowA)).toBe('linked');
    expect(byId.get(rowB)).toBe('linked');
    expect(byId.get(rowC)).toBe('pending');
  });

  it('reaps only expired pending objects and never touches linked rows', async () => {
    mockSend.mockResolvedValue({});
    const kiloUserId = `ca-user-${crypto.randomUUID()}`;
    const messageUuid = crypto.randomUUID();
    const expiredAttachment = crypto.randomUUID();
    const liveAttachment = crypto.randomUUID();
    const linkedAttachment = crypto.randomUUID();
    const expiredKey = buildObjectKey(kiloUserId, messageUuid, expiredAttachment);
    const linkedKey = buildObjectKey(kiloUserId, messageUuid, linkedAttachment);
    const past = new Date(Date.now() - 60_000).toISOString();
    const future = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();

    const expiredRow = await insertPendingRow({
      kiloUserId,
      messageUuid,
      attachmentId: expiredAttachment,
      expiresAt: past,
    });
    const liveRow = await insertPendingRow({
      kiloUserId,
      messageUuid,
      attachmentId: liveAttachment,
      expiresAt: future,
    });
    // A row that linked after presign is expired by timestamp but must never
    // be reaped: the scan only matches 'pending' and 'released'.
    const linkedRow = await insertPendingRow({
      kiloUserId,
      messageUuid,
      attachmentId: linkedAttachment,
      expiresAt: past,
      status: 'linked',
    });

    const summary = await reapAbandonedUploads();

    expect(summary.reaped).toBe(1);
    const sentCommands = mockSend.mock.calls.map(call => call[0]);
    expect(sentCommands.map(command => command.name)).toEqual(['DeleteObjectsCommand']);
    expect(sentCommands[0]?.input).toEqual({
      Bucket: 'attachment-bucket',
      Delete: { Objects: [{ Key: expiredKey }], Quiet: true },
    });
    expect(sentDeleteKeys()).not.toContain(linkedKey);

    const after = await db
      .select({ id: cloud_agent_pending_uploads.id, status: cloud_agent_pending_uploads.status })
      .from(cloud_agent_pending_uploads)
      .where(eq(cloud_agent_pending_uploads.kilo_user_id, kiloUserId));
    const byId = new Map(after.map(row => [row.id, row.status]));
    expect(byId.get(expiredRow)).toBe('reaped');
    expect(byId.get(liveRow)).toBe('pending');
    expect(byId.get(linkedRow)).toBe('linked');
  });

  it('keeps an expired row pending when its object delete fails, so the next run retries it', async () => {
    const kiloUserId = `ca-user-${crypto.randomUUID()}`;
    const messageUuid = crypto.randomUUID();
    const attachmentId = crypto.randomUUID();
    const past = new Date(Date.now() - 60_000).toISOString();

    const expiredRow = await insertPendingRow({
      kiloUserId,
      messageUuid,
      attachmentId,
      expiresAt: past,
    });

    mockSend.mockRejectedValueOnce(new Error('R2 unavailable'));
    const failed = await reapAbandonedUploads();
    expect(failed.reaped).toBe(0);
    expect(
      (
        await db
          .select({ status: cloud_agent_pending_uploads.status })
          .from(cloud_agent_pending_uploads)
          .where(eq(cloud_agent_pending_uploads.id, expiredRow))
      )[0]?.status
    ).toBe('pending');

    mockSend.mockResolvedValue({});
    const retried = await reapAbandonedUploads();
    expect(retried.reaped).toBe(1);
    expect(
      (
        await db
          .select({ status: cloud_agent_pending_uploads.status })
          .from(cloud_agent_pending_uploads)
          .where(eq(cloud_agent_pending_uploads.id, expiredRow))
      )[0]?.status
    ).toBe('reaped');
  });

  it('returns only the failed key of a batch to pending when DeleteObjects reports an error', async () => {
    const kiloUserId = `ca-user-${crypto.randomUUID()}`;
    const messageUuid = crypto.randomUUID();
    const past = new Date(Date.now() - 60_000).toISOString();
    const deletedAttachment = crypto.randomUUID();
    const failedAttachment = crypto.randomUUID();
    const deletedKey = buildObjectKey(kiloUserId, messageUuid, deletedAttachment);
    const failedKey = buildObjectKey(kiloUserId, messageUuid, failedAttachment);

    const deletedRow = await insertPendingRow({
      kiloUserId,
      messageUuid,
      attachmentId: deletedAttachment,
      expiresAt: past,
    });
    const failedRow = await insertPendingRow({
      kiloUserId,
      messageUuid,
      attachmentId: failedAttachment,
      expiresAt: past,
    });

    mockSend.mockResolvedValue({
      Errors: [{ Key: failedKey, Code: 'InternalError', Message: 'R2 unavailable' }],
    });

    expect(await reapAbandonedUploads()).toEqual({ reaped: 1 });
    expect(sentDeleteKeys().sort()).toEqual([deletedKey, failedKey].sort());

    const afterFirstRun = await db
      .select({ id: cloud_agent_pending_uploads.id, status: cloud_agent_pending_uploads.status })
      .from(cloud_agent_pending_uploads)
      .where(inArray(cloud_agent_pending_uploads.id, [deletedRow, failedRow]));
    const statusById = new Map(afterFirstRun.map(row => [row.id, row.status]));
    expect(statusById.get(deletedRow)).toBe('reaped');
    expect(statusById.get(failedRow)).toBe('pending');

    mockSend.mockClear();
    mockSend.mockResolvedValue({});
    expect(await reapAbandonedUploads()).toEqual({ reaped: 1 });
    expect(sentDeleteKeys()).toEqual([failedKey]);
    expect(
      (
        await db
          .select({ status: cloud_agent_pending_uploads.status })
          .from(cloud_agent_pending_uploads)
          .where(eq(cloud_agent_pending_uploads.id, failedRow))
      )[0]?.status
    ).toBe('reaped');
  });

  it('admits at most the file-count bound when presigns for one message race', async () => {
    const kiloUserId = `ca-user-${crypto.randomUUID()}`;
    const messageUuid = crypto.randomUUID();

    const results = await Promise.allSettled(
      Array.from({ length: CLOUD_AGENT_ATTACHMENT_MAX_COUNT + 3 }, () =>
        admit({
          kiloUserId,
          messageUuid,
          attachmentId: crypto.randomUUID(),
          objectKey: buildObjectKey(kiloUserId, messageUuid, crypto.randomUUID()),
          byteSize: 1,
        })
      )
    );

    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(
      CLOUD_AGENT_ATTACHMENT_MAX_COUNT
    );
    await expect(
      db
        .select()
        .from(cloud_agent_pending_uploads)
        .where(eq(cloud_agent_pending_uploads.kilo_user_id, kiloUserId))
    ).resolves.toHaveLength(CLOUD_AGENT_ATTACHMENT_MAX_COUNT);
  });

  it('counts pending rows across every message against the per-account bound', async () => {
    const kiloUserId = `ca-user-${crypto.randomUUID()}`;

    // One pending row per distinct message, up to the account bound.
    for (let i = 0; i < CLOUD_AGENT_PENDING_UPLOADS_MAX_PER_ACCOUNT; i++) {
      const messageUuid = crypto.randomUUID();
      await admit({
        kiloUserId,
        messageUuid,
        attachmentId: crypto.randomUUID(),
        objectKey: buildObjectKey(kiloUserId, messageUuid, crypto.randomUUID()),
        byteSize: 1,
      });
    }

    // A fresh message uuid starts at zero for the per-message count; the
    // account-wide count is what rejects the next presign.
    const freshMessageUuid = crypto.randomUUID();
    await expect(
      admit({
        kiloUserId,
        messageUuid: freshMessageUuid,
        attachmentId: crypto.randomUUID(),
        objectKey: buildObjectKey(kiloUserId, freshMessageUuid, crypto.randomUUID()),
        byteSize: 1,
      })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: `Maximum ${CLOUD_AGENT_PENDING_UPLOADS_MAX_PER_ACCOUNT} uploads allowed per account`,
    });

    // Another account is unaffected.
    const otherUserId = `ca-user-${crypto.randomUUID()}`;
    await expect(
      admit({
        kiloUserId: otherUserId,
        messageUuid: freshMessageUuid,
        attachmentId: crypto.randomUUID(),
        objectKey: buildObjectKey(otherUserId, freshMessageUuid, crypto.randomUUID()),
        byteSize: 1,
      })
    ).resolves.toBeDefined();
  });

  it('applies the per-account ceiling when one attachment id repeats', async () => {
    const kiloUserId = `ca-user-${crypto.randomUUID()}`;
    const attachmentId = crypto.randomUUID();

    for (let i = 0; i < CLOUD_AGENT_PENDING_UPLOADS_MAX_PER_ACCOUNT; i++) {
      const messageUuid = crypto.randomUUID();
      await admitPendingUpload({
        kiloUserId,
        messageUuid,
        attachmentId,
        objectKey: buildObjectKey(kiloUserId, messageUuid, attachmentId),
        freshObjectKey: buildObjectKey(kiloUserId, messageUuid, crypto.randomUUID()),
        byteSize: 1,
      });
    }

    const freshMessageUuid = crypto.randomUUID();
    await expect(
      admitPendingUpload({
        kiloUserId,
        messageUuid: freshMessageUuid,
        attachmentId,
        objectKey: buildObjectKey(kiloUserId, freshMessageUuid, attachmentId),
        freshObjectKey: buildObjectKey(kiloUserId, freshMessageUuid, crypto.randomUUID()),
        byteSize: 1,
      })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: `Maximum ${CLOUD_AGENT_PENDING_UPLOADS_MAX_PER_ACCOUNT} uploads allowed per account`,
    });
  });

  it('purgeUserPendingUploads deletes objects for the caller across row statuses', async () => {
    mockSend.mockResolvedValue({});
    const kiloUserId = `ca-user-${crypto.randomUUID()}`;
    const otherUserId = `ca-user-${crypto.randomUUID()}`;
    const messageUuid = crypto.randomUUID();
    const future = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();

    const pendingAttachment = crypto.randomUUID();
    const linkedAttachment = crypto.randomUUID();
    const otherUserAttachment = crypto.randomUUID();

    const pendingRow = await insertPendingRow({
      kiloUserId,
      messageUuid,
      attachmentId: pendingAttachment,
      expiresAt: future,
    });
    const linkedRow = await insertPendingRow({
      kiloUserId,
      messageUuid,
      attachmentId: linkedAttachment,
      expiresAt: future,
      status: 'linked',
    });
    const otherUserRow = await insertPendingRow({
      kiloUserId: otherUserId,
      messageUuid,
      attachmentId: otherUserAttachment,
      expiresAt: future,
    });

    await purgeUserPendingUploads(kiloUserId);

    const deletedKeys = sentDeleteKeys();
    expect(deletedKeys).toHaveLength(2);
    expect(deletedKeys).toContain(buildObjectKey(kiloUserId, messageUuid, pendingAttachment));
    expect(deletedKeys).toContain(buildObjectKey(kiloUserId, messageUuid, linkedAttachment));

    const remaining = await db
      .select({ id: cloud_agent_pending_uploads.id, status: cloud_agent_pending_uploads.status })
      .from(cloud_agent_pending_uploads);
    const byId = new Map(remaining.map(row => [row.id, row.status]));

    expect(byId.get(pendingRow)).toBe('reaped');
    expect(byId.get(linkedRow)).toBe('reaped');
    expect(byId.get(otherUserRow)).toBe('pending');
  });

  it('purgeUserPendingUploads keeps claiming until every row is done, batch by batch', async () => {
    mockSend.mockResolvedValue({});
    const kiloUserId = `ca-user-${crypto.randomUUID()}`;
    const messageUuid = crypto.randomUUID();
    const future = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();

    // More rows than one purge batch, so the loop must make several passes.
    const attachments = Array.from({ length: CLOUD_AGENT_PENDING_UPLOAD_PURGE_BATCH + 3 }, () =>
      crypto.randomUUID()
    );
    await db.insert(cloud_agent_pending_uploads).values(
      attachments.map((attachmentId, index) => ({
        id: crypto.randomUUID(),
        kilo_user_id: kiloUserId,
        object_key: buildObjectKey(kiloUserId, messageUuid, attachmentId),
        message_uuid: messageUuid,
        attachment_id: attachmentId,
        byte_size: 42,
        status: index % 2 === 0 ? ('pending' as const) : ('linked' as const),
        expires_at: future,
      }))
    );

    await purgeUserPendingUploads(kiloUserId);

    const deletedKeys = sentDeleteKeys();
    expect(deletedKeys).toHaveLength(attachments.length);

    const remaining = await db
      .select({ id: cloud_agent_pending_uploads.id, status: cloud_agent_pending_uploads.status })
      .from(cloud_agent_pending_uploads)
      .where(eq(cloud_agent_pending_uploads.kilo_user_id, kiloUserId));
    expect(remaining.map(row => row.status)).toEqual(
      Array.from({ length: attachments.length }, () => 'reaped')
    );
  }, 30_000);

  it('purgeUserPendingUploads completes the retry sweep', async () => {
    const kiloUserId = `ca-user-${crypto.randomUUID()}`;
    const messageUuid = crypto.randomUUID();
    const future = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    const attachments = Array.from({ length: CLOUD_AGENT_PENDING_UPLOAD_PURGE_BATCH + 3 }, () =>
      crypto.randomUUID()
    );
    const keys = attachments.map(id => buildObjectKey(kiloUserId, messageUuid, id));
    await db.insert(cloud_agent_pending_uploads).values(
      attachments.map((attachmentId, index) => ({
        id: crypto.randomUUID(),
        kilo_user_id: kiloUserId,
        object_key: keys[index],
        message_uuid: messageUuid,
        attachment_id: attachmentId,
        byte_size: 42,
        status: 'linked' as const,
        expires_at: future,
      }))
    );
    const attempts = new Map<string, number>();
    mockSend.mockImplementation(async command => {
      let shouldFail = false;
      for (const { Key } of command.input.Delete.Objects) {
        const attempt = (attempts.get(Key) ?? 0) + 1;
        attempts.set(Key, attempt);
        if (attempt === 1) shouldFail = true;
      }
      if (shouldFail) throw new Error('R2 unavailable');
      return {};
    });

    await purgeUserPendingUploads(kiloUserId);

    expect(keys.map(key => attempts.get(key))).toEqual(keys.map(() => 2));
    const remaining = await db
      .select({ status: cloud_agent_pending_uploads.status })
      .from(cloud_agent_pending_uploads)
      .where(eq(cloud_agent_pending_uploads.kilo_user_id, kiloUserId));
    expect(remaining.map(row => row.status)).toEqual(keys.map(() => 'reaped'));
  }, 30_000);

  it('purgeUserPendingUploads retains actionable cleanup records', async () => {
    const kiloUserId = `ca-user-${crypto.randomUUID()}`;
    const messageUuid = crypto.randomUUID();
    const attachmentId = crypto.randomUUID();
    const objectKey = buildObjectKey(kiloUserId, messageUuid, attachmentId);
    const rowId = await insertPendingRow({
      kiloUserId,
      messageUuid,
      attachmentId,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      status: 'linked',
    });
    mockSend.mockRejectedValue(new Error('R2 unavailable'));

    await expect(purgeUserPendingUploads(kiloUserId)).rejects.toThrow(
      'Cloud Agent attachment cleanup incomplete'
    );

    expect(sentDeleteKeys()).toEqual([objectKey, objectKey]);
    expect(
      await db
        .select({ id: cloud_agent_pending_uploads.id, status: cloud_agent_pending_uploads.status })
        .from(cloud_agent_pending_uploads)
        .where(eq(cloud_agent_pending_uploads.kilo_user_id, kiloUserId))
    ).toEqual([{ id: rowId, status: 'pending' }]);

    mockSend.mockResolvedValue({});
    await purgeUserPendingUploads(kiloUserId);
    expect(
      await db
        .select({ status: cloud_agent_pending_uploads.status })
        .from(cloud_agent_pending_uploads)
        .where(eq(cloud_agent_pending_uploads.id, rowId))
    ).toEqual([{ status: 'reaped' }]);
  });

  it('releasePendingUploads deletes only the caller pending object and leaves linked and other-user rows', async () => {
    mockSend.mockResolvedValue({});
    const kiloUserId = `ca-user-${crypto.randomUUID()}`;
    const otherUserId = `ca-user-${crypto.randomUUID()}`;
    const messageUuid = crypto.randomUUID();
    const future = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();

    const releasedAttachment = crypto.randomUUID();
    const keptPendingAttachment = crypto.randomUUID();
    const linkedAttachment = crypto.randomUUID();
    const otherUserAttachment = crypto.randomUUID();

    const releasedRow = await insertPendingRow({
      kiloUserId,
      messageUuid,
      attachmentId: releasedAttachment,
      expiresAt: future,
    });
    const keptPendingRow = await insertPendingRow({
      kiloUserId,
      messageUuid,
      attachmentId: keptPendingAttachment,
      expiresAt: future,
    });
    const linkedRow = await insertPendingRow({
      kiloUserId,
      messageUuid,
      attachmentId: linkedAttachment,
      expiresAt: future,
      status: 'linked',
    });
    const otherUserRow = await insertPendingRow({
      kiloUserId: otherUserId,
      messageUuid,
      attachmentId: otherUserAttachment,
      expiresAt: future,
    });

    await releasePendingUploads(kiloUserId, [
      buildObjectKey(kiloUserId, messageUuid, releasedAttachment),
      // Linked row belongs to the caller but must survive (status predicate).
      buildObjectKey(kiloUserId, messageUuid, linkedAttachment),
      // Other user's pending row must survive (owner predicate).
      buildObjectKey(otherUserId, messageUuid, otherUserAttachment),
    ]);

    // The released object is gone from the bucket, and only its row leaves the
    // quota: a delete of the linked or the other user's key would strand a live
    // attachment.
    const deletedKeys = sentDeleteKeys();
    expect(deletedKeys).toEqual([buildObjectKey(kiloUserId, messageUuid, releasedAttachment)]);

    const remaining = await db
      .select({ id: cloud_agent_pending_uploads.id, status: cloud_agent_pending_uploads.status })
      .from(cloud_agent_pending_uploads);
    const byId = new Map(remaining.map(row => [row.id, row.status]));

    expect(byId.get(releasedRow)).toBe('released');
    expect(byId.get(keptPendingRow)).toBe('pending');
    expect(byId.get(linkedRow)).toBe('linked');
    expect(byId.get(otherUserRow)).toBe('pending');
  });

  it('moves a released row out of pending before deleting its R2 object', async () => {
    const kiloUserId = `ca-user-${crypto.randomUUID()}`;
    const messageUuid = crypto.randomUUID();
    const attachment = crypto.randomUUID();
    const objectKey = buildObjectKey(kiloUserId, messageUuid, attachment);
    const future = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();

    await insertPendingRow({
      kiloUserId,
      messageUuid,
      attachmentId: attachment,
      expiresAt: future,
    });

    // The row must already be claimed when the object delete runs. An
    // unclaimed select would still show 'pending' here, leaving a window for
    // linkPendingUploads to flip the row after the object is gone.
    const statusesAtDelete: (string | undefined)[] = [];
    mockSend.mockImplementation(async () => {
      const rows = await db
        .select({ status: cloud_agent_pending_uploads.status })
        .from(cloud_agent_pending_uploads)
        .where(eq(cloud_agent_pending_uploads.object_key, objectKey));
      statusesAtDelete.push(rows[0]?.status);
      return {};
    });

    await releasePendingUploads(kiloUserId, [objectKey]);

    expect(statusesAtDelete).toEqual(['released']);
  });

  it('keeps a failed reservation released while its delete runs and after the delete fails', async () => {
    const kiloUserId = `ca-user-${crypto.randomUUID()}`;
    const future = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    const messageUuid = crypto.randomUUID();
    const attachmentId = crypto.randomUUID();
    const objectKey = buildObjectKey(kiloUserId, messageUuid, attachmentId);
    const rowId = await insertPendingRow({
      kiloUserId,
      messageUuid,
      attachmentId,
      expiresAt: future,
    });
    await db.insert(cloud_agent_pending_uploads).values(
      Array.from({ length: CLOUD_AGENT_PENDING_UPLOADS_MAX_PER_ACCOUNT - 1 }, () => {
        const rowMessage = crypto.randomUUID();
        const rowAttachment = crypto.randomUUID();
        return {
          id: crypto.randomUUID(),
          kilo_user_id: kiloUserId,
          object_key: buildObjectKey(kiloUserId, rowMessage, rowAttachment),
          message_uuid: rowMessage,
          attachment_id: rowAttachment,
          byte_size: 1,
          status: 'pending' as const,
          expires_at: future,
        };
      })
    );

    const hold = Promise.withResolvers<unknown>();
    mockSend.mockImplementationOnce(() => hold.promise);
    const reaping = reapPendingUploads(kiloUserId, [objectKey]);

    const deadline = Date.now() + 5_000;
    while (mockSend.mock.calls.length === 0 && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(
      (
        await db
          .select({ status: cloud_agent_pending_uploads.status })
          .from(cloud_agent_pending_uploads)
          .where(eq(cloud_agent_pending_uploads.id, rowId))
      )[0]?.status
    ).toBe('released');

    // The row still holds its per-account slot while the delete is in flight,
    // so no admission can consume it and end up over the ceiling on failure.
    const freshMessage = crypto.randomUUID();
    const freshAttachment = crypto.randomUUID();
    await expect(
      admit({
        kiloUserId,
        messageUuid: freshMessage,
        attachmentId: freshAttachment,
        objectKey: buildObjectKey(kiloUserId, freshMessage, freshAttachment),
        byteSize: 1,
      })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: `Maximum ${CLOUD_AGENT_PENDING_UPLOADS_MAX_PER_ACCOUNT} uploads allowed per account`,
    });

    hold.reject(new Error('R2 unavailable'));
    await reaping;

    expect(
      (
        await db
          .select({ status: cloud_agent_pending_uploads.status })
          .from(cloud_agent_pending_uploads)
          .where(eq(cloud_agent_pending_uploads.id, rowId))
      )[0]?.status
    ).toBe('released');
  });

  it('leaves a released row released when its object delete fails so the reaper retries it', async () => {
    const kiloUserId = `ca-user-${crypto.randomUUID()}`;
    const messageUuid = crypto.randomUUID();
    const attachment = crypto.randomUUID();
    const objectKey = buildObjectKey(kiloUserId, messageUuid, attachment);
    const future = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();

    const row = await insertPendingRow({
      kiloUserId,
      messageUuid,
      attachmentId: attachment,
      expiresAt: future,
    });

    mockSend.mockRejectedValueOnce(new Error('R2 unavailable'));
    await releasePendingUploads(kiloUserId, [objectKey]);

    // The object survived the failed delete, so the row stays 'released' and
    // the reaper, which deletes in every non-linked state, retries it.
    expect(
      (
        await db
          .select({ status: cloud_agent_pending_uploads.status })
          .from(cloud_agent_pending_uploads)
          .where(eq(cloud_agent_pending_uploads.id, row))
      )[0]?.status
    ).toBe('released');
  });

  it('moves an expired row out of pending before deleting its object', async () => {
    const kiloUserId = `ca-user-${crypto.randomUUID()}`;
    const messageUuid = crypto.randomUUID();
    const attachment = crypto.randomUUID();
    const objectKey = buildObjectKey(kiloUserId, messageUuid, attachment);
    const past = new Date(Date.now() - 60_000).toISOString();

    await insertPendingRow({
      kiloUserId,
      messageUuid,
      attachmentId: attachment,
      expiresAt: past,
    });

    // A row picked by the reaper must be out of 'pending' before DeleteObject
    // runs, so a caller that links afterwards reads 'reaped' and refuses the
    // dispatch instead of promising an object that is gone.
    const statusesAtDelete: (string | undefined)[] = [];
    mockSend.mockImplementation(async () => {
      const rows = await db
        .select({ status: cloud_agent_pending_uploads.status })
        .from(cloud_agent_pending_uploads)
        .where(eq(cloud_agent_pending_uploads.object_key, objectKey));
      statusesAtDelete.push(rows[0]?.status);
      return {};
    });

    await reapAbandonedUploads();

    expect(statusesAtDelete).toEqual(['reaped']);
  });

  it('keeps a linked attachment object when the reaper runs afterwards', async () => {
    const kiloUserId = `ca-user-${crypto.randomUUID()}`;
    const messageUuid = crypto.randomUUID();
    const attachment = crypto.randomUUID();
    const objectKey = buildObjectKey(kiloUserId, messageUuid, attachment);
    const past = new Date(Date.now() - 60_000).toISOString();
    mockSend.mockResolvedValue({});

    const row = await insertPendingRow({
      kiloUserId,
      messageUuid,
      attachmentId: attachment,
      expiresAt: past,
    });

    const linked = await linkPendingUploads(kiloUserId, messageUuid, [objectKey]);
    expect(linked).toEqual({ linkedObjectKeys: [objectKey], unlinkedObjectKeys: [] });

    const summary = await reapAbandonedUploads();

    expect(summary.reaped).toBe(0);
    expect(mockSend).not.toHaveBeenCalled();
    const [after] = await db
      .select({ status: cloud_agent_pending_uploads.status })
      .from(cloud_agent_pending_uploads)
      .where(eq(cloud_agent_pending_uploads.id, row));
    expect(after?.status).toBe('linked');
  });

  it('returns only the unadmitted message rows to pending and leaves another message linked', async () => {
    const kiloUserId = `ca-user-${crypto.randomUUID()}`;
    const unadmittedMessage = crypto.randomUUID();
    const otherMessage = crypto.randomUUID();
    const unadmittedAttachment = crypto.randomUUID();
    const otherAttachment = crypto.randomUUID();
    const future = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();

    const unadmittedRow = await insertPendingRow({
      kiloUserId,
      messageUuid: unadmittedMessage,
      attachmentId: unadmittedAttachment,
      expiresAt: future,
      status: 'linked',
    });
    const otherRow = await insertPendingRow({
      kiloUserId,
      messageUuid: otherMessage,
      attachmentId: otherAttachment,
      expiresAt: future,
      status: 'linked',
    });

    const released = await releaseUnadmittedUploads(kiloUserId, unadmittedMessage, [
      buildObjectKey(kiloUserId, unadmittedMessage, unadmittedAttachment),
    ]);

    expect(released).toBe(1);
    const rows = await db
      .select({ id: cloud_agent_pending_uploads.id, status: cloud_agent_pending_uploads.status })
      .from(cloud_agent_pending_uploads)
      .where(inArray(cloud_agent_pending_uploads.id, [unadmittedRow, otherRow]));
    const statusById = new Map(rows.map(row => [row.id, row.status]));
    expect(statusById.get(unadmittedRow)).toBe('pending');
    expect(statusById.get(otherRow)).toBe('linked');
  });

  it('lets the reaper reclaim a returned row once its lease lapses', async () => {
    const kiloUserId = `ca-user-${crypto.randomUUID()}`;
    const messageUuid = crypto.randomUUID();
    const attachment = crypto.randomUUID();
    const past = new Date(Date.now() - 60_000).toISOString();
    mockSend.mockResolvedValue({});

    const row = await insertPendingRow({
      kiloUserId,
      messageUuid,
      attachmentId: attachment,
      expiresAt: past,
      status: 'linked',
    });

    await releaseUnadmittedUploads(kiloUserId, messageUuid, [
      buildObjectKey(kiloUserId, messageUuid, attachment),
    ]);
    const summary = await reapAbandonedUploads();

    expect(summary.reaped).toBe(1);
    const [after] = await db
      .select({ status: cloud_agent_pending_uploads.status })
      .from(cloud_agent_pending_uploads)
      .where(eq(cloud_agent_pending_uploads.id, row));
    expect(after?.status).toBe('reaped');
  });

  it('reports the attachment row a reaper claim took first and does not link it', async () => {
    const kiloUserId = `ca-user-${crypto.randomUUID()}`;
    const messageUuid = crypto.randomUUID();
    const attachment = crypto.randomUUID();
    const objectKey = buildObjectKey(kiloUserId, messageUuid, attachment);
    const past = new Date(Date.now() - 60_000).toISOString();
    mockSend.mockResolvedValue({});

    const row = await insertPendingRow({
      kiloUserId,
      messageUuid,
      attachmentId: attachment,
      expiresAt: past,
    });

    await reapAbandonedUploads();

    const linked = await linkPendingUploads(kiloUserId, messageUuid, [objectKey]);
    expect(linked).toEqual({ linkedObjectKeys: [], unlinkedObjectKeys: [objectKey] });
    const [after] = await db
      .select({ status: cloud_agent_pending_uploads.status })
      .from(cloud_agent_pending_uploads)
      .where(eq(cloud_agent_pending_uploads.id, row));
    expect(after?.status).toBe('reaped');
  });

  it('does not reap a lease a retry refreshes before the claim runs', async () => {
    const kiloUserId = `ca-user-${crypto.randomUUID()}`;
    const messageUuid = crypto.randomUUID();
    const attachment = crypto.randomUUID();
    const past = new Date(Date.now() - 60_000).toISOString();
    const future = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    mockSend.mockResolvedValue({});

    const row = await insertPendingRow({
      kiloUserId,
      messageUuid,
      attachmentId: attachment,
      expiresAt: past,
    });

    const hold = Promise.withResolvers<void>();
    const refreshed = Promise.withResolvers<void>();

    // The retry presign extends the lease while the reaper is already running.
    // Whichever statement reaches the row first, the lease re-check in the
    // claim keeps the object; only an expired row may be deleted.
    const refreshing = db.transaction(async tx => {
      await tx
        .update(cloud_agent_pending_uploads)
        .set({ expires_at: future })
        .where(eq(cloud_agent_pending_uploads.id, row));
      refreshed.resolve();
      await hold.promise;
    });

    await refreshed.promise;
    const reaping = reapAbandonedUploads();
    hold.resolve();
    await refreshing;

    expect(await reaping).toEqual({ reaped: 0 });
    expect(mockSend).not.toHaveBeenCalled();
    const [after] = await db
      .select({ status: cloud_agent_pending_uploads.status })
      .from(cloud_agent_pending_uploads)
      .where(eq(cloud_agent_pending_uploads.id, row));
    expect(after?.status).toBe('pending');
  });

  it('links a message attachment row before dispatch and tolerates a key with no row', async () => {
    const kiloUserId = `ca-user-${crypto.randomUUID()}`;
    const messageUuid = crypto.randomUUID();
    const attachment = crypto.randomUUID();
    const legacyFile = `${crypto.randomUUID()}.pdf`;
    const future = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();

    const row = await insertPendingRow({
      kiloUserId,
      messageUuid,
      attachmentId: attachment,
      expiresAt: future,
    });

    const linkedKeys = await linkAttachmentsForDispatch(kiloUserId, {
      path: messageUuid,
      files: [`${attachment}.bin`, legacyFile],
    });

    expect(linkedKeys).toEqual([buildObjectKey(kiloUserId, messageUuid, attachment)]);

    const [after] = await db
      .select({ status: cloud_agent_pending_uploads.status })
      .from(cloud_agent_pending_uploads)
      .where(eq(cloud_agent_pending_uploads.id, row));
    expect(after?.status).toBe('linked');
  });

  it('links nothing for a dispatch whose rows an earlier send already holds', async () => {
    const kiloUserId = `ca-user-${crypto.randomUUID()}`;
    const messageUuid = crypto.randomUUID();
    const attachment = crypto.randomUUID();
    const future = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();

    const row = await insertPendingRow({
      kiloUserId,
      messageUuid,
      attachmentId: attachment,
      expiresAt: future,
      status: 'linked',
    });

    // The composer reuses one attachment path across sends, so a second send
    // finds the rows of the first one already linked and links none of them.
    const linkedKeys = await linkAttachmentsForDispatch(kiloUserId, {
      path: messageUuid,
      files: [`${attachment}.bin`],
    });

    expect(linkedKeys).toEqual([]);
    const [after] = await db
      .select({ status: cloud_agent_pending_uploads.status })
      .from(cloud_agent_pending_uploads)
      .where(eq(cloud_agent_pending_uploads.id, row));
    expect(after?.status).toBe('linked');
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('leaves every row of a refused message reapable', async () => {
    const kiloUserId = `ca-user-${crypto.randomUUID()}`;
    const messageUuid = crypto.randomUUID();
    const readyAttachment = crypto.randomUUID();
    const goneAttachment = crypto.randomUUID();
    const future = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    const past = new Date(Date.now() - 60_000).toISOString();

    const readyRow = await insertPendingRow({
      kiloUserId,
      messageUuid,
      attachmentId: readyAttachment,
      expiresAt: future,
    });
    await insertPendingRow({
      kiloUserId,
      messageUuid,
      attachmentId: goneAttachment,
      expiresAt: past,
      status: 'reaped',
    });

    await expect(
      linkAttachmentsForDispatch(kiloUserId, {
        path: messageUuid,
        files: [`${readyAttachment}.bin`, `${goneAttachment}.bin`],
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    const [after] = await db
      .select({ status: cloud_agent_pending_uploads.status })
      .from(cloud_agent_pending_uploads)
      .where(eq(cloud_agent_pending_uploads.id, readyRow));
    expect(after?.status).toBe('pending');
  });

  it('leases a released row to the presigned-URL TTL and deletes its object once', async () => {
    mockSend.mockResolvedValue({});
    const kiloUserId = `ca-user-${crypto.randomUUID()}`;
    const messageUuid = crypto.randomUUID();
    const attachment = crypto.randomUUID();
    const objectKey = buildObjectKey(kiloUserId, messageUuid, attachment);
    const row = await insertPendingRow({
      kiloUserId,
      messageUuid,
      attachmentId: attachment,
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    });

    const before = Date.now();
    await releasePendingUploads(kiloUserId, [objectKey]);
    const after = Date.now();

    const [released] = await db
      .select({
        status: cloud_agent_pending_uploads.status,
        object_key: cloud_agent_pending_uploads.object_key,
        expires_at: cloud_agent_pending_uploads.expires_at,
      })
      .from(cloud_agent_pending_uploads)
      .where(eq(cloud_agent_pending_uploads.id, row));

    expect(released?.status).toBe('released');
    expect(released?.object_key).toBe(objectKey);
    const leaseMs = new Date(released?.expires_at ?? 0).getTime();
    const ttlMs = CLOUD_AGENT_ATTACHMENT_PRESIGNED_URL_EXPIRY_SECONDS * 1000;
    expect(leaseMs).toBeGreaterThanOrEqual(before + ttlMs - 5_000);
    expect(leaseMs).toBeLessThanOrEqual(after + ttlMs + 5_000);
    expect(leaseMs).toBeLessThan(before + 60 * 60 * 1000);
    expect(sentDeleteKeys()).toEqual([objectKey]);
  });

  it('leaves a released row alone until its lease lapses, then reaps it', async () => {
    mockSend.mockResolvedValue({});
    const kiloUserId = `ca-user-${crypto.randomUUID()}`;
    const messageUuid = crypto.randomUUID();
    const attachment = crypto.randomUUID();
    const objectKey = buildObjectKey(kiloUserId, messageUuid, attachment);
    const liveLease = new Date(
      Date.now() + CLOUD_AGENT_ATTACHMENT_PRESIGNED_URL_EXPIRY_SECONDS * 1000
    ).toISOString();
    const row = await insertPendingRow({
      kiloUserId,
      messageUuid,
      attachmentId: attachment,
      expiresAt: liveLease,
      status: 'released',
    });

    // A PUT that lands inside the presigned-URL window keeps the object
    // attributable, so the reaper must not delete it yet.
    expect(await reapAbandonedUploads()).toEqual({ reaped: 0 });
    expect(mockSend).not.toHaveBeenCalled();

    // The lease lapses and the late PUT left an object behind.
    await db
      .update(cloud_agent_pending_uploads)
      .set({ expires_at: new Date(Date.now() - 60_000).toISOString() })
      .where(eq(cloud_agent_pending_uploads.id, row));

    expect(await reapAbandonedUploads()).toEqual({ reaped: 1 });
    expect(sentDeleteKeys()).toEqual([objectKey]);
    const [after] = await db
      .select({ status: cloud_agent_pending_uploads.status })
      .from(cloud_agent_pending_uploads)
      .where(eq(cloud_agent_pending_uploads.id, row));
    expect(after?.status).toBe('reaped');
  });

  it('purges a released row and leaves no row in a live state', async () => {
    mockSend.mockResolvedValue({});
    const kiloUserId = `ca-user-${crypto.randomUUID()}`;
    const messageUuid = crypto.randomUUID();
    const attachment = crypto.randomUUID();
    const objectKey = buildObjectKey(kiloUserId, messageUuid, attachment);
    const row = await insertPendingRow({
      kiloUserId,
      messageUuid,
      attachmentId: attachment,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      status: 'released',
    });

    await expect(purgeUserPendingUploads(kiloUserId)).resolves.toBeUndefined();

    expect(sentDeleteKeys()).toEqual([objectKey]);
    expect(
      await db
        .select({ id: cloud_agent_pending_uploads.id, status: cloud_agent_pending_uploads.status })
        .from(cloud_agent_pending_uploads)
        .where(eq(cloud_agent_pending_uploads.id, row))
    ).toEqual([{ id: row, status: 'reaped' }]);
  });

  it('counts a released row against the per-account ceiling but not the per-message ceiling', async () => {
    mockSend.mockResolvedValue({});

    // Per message: fill the file-count bound, release one, admit one more.
    const kiloUserId = `ca-user-${crypto.randomUUID()}`;
    const messageUuid = crypto.randomUUID();
    const firstId = crypto.randomUUID();
    const firstKey = buildObjectKey(kiloUserId, messageUuid, firstId);
    await admit({
      kiloUserId,
      messageUuid,
      attachmentId: firstId,
      objectKey: firstKey,
      byteSize: 1,
    });
    for (let i = 1; i < CLOUD_AGENT_ATTACHMENT_MAX_COUNT; i++) {
      await admit({
        kiloUserId,
        messageUuid,
        attachmentId: crypto.randomUUID(),
        objectKey: buildObjectKey(kiloUserId, messageUuid, crypto.randomUUID()),
        byteSize: 1,
      });
    }
    await releasePendingUploads(kiloUserId, [firstKey]);

    const replacementId = crypto.randomUUID();
    await expect(
      admit({
        kiloUserId,
        messageUuid,
        attachmentId: replacementId,
        objectKey: buildObjectKey(kiloUserId, messageUuid, replacementId),
        byteSize: 1,
      })
    ).resolves.toBeDefined();

    // Per account: fill the bound across distinct messages with one released
    // row. A fresh message's admit and a same-attachment retry both count the
    // released row until the reaper marks it reaped.
    const accountUserId = `ca-user-${crypto.randomUUID()}`;
    const future = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    const past = new Date(Date.now() - 60_000).toISOString();
    const releasedMessage = crypto.randomUUID();
    const releasedAttachmentId = crypto.randomUUID();
    const releasedKey = buildObjectKey(accountUserId, releasedMessage, releasedAttachmentId);
    const releasedRowId = crypto.randomUUID();
    const accountRows = Array.from(
      { length: CLOUD_AGENT_PENDING_UPLOADS_MAX_PER_ACCOUNT },
      (_, i) => {
        const rowMessage = i === 0 ? releasedMessage : crypto.randomUUID();
        const rowAttachment = i === 0 ? releasedAttachmentId : crypto.randomUUID();
        return {
          id: i === 0 ? releasedRowId : crypto.randomUUID(),
          kilo_user_id: accountUserId,
          object_key: buildObjectKey(accountUserId, rowMessage, rowAttachment),
          message_uuid: rowMessage,
          attachment_id: rowAttachment,
          byte_size: 1,
          status: i === 0 ? ('released' as const) : ('pending' as const),
          expires_at: future,
        };
      }
    );
    await db.insert(cloud_agent_pending_uploads).values(accountRows);

    const accountMessage = crypto.randomUUID();
    await expect(
      admit({
        kiloUserId: accountUserId,
        messageUuid: accountMessage,
        attachmentId: crypto.randomUUID(),
        objectKey: buildObjectKey(accountUserId, accountMessage, crypto.randomUUID()),
        byteSize: 1,
      })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: `Maximum ${CLOUD_AGENT_PENDING_UPLOADS_MAX_PER_ACCOUNT} uploads allowed per account`,
    });

    await expect(
      admit({
        kiloUserId: accountUserId,
        messageUuid: releasedMessage,
        attachmentId: releasedAttachmentId,
        objectKey: releasedKey,
        byteSize: 1,
      })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: `Maximum ${CLOUD_AGENT_PENDING_UPLOADS_MAX_PER_ACCOUNT} uploads allowed per account`,
    });

    // Reaping the lapsed released row frees the per-account slot.
    await db
      .update(cloud_agent_pending_uploads)
      .set({ expires_at: past })
      .where(eq(cloud_agent_pending_uploads.id, releasedRowId));
    expect(await reapAbandonedUploads()).toEqual({ reaped: 1 });
    await expect(
      admit({
        kiloUserId: accountUserId,
        messageUuid: accountMessage,
        attachmentId: crypto.randomUUID(),
        objectKey: buildObjectKey(accountUserId, accountMessage, crypto.randomUUID()),
        byteSize: 1,
      })
    ).resolves.toBeDefined();
  }, 60_000);

  it('batch-refuses uploads past the per-account ceiling while a released row holds quota', async () => {
    const kiloUserId = `ca-user-${crypto.randomUUID()}`;
    const future = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    const releasedMessage = crypto.randomUUID();
    const releasedAttachmentId = crypto.randomUUID();
    const releasedKey = buildObjectKey(kiloUserId, releasedMessage, releasedAttachmentId);
    const accountRows = Array.from(
      { length: CLOUD_AGENT_PENDING_UPLOADS_MAX_PER_ACCOUNT },
      (_, i) => {
        const rowMessage = i === 0 ? releasedMessage : crypto.randomUUID();
        const rowAttachment = i === 0 ? releasedAttachmentId : crypto.randomUUID();
        return {
          id: crypto.randomUUID(),
          kilo_user_id: kiloUserId,
          object_key: buildObjectKey(kiloUserId, rowMessage, rowAttachment),
          message_uuid: rowMessage,
          attachment_id: rowAttachment,
          byte_size: 1,
          status: i === 0 ? ('released' as const) : ('pending' as const),
          expires_at: future,
        };
      }
    );
    await db.insert(cloud_agent_pending_uploads).values(accountRows);

    const freshMessage = crypto.randomUUID();
    const freshAttachmentId = crypto.randomUUID();
    const results = await admitPendingUploads([
      {
        kiloUserId,
        messageUuid: releasedMessage,
        attachmentId: releasedAttachmentId,
        objectKey: releasedKey,
        freshObjectKey: buildObjectKey(kiloUserId, releasedMessage, crypto.randomUUID()),
        byteSize: 1,
      },
      {
        kiloUserId,
        messageUuid: freshMessage,
        attachmentId: freshAttachmentId,
        objectKey: buildObjectKey(kiloUserId, freshMessage, freshAttachmentId),
        freshObjectKey: buildObjectKey(kiloUserId, freshMessage, crypto.randomUUID()),
        byteSize: 1,
      },
    ]);

    expect(results).toHaveLength(2);
    for (const result of results) {
      expect(result).toMatchObject({ admitted: false });
      if (!result?.admitted) {
        expect(result?.error).toBeInstanceOf(TRPCError);
        expect(result?.error.code).toBe('BAD_REQUEST');
        expect(result?.error.message).toBe(
          `Maximum ${CLOUD_AGENT_PENDING_UPLOADS_MAX_PER_ACCOUNT} uploads allowed per account`
        );
      }
    }
  }, 60_000);

  it('admits a fresh key on a retry presign after a release and keeps the old key on the released row', async () => {
    mockSend.mockResolvedValue({});
    const kiloUserId = `ca-user-${crypto.randomUUID()}`;
    const messageUuid = crypto.randomUUID();
    const attachmentId = crypto.randomUUID();
    const objectKey = buildObjectKey(kiloUserId, messageUuid, attachmentId);
    await admit({ kiloUserId, messageUuid, attachmentId, objectKey, byteSize: 1 });
    await releasePendingUploads(kiloUserId, [objectKey]);

    const freshKey = await admit({
      kiloUserId,
      messageUuid,
      attachmentId,
      objectKey,
      byteSize: 1,
    });

    expect(freshKey).not.toBe(objectKey);
    const rows = await db
      .select({
        object_key: cloud_agent_pending_uploads.object_key,
        status: cloud_agent_pending_uploads.status,
      })
      .from(cloud_agent_pending_uploads)
      .where(eq(cloud_agent_pending_uploads.message_uuid, messageUuid));
    expect(rows).toEqual(
      expect.arrayContaining([
        { object_key: objectKey, status: 'released' },
        { object_key: freshKey, status: 'pending' },
      ])
    );
    expect(rows).toHaveLength(2);
  });

  it('batch-admits eligible items in order and refuses only the items past the message bound', async () => {
    const kiloUserId = `ca-user-${crypto.randomUUID()}`;
    const messageUuid = crypto.randomUUID();
    for (let i = 0; i < CLOUD_AGENT_ATTACHMENT_MAX_COUNT - 1; i++) {
      const attachmentId = crypto.randomUUID();
      await admit({
        kiloUserId,
        messageUuid,
        attachmentId,
        objectKey: buildObjectKey(kiloUserId, messageUuid, attachmentId),
        byteSize: 1,
      });
    }

    const firstId = crypto.randomUUID();
    const secondId = crypto.randomUUID();
    const results = await admitPendingUploads([
      {
        kiloUserId,
        messageUuid,
        attachmentId: firstId,
        objectKey: buildObjectKey(kiloUserId, messageUuid, firstId),
        freshObjectKey: buildObjectKey(kiloUserId, messageUuid, crypto.randomUUID()),
        byteSize: 2,
      },
      {
        kiloUserId,
        messageUuid,
        attachmentId: secondId,
        objectKey: buildObjectKey(kiloUserId, messageUuid, secondId),
        freshObjectKey: buildObjectKey(kiloUserId, messageUuid, crypto.randomUUID()),
        byteSize: 3,
      },
    ]);

    expect(results[0]).toEqual({
      admitted: true,
      objectKey: buildObjectKey(kiloUserId, messageUuid, firstId),
    });
    expect(results[1]).toMatchObject({ admitted: false });
    if (!results[1]?.admitted) {
      expect(results[1]?.error).toBeInstanceOf(TRPCError);
      expect(results[1]?.error.code).toBe('BAD_REQUEST');
    }
    const rows = await db
      .select({
        attachment_id: cloud_agent_pending_uploads.attachment_id,
        object_key: cloud_agent_pending_uploads.object_key,
        status: cloud_agent_pending_uploads.status,
      })
      .from(cloud_agent_pending_uploads)
      .where(eq(cloud_agent_pending_uploads.kilo_user_id, kiloUserId));
    expect(rows).toHaveLength(CLOUD_AGENT_ATTACHMENT_MAX_COUNT);
    expect(rows.some(row => row.attachment_id === secondId)).toBe(false);
  });

  it('batch-admits a fresh key when the requested key conflicts with a released row', async () => {
    const kiloUserId = `ca-user-${crypto.randomUUID()}`;
    const messageUuid = crypto.randomUUID();
    const attachmentId = crypto.randomUUID();
    const objectKey = buildObjectKey(kiloUserId, messageUuid, attachmentId);
    await admit({ kiloUserId, messageUuid, attachmentId, objectKey, byteSize: 1 });
    await releasePendingUploads(kiloUserId, [objectKey]);

    const freshObjectKey = buildObjectKey(kiloUserId, messageUuid, crypto.randomUUID());
    const results = await admitPendingUploads([
      {
        kiloUserId,
        messageUuid,
        attachmentId,
        objectKey,
        freshObjectKey,
        byteSize: 4,
      },
    ]);

    expect(results).toEqual([{ admitted: true, objectKey: freshObjectKey }]);
  });

  it('updates the measured byte size directly on a pending row', async () => {
    const kiloUserId = `ca-user-${crypto.randomUUID()}`;
    const messageUuid = crypto.randomUUID();
    const attachmentId = crypto.randomUUID();
    const objectKey = buildObjectKey(kiloUserId, messageUuid, attachmentId);
    await admit({ kiloUserId, messageUuid, attachmentId, objectKey, byteSize: 99 });

    await updatePendingUploadByteSize({ kiloUserId, objectKey, byteSize: 7 });

    const rows = await db
      .select({
        byte_size: cloud_agent_pending_uploads.byte_size,
        status: cloud_agent_pending_uploads.status,
      })
      .from(cloud_agent_pending_uploads)
      .where(eq(cloud_agent_pending_uploads.object_key, objectKey));
    expect(rows).toEqual([{ byte_size: 7, status: 'pending' }]);
  });

  it('admits a fresh key when the requested key conflicts with a linked row and admits the rest', async () => {
    const kiloUserId = `ca-user-${crypto.randomUUID()}`;
    const linkedMessageUuid = crypto.randomUUID();
    const linkedAttachmentId = crypto.randomUUID();
    await insertPendingRow({
      kiloUserId,
      messageUuid: linkedMessageUuid,
      attachmentId: linkedAttachmentId,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      status: 'linked',
    });
    const linkedKey = buildObjectKey(kiloUserId, linkedMessageUuid, linkedAttachmentId);
    const messageUuid = crypto.randomUUID();
    const admittedAttachmentId = crypto.randomUUID();
    const admittedKey = buildObjectKey(kiloUserId, messageUuid, admittedAttachmentId);
    const refusedFreshKey = buildObjectKey(kiloUserId, messageUuid, crypto.randomUUID());

    const results = await admitPendingUploads([
      {
        kiloUserId,
        messageUuid,
        attachmentId: linkedAttachmentId,
        objectKey: linkedKey,
        freshObjectKey: refusedFreshKey,
        byteSize: 4,
      },
      {
        kiloUserId,
        messageUuid,
        attachmentId: admittedAttachmentId,
        objectKey: admittedKey,
        freshObjectKey: buildObjectKey(kiloUserId, messageUuid, crypto.randomUUID()),
        byteSize: 5,
      },
    ]);

    expect(results[0]).toEqual({ admitted: true, objectKey: refusedFreshKey });
    expect(results[1]).toEqual({ admitted: true, objectKey: admittedKey });
    const rows = await db
      .select({ object_key: cloud_agent_pending_uploads.object_key })
      .from(cloud_agent_pending_uploads)
      .where(eq(cloud_agent_pending_uploads.kilo_user_id, kiloUserId));
    expect(rows).toHaveLength(3);
    expect(rows.map(row => row.object_key)).toEqual(
      expect.arrayContaining([linkedKey, admittedKey, refusedFreshKey])
    );
  });

  it('admits a fresh key when the requested key is owned by another account', async () => {
    const otherUserId = `ca-user-${crypto.randomUUID()}`;
    const otherMessageUuid = crypto.randomUUID();
    const otherAttachmentId = crypto.randomUUID();
    await insertPendingRow({
      kiloUserId: otherUserId,
      messageUuid: otherMessageUuid,
      attachmentId: otherAttachmentId,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    const conflictingKey = buildObjectKey(otherUserId, otherMessageUuid, otherAttachmentId);
    const kiloUserId = `ca-user-${crypto.randomUUID()}`;
    const messageUuid = crypto.randomUUID();
    const freshObjectKey = buildObjectKey(kiloUserId, messageUuid, crypto.randomUUID());

    const results = await admitPendingUploads([
      {
        kiloUserId,
        messageUuid,
        attachmentId: crypto.randomUUID(),
        objectKey: conflictingKey,
        freshObjectKey,
        byteSize: 3,
      },
    ]);

    expect(results[0]).toEqual({ admitted: true, objectKey: freshObjectKey });
    const rows = await db
      .select({ object_key: cloud_agent_pending_uploads.object_key })
      .from(cloud_agent_pending_uploads)
      .where(eq(cloud_agent_pending_uploads.kilo_user_id, kiloUserId));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.object_key).toBe(freshObjectKey);
    const [otherRow] = await db
      .select({
        object_key: cloud_agent_pending_uploads.object_key,
        status: cloud_agent_pending_uploads.status,
      })
      .from(cloud_agent_pending_uploads)
      .where(eq(cloud_agent_pending_uploads.kilo_user_id, otherUserId));
    expect(otherRow).toMatchObject({ object_key: conflictingKey, status: 'pending' });
  });

  it('coalesces duplicate attachment slots in one batch into one row with the latest size', async () => {
    const kiloUserId = `ca-user-${crypto.randomUUID()}`;
    const messageUuid = crypto.randomUUID();
    const attachmentId = crypto.randomUUID();
    const objectKey = buildObjectKey(kiloUserId, messageUuid, attachmentId);

    const results = await admitPendingUploads([
      {
        kiloUserId,
        messageUuid,
        attachmentId,
        objectKey,
        freshObjectKey: buildObjectKey(kiloUserId, messageUuid, crypto.randomUUID()),
        byteSize: 2,
      },
      {
        kiloUserId,
        messageUuid,
        attachmentId,
        objectKey,
        freshObjectKey: buildObjectKey(kiloUserId, messageUuid, crypto.randomUUID()),
        byteSize: 5,
      },
    ]);

    expect(results).toEqual([
      { admitted: true, objectKey },
      { admitted: true, objectKey },
    ]);
    const rows = await db
      .select({
        object_key: cloud_agent_pending_uploads.object_key,
        byte_size: cloud_agent_pending_uploads.byte_size,
      })
      .from(cloud_agent_pending_uploads)
      .where(eq(cloud_agent_pending_uploads.message_uuid, messageUuid));
    expect(rows).toEqual([{ object_key: objectKey, byte_size: 5 }]);
  });

  it('coalesces duplicate slots matched to an existing pending row when its refresh loses the row', async () => {
    const kiloUserId = `ca-user-${crypto.randomUUID()}`;
    const messageUuid = crypto.randomUUID();
    const attachmentId = crypto.randomUUID();
    const objectKey = buildObjectKey(kiloUserId, messageUuid, attachmentId);
    const rowId = await insertPendingRow({
      kiloUserId,
      messageUuid,
      attachmentId,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    const freshObjectKey = buildObjectKey(kiloUserId, messageUuid, crypto.randomUUID());
    const duplicateFreshObjectKey = buildObjectKey(kiloUserId, messageUuid, crypto.randomUUID());

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT id FROM cloud_agent_pending_uploads WHERE id = $1 FOR UPDATE', [
        rowId,
      ]);

      const admission = admitPendingUploads([
        {
          kiloUserId,
          messageUuid,
          attachmentId,
          objectKey,
          freshObjectKey,
          byteSize: 2,
        },
        {
          kiloUserId,
          messageUuid,
          attachmentId,
          objectKey,
          freshObjectKey: duplicateFreshObjectKey,
          byteSize: 3,
        },
      ]);

      // Wait until the batch's refresh update blocks on the row lock, so the
      // row is still 'pending' during the batch's read and leaves it only
      // before the update takes effect.
      const deadline = Date.now() + 5_000;
      let refreshBlocked = false;
      while (!refreshBlocked && Date.now() < deadline) {
        const { rows } = await pool.query<{ blocked: boolean }>(
          `SELECT EXISTS (
             SELECT 1 FROM pg_stat_activity
             WHERE datname = current_database()
               AND wait_event_type = 'Lock'
               AND query ILIKE '%update "cloud_agent_pending_uploads"%'
           ) AS blocked`
        );
        refreshBlocked = rows[0]?.blocked ?? false;
        if (!refreshBlocked) await new Promise(resolve => setTimeout(resolve, 10));
      }
      expect(refreshBlocked).toBe(true);

      await client.query(
        `UPDATE cloud_agent_pending_uploads SET status = 'released' WHERE id = $1`,
        [rowId]
      );
      await client.query('COMMIT');

      await expect(admission).resolves.toEqual([
        { admitted: true, objectKey: freshObjectKey },
        { admitted: true, objectKey: freshObjectKey },
      ]);
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }

    const rows = await db
      .select({
        object_key: cloud_agent_pending_uploads.object_key,
        byte_size: cloud_agent_pending_uploads.byte_size,
        status: cloud_agent_pending_uploads.status,
      })
      .from(cloud_agent_pending_uploads)
      .where(eq(cloud_agent_pending_uploads.message_uuid, messageUuid));
    expect(rows.filter(row => row.status === 'pending')).toEqual([
      { object_key: freshObjectKey, byte_size: 3, status: 'pending' },
    ]);
  });

  it('admits an earlier lost-refresh retry before a later fresh item under the account ceiling', async () => {
    const kiloUserId = `ca-user-${crypto.randomUUID()}`;
    const retryMessage = crypto.randomUUID();
    const retryAttachmentId = crypto.randomUUID();
    const retryObjectKey = buildObjectKey(kiloUserId, retryMessage, retryAttachmentId);
    const retryRowId = await insertPendingRow({
      kiloUserId,
      messageUuid: retryMessage,
      attachmentId: retryAttachmentId,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    const future = new Date(Date.now() + 60_000).toISOString();
    const fillRows = Array.from({ length: CLOUD_AGENT_PENDING_UPLOADS_MAX_PER_ACCOUNT - 2 }, () => {
      const rowMessage = crypto.randomUUID();
      const rowAttachment = crypto.randomUUID();
      return {
        id: crypto.randomUUID(),
        kilo_user_id: kiloUserId,
        object_key: buildObjectKey(kiloUserId, rowMessage, rowAttachment),
        message_uuid: rowMessage,
        attachment_id: rowAttachment,
        byte_size: 1,
        status: 'pending' as const,
        expires_at: future,
      };
    });
    await db.insert(cloud_agent_pending_uploads).values(fillRows);

    const retryFreshObjectKey = buildObjectKey(kiloUserId, retryMessage, crypto.randomUUID());
    const freshMessage = crypto.randomUUID();
    const freshAttachmentId = crypto.randomUUID();
    const freshObjectKey = buildObjectKey(kiloUserId, freshMessage, freshAttachmentId);
    const freshReplacementKey = buildObjectKey(kiloUserId, freshMessage, crypto.randomUUID());

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT id FROM cloud_agent_pending_uploads WHERE id = $1 FOR UPDATE', [
        retryRowId,
      ]);

      const admission = admitPendingUploads([
        {
          kiloUserId,
          messageUuid: retryMessage,
          attachmentId: retryAttachmentId,
          objectKey: retryObjectKey,
          freshObjectKey: retryFreshObjectKey,
          byteSize: 2,
        },
        {
          kiloUserId,
          messageUuid: freshMessage,
          attachmentId: freshAttachmentId,
          objectKey: freshObjectKey,
          freshObjectKey: freshReplacementKey,
          byteSize: 3,
        },
      ]);

      const deadline = Date.now() + 5_000;
      let refreshBlocked = false;
      while (!refreshBlocked && Date.now() < deadline) {
        const { rows } = await pool.query<{ blocked: boolean }>(
          `SELECT EXISTS (
             SELECT 1 FROM pg_stat_activity
             WHERE datname = current_database()
               AND wait_event_type = 'Lock'
               AND query ILIKE '%update "cloud_agent_pending_uploads"%'
           ) AS blocked`
        );
        refreshBlocked = rows[0]?.blocked ?? false;
        if (!refreshBlocked) await new Promise(resolve => setTimeout(resolve, 10));
      }
      expect(refreshBlocked).toBe(true);

      await client.query(
        `UPDATE cloud_agent_pending_uploads SET status = 'released' WHERE id = $1`,
        [retryRowId]
      );
      await client.query('COMMIT');

      const results = await admission;
      expect(results[0]).toEqual({ admitted: true, objectKey: retryFreshObjectKey });
      expect(results[1]).toMatchObject({ admitted: false });
      if (!results[1]?.admitted) {
        expect(results[1]?.error).toBeInstanceOf(TRPCError);
        expect(results[1]?.error.code).toBe('BAD_REQUEST');
        expect(results[1]?.error.message).toBe(
          `Maximum ${CLOUD_AGENT_PENDING_UPLOADS_MAX_PER_ACCOUNT} uploads allowed per account`
        );
      }
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
  }, 30_000);

  it('rejects a batch that spans more than one user', async () => {
    const firstUserId = `ca-user-${crypto.randomUUID()}`;
    const secondUserId = `ca-user-${crypto.randomUUID()}`;
    const messageUuid = crypto.randomUUID();

    await expect(
      admitPendingUploads([
        {
          kiloUserId: firstUserId,
          messageUuid,
          attachmentId: crypto.randomUUID(),
          objectKey: buildObjectKey(firstUserId, messageUuid, crypto.randomUUID()),
          freshObjectKey: buildObjectKey(firstUserId, messageUuid, crypto.randomUUID()),
          byteSize: 1,
        },
        {
          kiloUserId: secondUserId,
          messageUuid,
          attachmentId: crypto.randomUUID(),
          objectKey: buildObjectKey(secondUserId, messageUuid, crypto.randomUUID()),
          freshObjectKey: buildObjectKey(secondUserId, messageUuid, crypto.randomUUID()),
          byteSize: 1,
        },
      ])
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(
      db
        .select()
        .from(cloud_agent_pending_uploads)
        .where(inArray(cloud_agent_pending_uploads.kilo_user_id, [firstUserId, secondUserId]))
    ).resolves.toHaveLength(0);
  });

  it('batch-refuses invalid byte sizes per item without aborting eligible items', async () => {
    const kiloUserId = `ca-user-${crypto.randomUUID()}`;
    const messageUuid = crypto.randomUUID();
    const negativeId = crypto.randomUUID();
    const fractionalId = crypto.randomUUID();
    const admittedId = crypto.randomUUID();
    const admittedKey = buildObjectKey(kiloUserId, messageUuid, admittedId);

    const results = await admitPendingUploads([
      {
        kiloUserId,
        messageUuid,
        attachmentId: negativeId,
        objectKey: buildObjectKey(kiloUserId, messageUuid, negativeId),
        freshObjectKey: buildObjectKey(kiloUserId, messageUuid, crypto.randomUUID()),
        byteSize: -1,
      },
      {
        kiloUserId,
        messageUuid,
        attachmentId: fractionalId,
        objectKey: buildObjectKey(kiloUserId, messageUuid, fractionalId),
        freshObjectKey: buildObjectKey(kiloUserId, messageUuid, crypto.randomUUID()),
        byteSize: 1.5,
      },
      {
        kiloUserId,
        messageUuid,
        attachmentId: admittedId,
        objectKey: admittedKey,
        freshObjectKey: buildObjectKey(kiloUserId, messageUuid, crypto.randomUUID()),
        byteSize: 3,
      },
    ]);

    for (const result of results.slice(0, 2)) {
      expect(result).toMatchObject({ admitted: false });
      if (!result?.admitted) {
        expect(result?.error).toBeInstanceOf(TRPCError);
        expect(result?.error.code).toBe('BAD_REQUEST');
        expect(result?.error.message).toBe('Attachment size is invalid');
      }
    }
    expect(results[2]).toEqual({ admitted: true, objectKey: admittedKey });
    const rows = await db
      .select({
        attachment_id: cloud_agent_pending_uploads.attachment_id,
        object_key: cloud_agent_pending_uploads.object_key,
        byte_size: cloud_agent_pending_uploads.byte_size,
      })
      .from(cloud_agent_pending_uploads)
      .where(eq(cloud_agent_pending_uploads.kilo_user_id, kiloUserId));
    expect(rows).toEqual([{ attachment_id: admittedId, object_key: admittedKey, byte_size: 3 }]);
  });

  it('matches batch insert results by row identity when slots share an object key', async () => {
    const kiloUserId = `ca-user-${crypto.randomUUID()}`;
    const messageUuid = crypto.randomUUID();
    const firstAttachmentId = crypto.randomUUID();
    const secondAttachmentId = crypto.randomUUID();
    const sharedObjectKey = buildObjectKey(kiloUserId, messageUuid, crypto.randomUUID());
    const freshObjectKey = buildObjectKey(kiloUserId, messageUuid, crypto.randomUUID());

    const results = await admitPendingUploads([
      {
        kiloUserId,
        messageUuid,
        attachmentId: firstAttachmentId,
        objectKey: sharedObjectKey,
        freshObjectKey: buildObjectKey(kiloUserId, messageUuid, crypto.randomUUID()),
        byteSize: 2,
      },
      {
        kiloUserId,
        messageUuid,
        attachmentId: secondAttachmentId,
        objectKey: sharedObjectKey,
        freshObjectKey,
        byteSize: 3,
      },
    ]);

    expect(results.every(result => result.admitted)).toBe(true);
    const admittedKeys = results.map(result => (result.admitted ? result.objectKey : undefined));
    expect(new Set(admittedKeys)).toEqual(new Set([sharedObjectKey, freshObjectKey]));
    const rows = await db
      .select({
        attachment_id: cloud_agent_pending_uploads.attachment_id,
        object_key: cloud_agent_pending_uploads.object_key,
      })
      .from(cloud_agent_pending_uploads)
      .where(eq(cloud_agent_pending_uploads.kilo_user_id, kiloUserId));
    expect(rows).toHaveLength(2);
    const keyByAttachment = new Map(rows.map(row => [row.attachment_id, row.object_key]));
    expect(keyByAttachment.get(firstAttachmentId)).toBe(admittedKeys[0]);
    expect(keyByAttachment.get(secondAttachmentId)).toBe(admittedKeys[1]);
  });

  it('refuses the second of two slots colliding on one fresh object key', async () => {
    mockSend.mockResolvedValue({});
    const kiloUserId = `ca-user-${crypto.randomUUID()}`;
    const messageUuid = crypto.randomUUID();
    const firstAttachmentId = crypto.randomUUID();
    const secondAttachmentId = crypto.randomUUID();
    const firstObjectKey = buildObjectKey(kiloUserId, messageUuid, firstAttachmentId);
    const secondObjectKey = buildObjectKey(kiloUserId, messageUuid, secondAttachmentId);
    await admit({
      kiloUserId,
      messageUuid,
      attachmentId: firstAttachmentId,
      objectKey: firstObjectKey,
      byteSize: 1,
    });
    await admit({
      kiloUserId,
      messageUuid,
      attachmentId: secondAttachmentId,
      objectKey: secondObjectKey,
      byteSize: 1,
    });
    await releasePendingUploads(kiloUserId, [firstObjectKey, secondObjectKey]);
    const sharedFreshKey = buildObjectKey(kiloUserId, messageUuid, crypto.randomUUID());

    const results = await admitPendingUploads([
      {
        kiloUserId,
        messageUuid,
        attachmentId: firstAttachmentId,
        objectKey: firstObjectKey,
        freshObjectKey: sharedFreshKey,
        byteSize: 2,
      },
      {
        kiloUserId,
        messageUuid,
        attachmentId: secondAttachmentId,
        objectKey: secondObjectKey,
        freshObjectKey: sharedFreshKey,
        byteSize: 3,
      },
    ]);

    const admitted = results.filter(result => result.admitted);
    const refused = results.filter(result => !result.admitted);
    expect(admitted).toHaveLength(1);
    expect(refused).toHaveLength(1);
    if (!refused[0]?.admitted) {
      expect(refused[0]?.error).toBeInstanceOf(TRPCError);
      expect(refused[0]?.error.code).toBe('BAD_REQUEST');
      expect(refused[0]?.error.message).toBe('Attachment object key is already in use');
    }
    const rows = await db
      .select({ object_key: cloud_agent_pending_uploads.object_key })
      .from(cloud_agent_pending_uploads)
      .where(
        and(
          eq(cloud_agent_pending_uploads.kilo_user_id, kiloUserId),
          eq(cloud_agent_pending_uploads.status, 'pending')
        )
      );
    expect(rows).toEqual([{ object_key: sharedFreshKey }]);
  });

  it('refuses a direct byte-size update for a lost row or out-of-range size', async () => {
    const kiloUserId = `ca-user-${crypto.randomUUID()}`;
    const messageUuid = crypto.randomUUID();
    const attachmentId = crypto.randomUUID();
    const objectKey = buildObjectKey(kiloUserId, messageUuid, attachmentId);
    const previousExpiry = new Date(Date.now() + 1_000).toISOString();
    await insertPendingRow({
      kiloUserId,
      messageUuid,
      attachmentId,
      expiresAt: previousExpiry,
    });

    await expect(
      updatePendingUploadByteSize({ kiloUserId, objectKey, byteSize: 7 })
    ).resolves.toBeUndefined();
    const rows = await db
      .select({
        byte_size: cloud_agent_pending_uploads.byte_size,
        expires_at: cloud_agent_pending_uploads.expires_at,
      })
      .from(cloud_agent_pending_uploads)
      .where(eq(cloud_agent_pending_uploads.object_key, objectKey));
    expect(rows[0]?.byte_size).toBe(7);
    expect(Date.parse(rows[0]?.expires_at ?? '')).toBeGreaterThan(Date.parse(previousExpiry));

    await expect(
      updatePendingUploadByteSize({
        kiloUserId,
        objectKey: buildObjectKey(kiloUserId, messageUuid, crypto.randomUUID()),
        byteSize: 7,
      })
    ).rejects.toThrow('Pending upload is no longer available');
    await expect(
      updatePendingUploadByteSize({
        kiloUserId,
        objectKey,
        byteSize: CLOUD_AGENT_ATTACHMENT_MAX_SIZE_BYTES + 1,
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    for (const byteSize of [-1, 1.5, Number.NaN]) {
      await expect(
        updatePendingUploadByteSize({ kiloUserId, objectKey, byteSize })
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: 'Attachment size is invalid',
      });
    }
  });
});
