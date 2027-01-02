import { eq, getTableColumns } from 'drizzle-orm';
import {
  app_reported_messages,
  cliSessions,
  sharedCliSessions,
  type UserDeletionRequest,
  type UserDeletionStep,
} from '@kilocode/db/schema';
import {
  UserDeletionCloudSubjectResolution,
  UserDeletionStepKey,
  UserDeletionStepStatus,
} from '@kilocode/db/schema-types';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { deleteBlobsBatch } from '@/lib/r2/cli-sessions';
import {
  CLI_SESSION_BLOB_COLUMNS,
  CLI_SESSION_BLOB_COLUMN_NAMES,
} from '@/lib/cli-sessions/session-copies';
import { handleCliV1Blobs } from '@/lib/user/deletion-queue/handlers/cli-v1';
import type { DeletionHandlerContext } from '@/lib/user/deletion-queue/deletion-types';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';

jest.mock('@/lib/r2/cli-sessions', () => ({
  ...jest.requireActual('@/lib/r2/cli-sessions'),
  deleteBlobs: jest.fn(async () => undefined),
  deleteBlobsBatch: jest.fn(async () => undefined),
  getBlobKey: (sessionId: string, folderName: string, filename: string) =>
    `${folderName}/${sessionId}/${filename}.json`,
}));

const deleteBlobsBatchMock = jest.mocked(deleteBlobsBatch);

describe('handleCliV1Blobs', () => {
  it('keeps the canonical blob column mapping aligned with the schema', () => {
    const schemaBlobColumns = Object.keys(getTableColumns(cliSessions))
      .filter(column => column.endsWith('_blob_url'))
      .sort();

    expect([...CLI_SESSION_BLOB_COLUMN_NAMES].sort()).toEqual(schemaBlobColumns);
    for (const column of CLI_SESSION_BLOB_COLUMN_NAMES) {
      expect(column).toBe(`${CLI_SESSION_BLOB_COLUMNS[column]}_blob_url`);
    }
  });

  beforeEach(async () => {
    await cleanupDbForTest();
    deleteBlobsBatchMock.mockReset();
    deleteBlobsBatchMock.mockResolvedValue(undefined);
  });

  it('returns not_applicable when the user has no sessions or shared sessions', async () => {
    const user = await insertTestUser();
    const outcome = await handleCliV1Blobs({
      request: { user_id: user.id } as UserDeletionRequest,
      step: {
        step_key: UserDeletionStepKey.CliV1Blobs,
        status: UserDeletionStepStatus.Running,
        progress_json: {},
      } as UserDeletionStep,
      context: handlerContext(),
    });

    expect(outcome).toEqual({ kind: 'not_applicable' });
    expect(deleteBlobsBatchMock).not.toHaveBeenCalled();
  });

  it('deletes R2 blobs and database rows for user CLI sessions', async () => {
    const user = await insertTestUser();

    const [session] = await db
      .insert(cliSessions)
      .values({
        kilo_user_id: user.id,
        title: 'User session 1',
        created_on_platform: 'vscode',
        api_conversation_history_blob_url: 'sessions/test1/api_conversation_history.json',
        task_metadata_blob_url: 'sessions/test1/task_metadata.json',
      })
      .returning();

    const outcome = await handleCliV1Blobs({
      request: { user_id: user.id } as UserDeletionRequest,
      step: {
        step_key: UserDeletionStepKey.CliV1Blobs,
        status: UserDeletionStepStatus.Running,
        progress_json: {},
      } as UserDeletionStep,
      context: handlerContext(),
    });

    expect(outcome).toEqual({
      kind: 'succeeded',
      progress: { processed_count: 1 },
    });

    expect(deleteBlobsBatchMock).toHaveBeenCalledTimes(1);
    expect(deleteBlobsBatchMock).toHaveBeenCalledWith(
      [
        `sessions/${session.session_id}/api_conversation_history.json`,
        `sessions/${session.session_id}/task_metadata.json`,
      ],
      { signal: expect.any(AbortSignal) }
    );

    const remainingSessions = await db
      .select()
      .from(cliSessions)
      .where(eq(cliSessions.kilo_user_id, user.id));
    expect(remainingSessions).toHaveLength(0);
  });

  it('deletes session-linked app_reported_messages before the session delete clears their link', async () => {
    const user = await insertTestUser();
    const otherUser = await insertTestUser();
    const [session] = await db
      .insert(cliSessions)
      .values({ kilo_user_id: user.id, title: 'User session' })
      .returning({ id: cliSessions.session_id });
    const [otherSession] = await db
      .insert(cliSessions)
      .values({ kilo_user_id: otherUser.id, title: 'Other session' })
      .returning({ id: cliSessions.session_id });

    await db.insert(app_reported_messages).values([
      {
        kilo_user_id: null,
        cli_session_id: session!.id,
        report_type: 'unparsed',
        message: { text: 'Synthetic legacy linked report' },
        signature: { detail: 'string' },
      },
      {
        kilo_user_id: user.id,
        cli_session_id: session!.id,
        report_type: 'unparsed',
        message: { text: 'Synthetic owned linked report' },
        signature: { detail: 'string' },
      },
      {
        kilo_user_id: otherUser.id,
        cli_session_id: otherSession!.id,
        report_type: 'unparsed',
        message: { text: 'Other synthetic report' },
        signature: { detail: 'string' },
      },
    ]);

    const outcome = await handleCliV1Blobs({
      request: { user_id: user.id } as UserDeletionRequest,
      step: {
        step_key: UserDeletionStepKey.CliV1Blobs,
        status: UserDeletionStepStatus.Running,
        progress_json: {},
      } as UserDeletionStep,
      context: handlerContext(),
    });

    expect(outcome).toEqual({
      kind: 'succeeded',
      progress: { processed_count: 1 },
    });
    const remaining = await db.select().from(app_reported_messages);
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.kilo_user_id).toBe(otherUser.id);
    expect(JSON.stringify(remaining)).not.toContain('Synthetic legacy linked report');
  });

  it('deletes R2 blobs and database rows for user shared CLI sessions', async () => {
    const user = await insertTestUser();

    await db.insert(sharedCliSessions).values({
      kilo_user_id: user.id,
      shared_state: 'public',
      ui_messages_blob_url: 'shared-sessions/test1/ui_messages.json',
      git_state_blob_url: 'shared-sessions/test1/git_state.json',
      pending_copy_ids: ['prior-copy'],
    });

    deleteBlobsBatchMock.mockImplementation(async () => {
      const rows = await db.transaction(async tx =>
        tx
          .select({ share_id: sharedCliSessions.share_id })
          .from(sharedCliSessions)
          .where(eq(sharedCliSessions.kilo_user_id, user.id))
          .for('share', { noWait: true })
      );
      expect(rows).toHaveLength(1);
    });

    const outcome = await handleCliV1Blobs({
      request: { user_id: user.id } as UserDeletionRequest,
      step: {
        step_key: UserDeletionStepKey.CliV1Blobs,
        status: UserDeletionStepStatus.Running,
        progress_json: {},
      } as UserDeletionStep,
      context: handlerContext(),
    });

    expect(outcome).toEqual({
      kind: 'succeeded',
      progress: { processed_count: 1 },
    });

    expect(deleteBlobsBatchMock).toHaveBeenCalledTimes(1);
    expect(deleteBlobsBatchMock).toHaveBeenCalledWith(
      [
        'shared-sessions/test1/ui_messages.json',
        'shared-sessions/test1/git_state.json',
        'shared-sessions/prior-copy/api_conversation_history.json',
        'shared-sessions/prior-copy/task_metadata.json',
        'shared-sessions/prior-copy/ui_messages.json',
        'shared-sessions/prior-copy/git_state.json',
      ],
      { signal: expect.any(AbortSignal) }
    );

    const remainingShared = await db
      .select()
      .from(sharedCliSessions)
      .where(eq(sharedCliSessions.kilo_user_id, user.id));
    expect(remainingShared).toHaveLength(0);
  });

  it('deletes cross-user shared sessions referencing the target user sessions', async () => {
    const user = await insertTestUser();
    const otherUser = await insertTestUser({
      google_user_email: 'other-user@example.com',
    });

    const [session] = await db
      .insert(cliSessions)
      .values({
        kilo_user_id: user.id,
        title: 'Target session',
        created_on_platform: 'vscode',
      })
      .returning();

    const [crossShared] = await db
      .insert(sharedCliSessions)
      .values({
        session_id: session.session_id,
        kilo_user_id: otherUser.id,
        shared_state: 'public',
        api_conversation_history_blob_url: 'shared-sessions/cross/api_conversation_history.json',
      })
      .returning();

    const outcome = await handleCliV1Blobs({
      request: { user_id: user.id } as UserDeletionRequest,
      step: {
        step_key: UserDeletionStepKey.CliV1Blobs,
        status: UserDeletionStepStatus.Running,
        progress_json: {},
      } as UserDeletionStep,
      context: handlerContext(),
    });

    expect(outcome).toEqual({
      kind: 'succeeded',
      progress: { processed_count: 2 },
    });

    expect(deleteBlobsBatchMock).toHaveBeenCalledTimes(1);
    expect(deleteBlobsBatchMock).toHaveBeenCalledWith(
      ['shared-sessions/cross/api_conversation_history.json'],
      { signal: expect.any(AbortSignal) }
    );

    const remainingShared = await db
      .select()
      .from(sharedCliSessions)
      .where(eq(sharedCliSessions.share_id, crossShared.share_id));
    expect(remainingShared).toHaveLength(0);

    const remainingSessions = await db
      .select()
      .from(cliSessions)
      .where(eq(cliSessions.kilo_user_id, user.id));
    expect(remainingSessions).toHaveLength(0);
  });

  it('batches shared-session and session deletes for one loaded chunk', async () => {
    const user = await insertTestUser();

    await db.insert(sharedCliSessions).values([
      { kilo_user_id: user.id, shared_state: 'public', pending_copy_ids: [] },
      { kilo_user_id: user.id, shared_state: 'public', pending_copy_ids: [] },
    ]);
    const sessions = await db
      .insert(cliSessions)
      .values([
        {
          kilo_user_id: user.id,
          title: 'Session 1',
          created_on_platform: 'vscode',
          api_conversation_history_blob_url: 'sessions/s1/api_conversation_history.json',
        },
        {
          kilo_user_id: user.id,
          title: 'Session 2',
          created_on_platform: 'vscode',
          api_conversation_history_blob_url: 'sessions/s2/api_conversation_history.json',
        },
        {
          kilo_user_id: user.id,
          title: 'Session 3',
          created_on_platform: 'vscode',
          api_conversation_history_blob_url: 'sessions/s3/api_conversation_history.json',
        },
      ])
      .returning();

    const deleteSpy = jest.spyOn(db, 'delete');
    const transactionSpy = jest.spyOn(db, 'transaction');

    try {
      const outcome = await handleCliV1Blobs({
        request: { user_id: user.id } as UserDeletionRequest,
        step: {
          step_key: UserDeletionStepKey.CliV1Blobs,
          status: UserDeletionStepStatus.Running,
          progress_json: {},
        } as UserDeletionStep,
        context: handlerContext(),
      });

      expect(outcome).toEqual({
        kind: 'succeeded',
        progress: { processed_count: 5 },
      });
      expect(transactionSpy).toHaveBeenCalledTimes(1);
      expect(deleteSpy).toHaveBeenCalledTimes(2);
      expect(deleteBlobsBatchMock).toHaveBeenCalledTimes(1);
      const [batchKeys] = deleteBlobsBatchMock.mock.calls[0] as [string[]];
      expect(new Set(batchKeys)).toEqual(
        new Set(
          sessions.map(session => `sessions/${session.session_id}/api_conversation_history.json`)
        )
      );
    } finally {
      deleteSpy.mockRestore();
      transactionSpy.mockRestore();
    }

    const remainingShared = await db
      .select()
      .from(sharedCliSessions)
      .where(eq(sharedCliSessions.kilo_user_id, user.id));
    expect(remainingShared).toHaveLength(0);

    const remainingSessions = await db
      .select()
      .from(cliSessions)
      .where(eq(cliSessions.kilo_user_id, user.id));
    expect(remainingSessions).toHaveLength(0);
  });

  it('deletes shared session copy targets added concurrently before deleting the row', async () => {
    const user = await insertTestUser();

    const [share] = await db
      .insert(sharedCliSessions)
      .values({
        kilo_user_id: user.id,
        shared_state: 'public',
        ui_messages_blob_url: 'shared-sessions/test1/ui_messages.json',
      })
      .returning();

    let updated = false;
    deleteBlobsBatchMock.mockImplementation(async () => {
      if (!updated) {
        updated = true;
        await db
          .update(sharedCliSessions)
          .set({ pending_copy_ids: ['concurrent-copy'] })
          .where(eq(sharedCliSessions.share_id, share.share_id));
      }
    });

    const outcome = await handleCliV1Blobs({
      request: { user_id: user.id } as UserDeletionRequest,
      step: {
        step_key: UserDeletionStepKey.CliV1Blobs,
        status: UserDeletionStepStatus.Running,
        progress_json: {},
      } as UserDeletionStep,
      context: handlerContext(),
    });

    expect(outcome).toEqual({
      kind: 'succeeded',
      progress: { processed_count: 1 },
    });

    expect(deleteBlobsBatchMock).toHaveBeenCalledTimes(2);
    expect(deleteBlobsBatchMock).toHaveBeenNthCalledWith(
      1,
      ['shared-sessions/test1/ui_messages.json'],
      { signal: expect.any(AbortSignal) }
    );
    expect(deleteBlobsBatchMock).toHaveBeenNthCalledWith(
      2,
      [
        'shared-sessions/concurrent-copy/api_conversation_history.json',
        'shared-sessions/concurrent-copy/task_metadata.json',
        'shared-sessions/concurrent-copy/ui_messages.json',
        'shared-sessions/concurrent-copy/git_state.json',
      ],
      { signal: expect.any(AbortSignal) }
    );

    const remainingShared = await db
      .select()
      .from(sharedCliSessions)
      .where(eq(sharedCliSessions.share_id, share.share_id));
    expect(remainingShared).toHaveLength(0);
  });

  it('deletes database rows even when session has no blob URLs', async () => {
    const user = await insertTestUser();

    await db.insert(cliSessions).values({
      kilo_user_id: user.id,
      title: 'Session without blobs',
      created_on_platform: 'vscode',
    });

    const outcome = await handleCliV1Blobs({
      request: { user_id: user.id } as UserDeletionRequest,
      step: {
        step_key: UserDeletionStepKey.CliV1Blobs,
        status: UserDeletionStepStatus.Running,
        progress_json: {},
      } as UserDeletionStep,
      context: handlerContext(),
    });

    expect(outcome).toEqual({
      kind: 'succeeded',
      progress: { processed_count: 1 },
    });
    expect(deleteBlobsBatchMock).not.toHaveBeenCalled();

    const remainingSessions = await db
      .select()
      .from(cliSessions)
      .where(eq(cliSessions.kilo_user_id, user.id));
    expect(remainingSessions).toHaveLength(0);
  });

  it('tolerates missing R2 objects (NoSuchKey/NotFound) and proceeds with row deletion', async () => {
    const user = await insertTestUser();

    await db.insert(cliSessions).values({
      kilo_user_id: user.id,
      title: 'Session with 404 blobs',
      created_on_platform: 'vscode',
      api_conversation_history_blob_url: 'sessions/missing/api_conversation_history.json',
    });

    const notFoundError = new Error('NoSuchKey');
    notFoundError.name = 'NoSuchKey';
    deleteBlobsBatchMock.mockRejectedValueOnce(notFoundError);

    const outcome = await handleCliV1Blobs({
      request: { user_id: user.id } as UserDeletionRequest,
      step: {
        step_key: UserDeletionStepKey.CliV1Blobs,
        status: UserDeletionStepStatus.Running,
        progress_json: {},
      } as UserDeletionStep,
      context: handlerContext(),
    });

    expect(outcome).toEqual({
      kind: 'succeeded',
      progress: { processed_count: 1 },
    });

    const remainingSessions = await db
      .select()
      .from(cliSessions)
      .where(eq(cliSessions.kilo_user_id, user.id));
    expect(remainingSessions).toHaveLength(0);
  });

  it('retries when R2 blob deletion fails with a non-object 404 error without deleting the row', async () => {
    const user = await insertTestUser();

    await db.insert(cliSessions).values({
      kilo_user_id: user.id,
      title: 'Session failing R2 bucket lookup',
      created_on_platform: 'vscode',
      api_conversation_history_blob_url: 'sessions/fail-bucket/api_conversation_history.json',
    });

    const noSuchBucketError = new Error('NoSuchBucket');
    noSuchBucketError.name = 'NoSuchBucket';
    Object.assign(noSuchBucketError, { $metadata: { httpStatusCode: 404 } });
    deleteBlobsBatchMock.mockRejectedValueOnce(noSuchBucketError);

    const outcome = await handleCliV1Blobs({
      request: { user_id: user.id } as UserDeletionRequest,
      step: {
        step_key: UserDeletionStepKey.CliV1Blobs,
        status: UserDeletionStepStatus.Running,
        progress_json: {},
      } as UserDeletionStep,
      context: handlerContext(),
    });

    expect(outcome).toEqual({
      kind: 'retry',
      errorCode: 'blob_delete_failed',
      httpStatusClass: 'error',
    });

    const remainingSessions = await db
      .select()
      .from(cliSessions)
      .where(eq(cliSessions.kilo_user_id, user.id));
    expect(remainingSessions).toHaveLength(1);
  });

  it('retries when R2 blob deletion fails with a non-404 error without deleting the row', async () => {
    const user = await insertTestUser();

    await db.insert(cliSessions).values({
      kilo_user_id: user.id,
      title: 'Session failing R2',
      created_on_platform: 'vscode',
      api_conversation_history_blob_url: 'sessions/fail/api_conversation_history.json',
    });

    deleteBlobsBatchMock.mockRejectedValueOnce(new Error('Internal S3 Error'));

    const outcome = await handleCliV1Blobs({
      request: { user_id: user.id } as UserDeletionRequest,
      step: {
        step_key: UserDeletionStepKey.CliV1Blobs,
        status: UserDeletionStepStatus.Running,
        progress_json: {},
      } as UserDeletionStep,
      context: handlerContext(),
    });

    expect(outcome).toEqual({
      kind: 'retry',
      errorCode: 'blob_delete_failed',
      httpStatusClass: 'error',
    });

    const remainingSessions = await db
      .select()
      .from(cliSessions)
      .where(eq(cliSessions.kilo_user_id, user.id));
    expect(remainingSessions).toHaveLength(1);
  });

  it('handles authoritative absence without touching database', async () => {
    const outcome = await handleCliV1Blobs({
      request: {
        cloud_subject_resolution: UserDeletionCloudSubjectResolution.AuthoritativeAbsence,
      } as UserDeletionRequest,
      step: {
        step_key: UserDeletionStepKey.CliV1Blobs,
        status: UserDeletionStepStatus.Running,
        progress_json: {},
      } as UserDeletionStep,
      context: handlerContext(),
    });

    expect(outcome).toEqual({ kind: 'not_applicable', errorCode: 'authoritative_absence' });
    expect(deleteBlobsBatchMock).not.toHaveBeenCalled();
  });
});

function handlerContext(): DeletionHandlerContext {
  return {
    requestId: 'req-cli-v1',
    stepKey: UserDeletionStepKey.CliV1Blobs,
    claimToken: 'claim',
    deadlineAt: Date.now() + 60_000,
    remainingMs: () => 60_000,
    signal: new AbortController().signal,
  };
}
