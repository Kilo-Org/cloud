import { LOCAL_STS_ISSUER } from '@kilocode/sts-contracts';
import { tracing } from 'cloudflare:workers';
import { testSts } from './sts-test-fixture';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  consumeDeadLetterBatch,
  consumeExportBatch,
  closeReplicaDatabase,
  createExportSourceAdapters,
  deletePendingObjects,
  dispatchReadyNotifications,
  exportHeader,
  exportTrailer,
  nextReadableAdapter,
  exportArtifact,
  exportSubject,
  handleFencedCompletion,
  handleGenerationFailure,
  hasRetiredGeneratorState,
  partitionSources,
  processScheduledExportWork,
  persistCompletedExport,
  recoverInterruptedMultipartUpload,
  resolveSourceAdapter,
  streamExportSources,
  writeExportRecords,
  type ExportEnv,
} from './worker';
import { SourceReadError, TerminalExportError } from './errors';
import type { ExportJob } from './databases';
import type { ExportCursor } from './contracts';
import { createSourceAdapters, type ReplicaQuery, type SourceAdapter } from './source-adapters';
import { logExportEvent, safeError } from './logging';

afterEach(() => vi.restoreAllMocks());

function queueMessage(body: unknown) {
  return {
    body,
    attempts: 3,
    ack: vi.fn(),
    retry: vi.fn(),
  };
}

function parsedLog(spy: ReturnType<typeof vi.spyOn>, index = 0): Record<string, unknown> {
  return JSON.parse(String(spy.mock.calls[index]?.[0])) as Record<string, unknown>;
}

describe('queue observability', () => {
  it('logs safe retry context and keeps exception messages out of logs', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const message = queueMessage({
      version: 1,
      operation: 'generate',
      exportId: 'f6ba5ce5-9061-4f7f-9ec6-76f047573f1c',
      generation: 3,
    });

    await consumeExportBatch(
      { messages: [message] } as unknown as MessageBatch<unknown>,
      {} as ExportEnv,
      vi.fn().mockRejectedValue(new Error('database secret and row contents'))
    );

    expect(parsedLog(warn)).toEqual({
      event: 'export_queue_retry_requested',
      service: 'user-data-export',
      exportId: 'f6ba5ce5-9061-4f7f-9ec6-76f047573f1c',
      generation: 3,
      attempt: 3,
      errorName: 'Error',
    });
    expect(warn.mock.calls[0]?.[0]).not.toContain('database secret');
    expect(message.retry).toHaveBeenCalledWith({ delaySeconds: 60 });
    expect(message.ack).not.toHaveBeenCalled();
  });

  it('logs malformed messages without serializing their payload', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const message = queueMessage({ token: 'secret-token', rows: ['private'] });

    await consumeExportBatch(
      { messages: [message] } as unknown as MessageBatch<unknown>,
      {} as ExportEnv,
      vi.fn()
    );

    expect(parsedLog(warn)).toEqual({
      event: 'export_queue_message_invalid',
      service: 'user-data-export',
      validationIssueCount: expect.any(Number),
    });
    expect(warn.mock.calls[0]?.[0]).not.toContain('secret-token');
    expect(message.ack).toHaveBeenCalledOnce();
  });
});

describe('dead-letter queue consumption', () => {
  it('generation-fences terminal failure and acknowledges the message', async () => {
    const message = queueMessage({
      version: 1,
      operation: 'generate',
      exportId: 'f6ba5ce5-9061-4f7f-9ec6-76f047573f1c',
      generation: 3,
    });
    const state = { markFailed: vi.fn() };

    await consumeDeadLetterBatch({ messages: [message] }, {} as ExportEnv, state);

    expect(state.markFailed).toHaveBeenCalledWith('f6ba5ce5-9061-4f7f-9ec6-76f047573f1c', 3);
    expect(message.ack).toHaveBeenCalledOnce();
  });

  it('acknowledges malformed dead-letter payloads without mutating state', async () => {
    const message = queueMessage({ prompt: 'must not be present' });
    const state = { markFailed: vi.fn() };

    await consumeDeadLetterBatch({ messages: [message] }, {} as ExportEnv, state);

    expect(state.markFailed).not.toHaveBeenCalled();
    expect(message.ack).toHaveBeenCalledOnce();
  });
});

function exportJob(overrides: Partial<ExportJob> = {}): ExportJob {
  return {
    id: 'f6ba5ce5-9061-4f7f-9ec6-76f047573f1c',
    kilo_user_id: 'user-id',
    subject_type: 'user',
    organization_id: null,
    status: 'processing',
    snapshot_at: '2026-08-03 00:00:00+00',
    requested_at: '2026-08-09 05:00:00.123+00',
    current_source: 'app_builder_projects',
    source_cursor: null,
    multipart_upload_id: null,
    next_part_number: 1,
    dispatch_generation: 0,
    lease_token: null,
    r2_object_key: null,
    ...overrides,
  };
}

/** Stand-in adapters; only the fields the partition and header read are populated. */
function sourceAdapter(name: string, warehouseTable?: string): SourceAdapter {
  return { name, warehouseTable, readPage: async () => ({ records: [], nextCursor: null }) };
}

const ALL_ADAPTERS = [
  sourceAdapter('kilocode_users', 'users'),
  sourceAdapter('app_builder_projects', 'app_builder_projects'),
  sourceAdapter('audiences', 'audiences'),
];

const ALL_TABLES = new Set(['users', 'app_builder_projects', 'audiences']);

function sourcesFor(job: ExportJob, present: Set<string> = ALL_TABLES) {
  return partitionSources(ALL_ADAPTERS, job.subject_type, present);
}

describe('export header timestamps', () => {
  it('normalizes PostgreSQL timestamps and keeps request time distinct from cutoff', () => {
    const job = exportJob();
    const header = JSON.parse(exportHeader(job, sourcesFor(job)).trim()) as {
      requestedAt: string;
      snapshotAt: string;
    };

    expect(header.requestedAt).toBe('2026-08-09T05:00:00.123Z');
    expect(header.snapshotAt).toBe('2026-08-03T00:00:00.000Z');
  });
});

// The warehouse loads table by table and the export ships ahead of it, so a source whose
// table has not landed must not take the whole export down with it.
describe('source availability', () => {
  it('keeps every source when all tables are present', () => {
    const sources = sourcesFor(exportJob());

    expect(sources.available.map(adapter => adapter.name)).toEqual([
      'kilocode_users',
      'app_builder_projects',
      'audiences',
    ]);
    expect(sources.unavailable).toEqual([]);
  });

  it('sets an absent table aside instead of failing', () => {
    const sources = sourcesFor(exportJob(), new Set(['users', 'app_builder_projects']));

    expect(sources.available.map(adapter => adapter.name)).toEqual([
      'kilocode_users',
      'app_builder_projects',
    ]);
    expect(sources.unavailable).toEqual(['audiences']);
  });

  // "We hold nothing for you here" and "this has not been exported yet" are different
  // statements, and a consumer can only tell them apart if the header says so.
  it('names absent sources in the header', () => {
    const job = exportJob();
    const header = JSON.parse(exportHeader(job, sourcesFor(job, new Set(['users']))).trim()) as {
      includedSources: string[];
      unavailableSources: string[];
    };

    expect(header.includedSources).toEqual(['kilocode_users']);
    expect(header.unavailableSources).toEqual(['app_builder_projects', 'audiences']);
  });

  // An organization export never has an identity section, which is a fact about the
  // subject rather than the warehouse. Reporting it as unavailable would tell an admin
  // their identity data was withheld when no such section was ever going to exist.
  it('drops the identity source from an organization export without calling it absent', () => {
    const sources = sourcesFor(
      exportJob({ subject_type: 'organization', organization_id: 'org-1' })
    );

    expect(sources.available.map(adapter => adapter.name)).not.toContain('kilocode_users');
    expect(sources.unavailable).not.toContain('kilocode_users');
  });

  // Same reasoning, second case: the enrichment table carries no organization column at
  // all. Present and loaded, but not a question this subject can ask, so it belongs in
  // neither list rather than being reported missing on every organization export.
  //
  // Its own fixture rather than the shared one, so the source lists the tests above pin
  // exactly stay pinned to what they were written for.
  const USER_ONLY_ADAPTERS = [
    sourceAdapter('app_builder_projects', 'app_builder_projects'),
    sourceAdapter('enrichment_data', 'enrichment_data'),
  ];
  const USER_ONLY_TABLES = new Set(['app_builder_projects', 'enrichment_data']);

  it('drops a user-only source from an organization export without calling it absent', () => {
    const sources = partitionSources(USER_ONLY_ADAPTERS, 'organization', USER_ONLY_TABLES);

    expect(sources.available.map(adapter => adapter.name)).toEqual(['app_builder_projects']);
    expect(sources.unavailable).toEqual([]);
  });

  it('keeps a user-only source in a personal export', () => {
    const sources = partitionSources(USER_ONLY_ADAPTERS, 'user', USER_ONLY_TABLES);

    expect(sources.available.map(adapter => adapter.name)).toContain('enrichment_data');
  });
});

describe('export subject', () => {
  it('reads a personal export for the requester', () => {
    expect(exportSubject(exportJob())).toEqual({ type: 'user', kiloUserId: 'user-id' });
  });

  // The requester is not the subject of an organization export. Falling back to their
  // id would hand them their own data under an organization's label.
  it('reads an organization export for the organization, not the requester', () => {
    expect(
      exportSubject(exportJob({ subject_type: 'organization', organization_id: 'org-1' }))
    ).toEqual({ type: 'organization', organizationId: 'org-1' });
  });

  it('fails terminally when an organization export has no organization', () => {
    const error = (() => {
      try {
        return exportSubject(exportJob({ subject_type: 'organization', organization_id: null }));
      } catch (caught: unknown) {
        return caught;
      }
    })();

    expect(error).toBeInstanceOf(TerminalExportError);
    expect((error as TerminalExportError).failureCode).toBe('export_subject_incomplete');
  });

  it('names the subject in the header so a consumer need not infer it', () => {
    const job = exportJob({ subject_type: 'organization', organization_id: 'org-1' });
    const header = JSON.parse(exportHeader(job, sourcesFor(job)).trim()) as {
      subjectType: string;
      organizationId: string | null;
    };

    expect(header.subjectType).toBe('organization');
    expect(header.organizationId).toBe('org-1');
  });
});

describe('export artifact metadata', () => {
  it('stores a downloadable gzip object without transparent content encoding', () => {
    expect(exportArtifact).toEqual({
      contentType: 'application/gzip',
      contentDisposition: 'attachment; filename="kilo-data-export.jsonl.gz"',
    });
    expect(exportArtifact).not.toHaveProperty('contentEncoding');
  });
});

describe('source resume keys', () => {
  const enabled = {
    name: 'enabled',
    readPage: async () => ({ records: [], nextCursor: null }),
  };

  it('starts at the first enabled adapter only for a null source', () => {
    expect(
      resolveSourceAdapter([{ name: 'disabled', disabledReason: 'missing' }, enabled], null)
    ).toBe(enabled);
  });

  it('does not fall back when a persisted source key is unknown', () => {
    expect(resolveSourceAdapter([enabled], 'renamed-source')).toBeUndefined();
  });
});

describe('one-shot generator state', () => {
  it('allows generation bumps used only for stale-message fencing', () => {
    expect(
      hasRetiredGeneratorState({
        current_source: null,
        source_cursor: null,
        next_part_number: 1,
      })
    ).toBe(false);
  });

  it('rejects persisted cursor and part state from the retired generator', () => {
    expect(
      hasRetiredGeneratorState({
        current_source: 'kilocode_users',
        source_cursor: { id: 'cursor' },
        next_part_number: 2,
      })
    ).toBe(true);
  });
});

describe('replica database cleanup', () => {
  it('closes the invocation-owned database exactly once', async () => {
    const close = vi.fn().mockResolvedValue(undefined);

    await closeReplicaDatabase({
      database: { query: vi.fn(), close },
      exportId: 'f6ba5ce5-9061-4f7f-9ec6-76f047573f1c',
      generation: 2,
    });

    expect(close).toHaveBeenCalledOnce();
  });

  it('does not replace a completed generation outcome when close fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(
      closeReplicaDatabase({
        database: {
          query: vi.fn(),
          close: vi.fn().mockRejectedValue(new Error('connection shutdown failed')),
        },
        exportId: 'f6ba5ce5-9061-4f7f-9ec6-76f047573f1c',
        generation: 2,
      })
    ).resolves.toBeUndefined();

    expect(parsedLog(warn)).toEqual({
      event: 'export_warehouse_close_failed',
      service: 'user-data-export',
      exportId: 'f6ba5ce5-9061-4f7f-9ec6-76f047573f1c',
      generation: 2,
      errorName: 'Error',
    });
  });

  it('does nothing when generation exits before opening the database', async () => {
    await expect(
      closeReplicaDatabase({
        database: undefined,
        exportId: 'f6ba5ce5-9061-4f7f-9ec6-76f047573f1c',
        generation: 2,
      })
    ).resolves.toBeUndefined();
  });
});

describe('generation failure handling', () => {
  it('marks terminal deadlines failed without releasing them for retry', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const markFailed = vi.fn();
    const releaseForRetry = vi.fn();

    await expect(
      handleGenerationFailure({
        error: new TerminalExportError(
          'export_deadline_exceeded',
          'The export was too large to complete within the processing limit.',
          'deadline exceeded'
        ),
        exportId: 'f6ba5ce5-9061-4f7f-9ec6-76f047573f1c',
        generation: 2,
        leaseToken: 'lease-token',
        phase: 'compression_finalize',
        source: 'microdollar_usage_prompts',
        markFailed,
        releaseForRetry,
      })
    ).resolves.toBe('failed');

    expect(markFailed).toHaveBeenCalledWith({
      exportId: 'f6ba5ce5-9061-4f7f-9ec6-76f047573f1c',
      generation: 2,
      leaseToken: 'lease-token',
      failureCode: 'export_deadline_exceeded',
      redactedMessage: 'The export was too large to complete within the processing limit.',
    });
    expect(releaseForRetry).not.toHaveBeenCalled();
    expect(consoleError).toHaveBeenCalledOnce();
    expect(parsedLog(consoleError)).toMatchObject({
      event: 'export_generation_failed',
      terminal: true,
      failureCode: 'export_deadline_exceeded',
      errorName: 'TerminalExportError',
    });
    expect(parsedLog(consoleError)).not.toHaveProperty('message');
  });

  it('keeps transient failures on the retry path', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const markFailed = vi.fn();
    const releaseForRetry = vi.fn();

    await expect(
      handleGenerationFailure({
        error: new Error('temporary'),
        exportId: 'f6ba5ce5-9061-4f7f-9ec6-76f047573f1c',
        generation: 2,
        leaseToken: 'lease-token',
        phase: 'source_read',
        source: 'microdollar_usage_prompts',
        markFailed,
        releaseForRetry,
      })
    ).resolves.toBe('retry');

    expect(markFailed).not.toHaveBeenCalled();
    expect(releaseForRetry).toHaveBeenCalledWith(
      'f6ba5ce5-9061-4f7f-9ec6-76f047573f1c',
      2,
      'lease-token'
    );
    expect(consoleError).toHaveBeenCalledOnce();
    expect(parsedLog(consoleError)).toMatchObject({
      event: 'export_generation_failed',
      terminal: false,
      errorName: 'Error',
    });
    expect(parsedLog(consoleError)).not.toHaveProperty('failureCode');
  });
});

describe('interrupted multipart recovery', () => {
  it('aborts the orphan and clears its lease-fenced database reference', async () => {
    const abort = vi.fn();
    const clear = vi.fn().mockResolvedValue(true);

    await expect(recoverInterruptedMultipartUpload({ upload: { abort }, clear })).resolves.toBe(
      true
    );

    expect(abort).toHaveBeenCalledOnce();
    expect(clear).toHaveBeenCalledOnce();
  });

  it('treats a missing orphan upload as already aborted', async () => {
    const clear = vi.fn().mockResolvedValue(true);

    await expect(
      recoverInterruptedMultipartUpload({
        upload: { abort: vi.fn().mockRejectedValue({ code: 10024 }) },
        clear,
      })
    ).resolves.toBe(true);

    expect(clear).toHaveBeenCalledOnce();
  });

  it('does not clear the database reference when abort fails transiently', async () => {
    const clear = vi.fn();

    await expect(
      recoverInterruptedMultipartUpload({
        upload: { abort: vi.fn().mockRejectedValue(new Error('R2 unavailable')) },
        clear,
      })
    ).rejects.toThrow('R2 unavailable');

    expect(clear).not.toHaveBeenCalled();
  });
});

describe('completed export persistence', () => {
  it('accepts a ready row after the completion response is lost', async () => {
    await expect(
      persistCompletedExport({
        complete: vi.fn().mockRejectedValue(new Error('database response lost')),
        completedObjectMatches: vi.fn().mockResolvedValue(true),
      })
    ).resolves.toBe('already_completed');
  });

  it('rethrows an ambiguous completion when the ready object does not match', async () => {
    await expect(
      persistCompletedExport({
        complete: vi.fn().mockRejectedValue(new Error('database unavailable')),
        completedObjectMatches: vi.fn().mockResolvedValue(false),
      })
    ).rejects.toThrow('database unavailable');
  });
});

describe('fenced completion cleanup', () => {
  it('asks the database to schedule terminal object cleanup', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const scheduleObjectDeletion = vi.fn().mockResolvedValue(true);

    await expect(
      handleFencedCompletion({
        exportId: 'f6ba5ce5-9061-4f7f-9ec6-76f047573f1c',
        generation: 0,
        scheduleObjectDeletion,
      })
    ).resolves.toBe(true);

    expect(scheduleObjectDeletion).toHaveBeenCalledOnce();
    expect(parsedLog(warn)).toMatchObject({
      event: 'export_completion_fenced',
      cleanupScheduled: true,
    });
  });
});

describe('account-deletion object cleanup', () => {
  it('removes a tombstone only after R2 deletion succeeds', async () => {
    const state = {
      pendingObjectDeletions: vi
        .fn()
        .mockResolvedValue([{ object_key: 'exports/id/file.gz', multipart_upload_id: null }]),
      completeObjectDeletions: vi.fn(),
      recordObjectDeletionFailures: vi.fn(),
    };
    const bucket = { delete: vi.fn(), resumeMultipartUpload: vi.fn() };

    await deletePendingObjects(bucket, state);

    expect(bucket.delete).toHaveBeenCalledWith(['exports/id/file.gz']);
    expect(state.completeObjectDeletions).toHaveBeenCalledWith(['exports/id/file.gz']);
    expect(state.recordObjectDeletionFailures).not.toHaveBeenCalled();
  });

  it('retains the tombstone and records a failed R2 deletion attempt', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const exportId = 'f6ba5ce5-9061-4f7f-9ec6-76f047573f1c';
    const objectKey = `exports/${exportId}/kilo-data-export.jsonl.gz`;
    const state = {
      pendingObjectDeletions: vi
        .fn()
        .mockResolvedValue([{ object_key: objectKey, multipart_upload_id: null }]),
      completeObjectDeletions: vi.fn(),
      recordObjectDeletionFailures: vi.fn(),
    };
    const bucket = {
      delete: vi.fn().mockRejectedValue(new Error('R2 unavailable')),
      resumeMultipartUpload: vi.fn(),
    };

    await deletePendingObjects(bucket, state);

    expect(state.completeObjectDeletions).not.toHaveBeenCalled();
    expect(state.recordObjectDeletionFailures).toHaveBeenCalledWith([objectKey]);
    expect(parsedLog(warn)).toEqual({
      event: 'account_export_object_cleanup_failed',
      service: 'user-data-export',
      exportId,
      stage: 'r2_delete',
      errorName: 'Error',
    });
    expect(warn.mock.calls[0]?.[0]).not.toContain(objectKey);
  });

  it('aborts an in-flight multipart upload before deleting its key', async () => {
    const abort = vi.fn();
    const state = {
      pendingObjectDeletions: vi
        .fn()
        .mockResolvedValue([
          { object_key: 'exports/id/file.gz', multipart_upload_id: 'upload-id' },
        ]),
      completeObjectDeletions: vi.fn(),
      recordObjectDeletionFailures: vi.fn(),
    };
    const bucket = {
      delete: vi.fn(),
      resumeMultipartUpload: vi.fn().mockReturnValue({ abort }),
    };

    await deletePendingObjects(bucket, state);

    expect(bucket.resumeMultipartUpload).toHaveBeenCalledWith('exports/id/file.gz', 'upload-id');
    expect(abort).toHaveBeenCalledOnce();
    expect(bucket.delete).toHaveBeenCalledWith(['exports/id/file.gz']);
    expect(state.completeObjectDeletions).toHaveBeenCalledWith(['exports/id/file.gz']);
  });

  it('deletes a completed object when its former multipart upload no longer exists', async () => {
    const abortError = Object.assign(new Error('missing upload'), { code: 10024 });
    const state = {
      pendingObjectDeletions: vi
        .fn()
        .mockResolvedValue([
          { object_key: 'exports/id/file.gz', multipart_upload_id: 'upload-id' },
        ]),
      completeObjectDeletions: vi.fn(),
      recordObjectDeletionFailures: vi.fn(),
    };
    const bucket = {
      delete: vi.fn(),
      resumeMultipartUpload: vi.fn().mockReturnValue({
        abort: vi.fn().mockRejectedValue(abortError),
      }),
    };

    await deletePendingObjects(bucket, state);

    expect(bucket.delete).toHaveBeenCalledWith(['exports/id/file.gz']);
    expect(state.completeObjectDeletions).toHaveBeenCalledWith(['exports/id/file.gz']);
  });

  it('deletes all eligible keys in one batch call', async () => {
    const state = {
      pendingObjectDeletions: vi.fn().mockResolvedValue([
        { object_key: 'exports/a/file.gz', multipart_upload_id: null },
        { object_key: 'exports/b/file.gz', multipart_upload_id: null },
      ]),
      completeObjectDeletions: vi.fn(),
      recordObjectDeletionFailures: vi.fn(),
    };
    const bucket = { delete: vi.fn(), resumeMultipartUpload: vi.fn() };

    await deletePendingObjects(bucket, state);

    expect(bucket.delete).toHaveBeenCalledExactlyOnceWith([
      'exports/a/file.gz',
      'exports/b/file.gz',
    ]);
    expect(state.completeObjectDeletions).toHaveBeenCalledExactlyOnceWith([
      'exports/a/file.gz',
      'exports/b/file.gz',
    ]);
  });

  it('isolates a failed multipart abort from keys that can still be deleted', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const failedKey = 'exports/id/bad.gz';
    const goodKey = 'exports/id/good.gz';
    const state = {
      pendingObjectDeletions: vi.fn().mockResolvedValue([
        { object_key: failedKey, multipart_upload_id: 'bad-upload' },
        { object_key: goodKey, multipart_upload_id: 'good-upload' },
      ]),
      completeObjectDeletions: vi.fn(),
      recordObjectDeletionFailures: vi.fn(),
    };
    const bucket = {
      delete: vi.fn(),
      resumeMultipartUpload: vi.fn((key: string) => ({
        abort:
          key === failedKey
            ? vi.fn().mockRejectedValue(new Error('abort failed'))
            : vi.fn().mockResolvedValue(undefined),
      })) as unknown as R2Bucket['resumeMultipartUpload'],
    };

    await deletePendingObjects(bucket, state);

    expect(state.recordObjectDeletionFailures).toHaveBeenCalledExactlyOnceWith([failedKey]);
    expect(bucket.delete).toHaveBeenCalledExactlyOnceWith([goodKey]);
    expect(state.completeObjectDeletions).toHaveBeenCalledExactlyOnceWith([goodKey]);
    expect(warn.mock.calls[0]?.[0]).not.toContain(failedKey);
  });

  it('bounds multipart abort concurrency and batches the resulting deletion', async () => {
    const items = Array.from({ length: 20 }, (_, index) => ({
      object_key: `exports/id/file-${index}.gz`,
      multipart_upload_id: `upload-${index}`,
    }));
    let active = 0;
    let maxActive = 0;
    const state = {
      pendingObjectDeletions: vi.fn().mockResolvedValue(items),
      completeObjectDeletions: vi.fn(),
      recordObjectDeletionFailures: vi.fn(),
    };
    const bucket = {
      delete: vi.fn(),
      resumeMultipartUpload: vi.fn(() => ({
        abort: vi.fn(async () => {
          active++;
          maxActive = Math.max(maxActive, active);
          await new Promise(resolve => setTimeout(resolve, 1));
          active--;
        }),
      })) as unknown as R2Bucket['resumeMultipartUpload'],
    };

    await deletePendingObjects(bucket, state);

    expect(maxActive).toBeLessThanOrEqual(8);
    expect(maxActive).toBeGreaterThan(1);
    expect(bucket.delete).toHaveBeenCalledExactlyOnceWith(items.map(item => item.object_key));
    expect(state.completeObjectDeletions).toHaveBeenCalledExactlyOnceWith(
      items.map(item => item.object_key)
    );
  });
});

describe('scheduled export maintenance isolation', () => {
  const claimedRow = { id: 'outbox-id', export_id: 'export-id', generation: 2, version: 'v1' };
  const claim = { id: 'outbox-id', version: 'v1' };

  it('continues to multipart cleanup and outbox dispatch after an expiry delete fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const abort = vi.fn();
    const send = vi.fn();
    const state = {
      expiredObjects: vi
        .fn()
        .mockResolvedValue([{ id: 'expired-id', r2_object_key: 'exports/expired/file.gz' }]),
      markExpired: vi.fn(),
      failedMultipartUploads: vi
        .fn()
        .mockResolvedValue([{ id: 'failed-id', multipart_upload_id: 'upload-id' }]),
      clearMultipartUpload: vi.fn(),
      claimPendingOutbox: vi.fn().mockResolvedValue([claimedRow]),
      completeOutboxClaims: vi.fn(),
      releaseOutboxClaims: vi.fn(),
    };
    const env = {
      EXPORT_BUCKET: {
        delete: vi.fn().mockRejectedValue(new Error('R2 unavailable')),
        resumeMultipartUpload: vi.fn().mockReturnValue({ abort }),
      },
      EXPORT_QUEUE: { send },
    };

    await processScheduledExportWork(env, state);

    expect(state.markExpired).not.toHaveBeenCalled();
    expect(abort).toHaveBeenCalledOnce();
    expect(state.clearMultipartUpload).toHaveBeenCalledWith('failed-id');
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ exportId: 'export-id', generation: 2 })
    );
    expect(state.completeOutboxClaims).toHaveBeenCalledWith([claim]);
    expect(state.releaseOutboxClaims).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('clears a failed multipart reference when the upload is already missing', async () => {
    const state = {
      expiredObjects: vi.fn().mockResolvedValue([]),
      markExpired: vi.fn(),
      failedMultipartUploads: vi
        .fn()
        .mockResolvedValue([{ id: 'failed-id', multipart_upload_id: 'upload-id' }]),
      clearMultipartUpload: vi.fn(),
      claimPendingOutbox: vi.fn().mockResolvedValue([]),
      completeOutboxClaims: vi.fn(),
      releaseOutboxClaims: vi.fn(),
    };
    const env = {
      EXPORT_BUCKET: {
        delete: vi.fn(),
        resumeMultipartUpload: vi.fn().mockReturnValue({
          abort: vi.fn().mockRejectedValue({ name: 'NoSuchUpload' }),
        }),
      },
      EXPORT_QUEUE: { send: vi.fn() },
    };

    await processScheduledExportWork(env, state);

    expect(state.clearMultipartUpload).toHaveBeenCalledWith('failed-id');
    expect(state.completeOutboxClaims).not.toHaveBeenCalled();
  });

  it('continues to outbox dispatch after a failed multipart abort', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const send = vi.fn();
    const state = {
      expiredObjects: vi.fn().mockResolvedValue([]),
      markExpired: vi.fn(),
      failedMultipartUploads: vi
        .fn()
        .mockResolvedValue([{ id: 'failed-id', multipart_upload_id: 'upload-id' }]),
      clearMultipartUpload: vi.fn(),
      claimPendingOutbox: vi.fn().mockResolvedValue([claimedRow]),
      completeOutboxClaims: vi.fn(),
      releaseOutboxClaims: vi.fn(),
    };
    const env = {
      EXPORT_BUCKET: {
        delete: vi.fn(),
        resumeMultipartUpload: vi.fn().mockReturnValue({
          abort: vi.fn().mockRejectedValue(new Error('R2 unavailable')),
        }),
      },
      EXPORT_QUEUE: { send },
    };

    await processScheduledExportWork(env, state);

    expect(state.clearMultipartUpload).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ exportId: 'export-id', generation: 2 })
    );
    expect(state.releaseOutboxClaims).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('backs off a failed outbox send without blocking later rows', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const send = vi
      .fn()
      .mockRejectedValueOnce(new Error('Queue unavailable'))
      .mockResolvedValueOnce(undefined);
    const state = {
      expiredObjects: vi.fn().mockResolvedValue([]),
      markExpired: vi.fn(),
      failedMultipartUploads: vi.fn().mockResolvedValue([]),
      clearMultipartUpload: vi.fn(),
      claimPendingOutbox: vi.fn().mockResolvedValue([
        { id: 'outbox-1', export_id: 'export-1', generation: 1, version: 'v1' },
        { id: 'outbox-2', export_id: 'export-2', generation: 2, version: 'v2' },
      ]),
      completeOutboxClaims: vi.fn(),
      releaseOutboxClaims: vi.fn(),
    };
    const env = {
      EXPORT_BUCKET: { delete: vi.fn(), resumeMultipartUpload: vi.fn() },
      EXPORT_QUEUE: { send },
    };

    await processScheduledExportWork(env, state);

    expect(state.releaseOutboxClaims).toHaveBeenCalledExactlyOnceWith([
      { id: 'outbox-1', version: 'v1' },
    ]);
    expect(state.completeOutboxClaims).toHaveBeenCalledExactlyOnceWith([
      { id: 'outbox-2', version: 'v2' },
    ]);
    expect(send).toHaveBeenLastCalledWith({
      version: 1,
      operation: 'generate',
      exportId: 'export-2',
      generation: 2,
    });
    warn.mockRestore();
  });

  it('dispatches claimed rows with one batched queue call and completes the claims', async () => {
    const send = vi.fn();
    const sendBatch = vi.fn();
    const state = {
      expiredObjects: vi.fn().mockResolvedValue([]),
      markExpired: vi.fn(),
      failedMultipartUploads: vi.fn().mockResolvedValue([]),
      clearMultipartUpload: vi.fn(),
      claimPendingOutbox: vi.fn().mockResolvedValue([
        { id: 'outbox-1', export_id: 'export-1', generation: 1, version: 'v1' },
        { id: 'outbox-2', export_id: 'export-2', generation: 2, version: 'v2' },
      ]),
      completeOutboxClaims: vi.fn(),
      releaseOutboxClaims: vi.fn(),
    };
    const env = {
      EXPORT_BUCKET: { delete: vi.fn(), resumeMultipartUpload: vi.fn() },
      EXPORT_QUEUE: { send, sendBatch },
    };

    await processScheduledExportWork(env, state);

    expect(sendBatch).toHaveBeenCalledExactlyOnceWith([
      { body: { version: 1, operation: 'generate', exportId: 'export-1', generation: 1 } },
      { body: { version: 1, operation: 'generate', exportId: 'export-2', generation: 2 } },
    ]);
    expect(send).not.toHaveBeenCalled();
    expect(state.completeOutboxClaims).toHaveBeenCalledExactlyOnceWith([
      { id: 'outbox-1', version: 'v1' },
      { id: 'outbox-2', version: 'v2' },
    ]);
    expect(state.releaseOutboxClaims).not.toHaveBeenCalled();
  });

  it('releases all claims when the batched queue send fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const state = {
      expiredObjects: vi.fn().mockResolvedValue([]),
      markExpired: vi.fn(),
      failedMultipartUploads: vi.fn().mockResolvedValue([]),
      clearMultipartUpload: vi.fn(),
      claimPendingOutbox: vi.fn().mockResolvedValue([
        { id: 'outbox-1', export_id: 'export-1', generation: 1, version: 'v1' },
        { id: 'outbox-2', export_id: 'export-2', generation: 2, version: 'v2' },
      ]),
      completeOutboxClaims: vi.fn(),
      releaseOutboxClaims: vi.fn(),
    };
    const env = {
      EXPORT_BUCKET: { delete: vi.fn(), resumeMultipartUpload: vi.fn() },
      EXPORT_QUEUE: {
        send: vi.fn(),
        sendBatch: vi.fn().mockRejectedValue(new Error('Queue unavailable')),
      },
    };

    await processScheduledExportWork(env, state);

    expect(state.completeOutboxClaims).not.toHaveBeenCalled();
    expect(state.releaseOutboxClaims).toHaveBeenCalledExactlyOnceWith([
      { id: 'outbox-1', version: 'v1' },
      { id: 'outbox-2', version: 'v2' },
    ]);
    warn.mockRestore();
  });

  it('does not let a failed claim release mask the batch queue failure', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const state = {
      expiredObjects: vi.fn().mockResolvedValue([]),
      markExpired: vi.fn(),
      failedMultipartUploads: vi.fn().mockResolvedValue([]),
      clearMultipartUpload: vi.fn(),
      claimPendingOutbox: vi.fn().mockResolvedValue([
        { id: 'outbox-1', export_id: 'export-1', generation: 1, version: 'v1' },
        { id: 'outbox-2', export_id: 'export-2', generation: 2, version: 'v2' },
      ]),
      completeOutboxClaims: vi.fn(),
      releaseOutboxClaims: vi.fn().mockRejectedValue(new Error('State unavailable')),
    };
    const env = {
      EXPORT_BUCKET: { delete: vi.fn(), resumeMultipartUpload: vi.fn() },
      EXPORT_QUEUE: {
        send: vi.fn(),
        sendBatch: vi.fn().mockRejectedValue(new Error('Queue unavailable')),
      },
    };

    await expect(processScheduledExportWork(env, state)).resolves.toBeUndefined();

    const events = warn.mock.calls.map(
      call => JSON.parse(String(call[0])) as Record<string, unknown>
    );
    expect(events).toEqual([
      expect.objectContaining({
        event: 'export_outbox_dispatch_failed',
        exportId: 'export-1',
        stage: 'release',
        errorName: 'Error',
      }),
      expect.objectContaining({
        event: 'export_outbox_dispatch_failed',
        exportId: 'export-2',
        stage: 'release',
        errorName: 'Error',
      }),
      expect.objectContaining({
        event: 'export_outbox_dispatch_failed',
        exportId: 'export-1',
        errorName: 'Error',
      }),
      expect.objectContaining({
        event: 'export_outbox_dispatch_failed',
        exportId: 'export-2',
        errorName: 'Error',
      }),
    ]);
    expect(state.completeOutboxClaims).not.toHaveBeenCalled();
  });

  it('continues dispatching later rows when a claim state update fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const send = vi
      .fn()
      .mockRejectedValueOnce(new Error('Queue unavailable'))
      .mockResolvedValueOnce(undefined);
    const state = {
      expiredObjects: vi.fn().mockResolvedValue([]),
      markExpired: vi.fn(),
      failedMultipartUploads: vi.fn().mockResolvedValue([]),
      clearMultipartUpload: vi.fn(),
      claimPendingOutbox: vi.fn().mockResolvedValue([
        { id: 'outbox-1', export_id: 'export-1', generation: 1, version: 'v1' },
        { id: 'outbox-2', export_id: 'export-2', generation: 2, version: 'v2' },
      ]),
      completeOutboxClaims: vi.fn().mockRejectedValueOnce(new Error('State unavailable')),
      releaseOutboxClaims: vi.fn().mockRejectedValueOnce(new Error('State unavailable')),
    };
    const env = {
      EXPORT_BUCKET: { delete: vi.fn(), resumeMultipartUpload: vi.fn() },
      EXPORT_QUEUE: { send },
    };

    await expect(processScheduledExportWork(env, state)).resolves.toBeUndefined();

    expect(state.releaseOutboxClaims).toHaveBeenCalledExactlyOnceWith([
      { id: 'outbox-1', version: 'v1' },
    ]);
    expect(state.completeOutboxClaims).toHaveBeenCalledExactlyOnceWith([
      { id: 'outbox-2', version: 'v2' },
    ]);
    expect(send).toHaveBeenLastCalledWith({
      version: 1,
      operation: 'generate',
      exportId: 'export-2',
      generation: 2,
    });
    const events = warn.mock.calls.map(
      call => JSON.parse(String(call[0])) as Record<string, unknown>
    );
    expect(events.map(event => [event.event, event.stage])).toEqual([
      ['export_outbox_dispatch_failed', 'release'],
      ['export_outbox_dispatch_failed', undefined],
      ['export_outbox_dispatch_failed', 'complete'],
    ]);
  });

  it('does not log dispatched rows when the batch claim completion fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const state = {
      expiredObjects: vi.fn().mockResolvedValue([]),
      markExpired: vi.fn(),
      failedMultipartUploads: vi.fn().mockResolvedValue([]),
      clearMultipartUpload: vi.fn(),
      claimPendingOutbox: vi.fn().mockResolvedValue([
        { id: 'outbox-1', export_id: 'export-1', generation: 1, version: 'v1' },
        { id: 'outbox-2', export_id: 'export-2', generation: 2, version: 'v2' },
      ]),
      completeOutboxClaims: vi.fn().mockRejectedValue(new Error('State unavailable')),
      releaseOutboxClaims: vi.fn(),
    };
    const env = {
      EXPORT_BUCKET: { delete: vi.fn(), resumeMultipartUpload: vi.fn() },
      EXPORT_QUEUE: { send: vi.fn(), sendBatch: vi.fn() },
    };

    await expect(processScheduledExportWork(env, state)).resolves.toBeUndefined();

    expect(log).not.toHaveBeenCalled();
    const events = warn.mock.calls.map(
      call => JSON.parse(String(call[0])) as Record<string, unknown>
    );
    expect(events).toEqual([
      expect.objectContaining({
        event: 'export_outbox_dispatch_failed',
        exportId: 'export-1',
        stage: 'complete',
      }),
      expect.objectContaining({
        event: 'export_outbox_dispatch_failed',
        exportId: 'export-2',
        stage: 'complete',
      }),
    ]);
  });
});

// A read failure takes one source out of an export; it does not take the export down.
// The file has to say so, and the header cannot: it is written before the first source is
// read and cannot be amended once a part is uploaded.
describe('export trailer', () => {
  it('marks a clean run complete and names nothing', () => {
    const trailer = JSON.parse(exportTrailer([]).trim()) as {
      type: string;
      complete: boolean;
      failedSources: string[];
    };

    expect(trailer).toEqual({ type: 'trailer', complete: true, failedSources: [] });
  });

  // The consumer's question is "is anything missing", so the answer is a field rather than
  // something to be inferred from an empty array.
  it('names a failed source and marks the run incomplete', () => {
    const trailer = JSON.parse(exportTrailer(['audiences']).trim()) as {
      complete: boolean;
      failedSources: string[];
    };

    expect(trailer.complete).toBe(false);
    expect(trailer.failedSources).toEqual(['audiences']);
  });

  // The underlying error is logged, never exported: a driver message can carry a table
  // name, a column, or a fragment of a query, none of which belongs in a file handed to
  // the person the export is about.
  it('carries no detail about why a source failed', () => {
    const line = exportTrailer(['orb_customer']);

    expect(line).not.toMatch(/error|reason|message|stack/i);
  });

  // Every file ends with one, so a file that lacks it was truncated. That distinction did
  // not exist before: a died-midway export and a complete one looked the same.
  it('ends the file with a single newline-terminated line', () => {
    expect(exportTrailer([]).endsWith('\n')).toBe(true);
    expect(exportTrailer([]).trimEnd().includes('\n')).toBe(false);
  });
});

describe('source read failures', () => {
  // The read and the write share a span, so an error escaping it could be either a bad
  // table or a broken output stream. Only the read is wrapped, and only the wrapped kind
  // is survivable.
  it('distinguishes a source read failure from any other', () => {
    const readFailure = new SourceReadError('audiences', new Error('relation does not exist'));

    expect(readFailure).toBeInstanceOf(SourceReadError);
    expect(readFailure.source).toBe('audiences');
    expect(new Error('stream closed')).not.toBeInstanceOf(SourceReadError);
  });

  // The cause is kept for the log line and deliberately not folded into the message that
  // could reach a file or a user-facing failure.
  it('keeps the underlying cause off its own message', () => {
    const readFailure = new SourceReadError('orb_customer', new Error('column c.foo missing'));

    expect(readFailure.message).not.toContain('column');
    expect((readFailure.cause as Error).message).toBe('column c.foo missing');
  });
});

// Containing source failures must not contain the failures an adapter raises deliberately.
// `kilocode_users` throws TerminalExportError when the subject is absent from the snapshot,
// carrying the message the requester is meant to read. Absorbing that would complete the
// export without an identity section and never say why.
describe('terminal errors are not source failures', () => {
  it('keeps a terminal error distinguishable from a wrapped read failure', () => {
    const terminal = new TerminalExportError(
      'export_identity_row_missing',
      'Your account was not found in the data snapshot this export reads from.',
      'Identity row was not present in the export warehouse'
    );

    expect(terminal).not.toBeInstanceOf(SourceReadError);
    expect(terminal).toBeInstanceOf(TerminalExportError);
    // The redacted message is the point: it survives to the requester only by propagating.
    expect(terminal.redactedMessage).toContain('not found in the data snapshot');
  });

  it('wraps an ordinary read failure and leaves the cause reachable', () => {
    const wrapped = new SourceReadError('audiences', new Error('connection reset'));

    expect(wrapped).toBeInstanceOf(SourceReadError);
    expect(wrapped).not.toBeInstanceOf(TerminalExportError);
  });
});

// Both the failure path and the completion path advance through the sources, and they have
// to agree. Split across two copies of the rule, a change to either was a change to half
// the loop.
describe('source advance', () => {
  const withReader = (name: string): SourceAdapter => sourceAdapter(name, name);
  const withoutReader = (name: string): SourceAdapter => ({ name, warehouseTable: name });

  it('returns the next source that can actually be read', () => {
    const list = [withReader('a'), withReader('b'), withReader('c')];

    expect(nextReadableAdapter(list, list[0]!)?.name).toBe('b');
    expect(nextReadableAdapter(list, list[1]!)?.name).toBe('c');
  });

  // `readPage` is optional on the type, and an adapter without one is not a source that
  // failed — it is a source that was never attemptable.
  it('skips an adapter with no reader rather than stopping on it', () => {
    const list = [withReader('a'), withoutReader('stub'), withReader('c')];

    expect(nextReadableAdapter(list, list[0]!)?.name).toBe('c');
  });

  it('returns null at the end rather than wrapping around', () => {
    const list = [withReader('a'), withReader('b')];

    expect(nextReadableAdapter(list, list[1]!)).toBeNull();
  });
});

describe('streamExportSources', () => {
  const subject = { type: 'user' as const, kiloUserId: 'user-1' };
  const snapshotAt = '2026-01-01T00:00:00.000000Z';

  function streamingWriter(onWrite?: (call: number) => Promise<void> | void): {
    chunks: Uint8Array[];
    write: (chunk: Uint8Array) => Promise<unknown>;
  } {
    const chunks: Uint8Array[] = [];
    const write = vi.fn(async (chunk: Uint8Array) => {
      await onWrite?.(write.mock.calls.length);
      chunks.push(chunk);
    });
    return { chunks, write };
  }

  it('starts the next page read while the current page is still being written', async () => {
    const readPage = vi.fn(async ({ cursor }: { cursor: ExportCursor | null }) =>
      cursor
        ? {
            records: [{ source: 'widgets', field: 'id', value: '2' }],
            nextCursor: null,
          }
        : {
            records: [{ source: 'widgets', field: 'id', value: '1' }],
            nextCursor: { key: ['1'] },
          }
    );
    const adapter: SourceAdapter = { name: 'widgets', warehouseTable: 'widgets', readPage };
    let releaseWrite!: () => void;
    const writeGate = new Promise<void>(resolve => {
      releaseWrite = resolve;
    });
    let writeStarted!: () => void;
    const firstWriteStarted = new Promise<void>(resolve => {
      writeStarted = resolve;
    });
    let writes = 0;
    const writer = {
      write: vi.fn(async () => {
        writes += 1;
        if (writes === 1) {
          writeStarted();
          await writeGate;
        }
      }),
    };

    const running = streamExportSources({
      adapters: [adapter],
      initialAdapter: adapter,
      subject,
      snapshotAt,
      writer,
      encoder: new TextEncoder(),
      processingStartedAt: Date.now(),
    });

    await firstWriteStarted;
    const readsWhileWriting = readPage.mock.calls.length;
    releaseWrite();
    const result = await running;

    expect(readsWhileWriting).toBe(2);
    expect(result.failedSources).toEqual([]);
    expect(result.pageCount).toBe(2);
    expect(result.recordCount).toBe(2);
  });

  it('keeps at most one warehouse query in flight and preserves page and source order', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const first: SourceAdapter = {
      name: 'first',
      warehouseTable: 'first',
      readPage: async ({ cursor }) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await Promise.resolve();
        inFlight -= 1;
        return cursor
          ? { records: [{ source: 'first', field: 'id', value: '2' }], nextCursor: null }
          : {
              records: [{ source: 'first', field: 'id', value: '1' }],
              nextCursor: { key: ['1'] },
            };
      },
    };
    const second: SourceAdapter = {
      name: 'second',
      warehouseTable: 'second',
      readPage: async ({ cursor }) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await Promise.resolve();
        inFlight -= 1;
        return cursor
          ? { records: [{ source: 'second', field: 'id', value: '4' }], nextCursor: null }
          : {
              records: [{ source: 'second', field: 'id', value: '3' }],
              nextCursor: { key: ['1'] },
            };
      },
    };
    const writer = streamingWriter();

    const result = await streamExportSources({
      adapters: [first, second],
      initialAdapter: first,
      subject,
      snapshotAt,
      writer,
      encoder: new TextEncoder(),
      processingStartedAt: Date.now(),
    });

    const output = writer.chunks.map(chunk => new TextDecoder().decode(chunk)).join('');
    expect(maxInFlight).toBe(1);
    expect(output).toBe(
      [
        { source: 'first', field: 'id', value: '1' },
        { source: 'first', field: 'id', value: '2' },
        { source: 'second', field: 'id', value: '3' },
        { source: 'second', field: 'id', value: '4' },
      ]
        .map(record => `${JSON.stringify(record)}\n`)
        .join('')
    );
    expect(result).toMatchObject({ failedSources: [], pageCount: 4, recordCount: 4 });
  });

  it('isolates a prefetched cross-source read failure and advances past it', async () => {
    const failed = vi.fn();
    const a: SourceAdapter = {
      name: 'a',
      warehouseTable: 'a',
      readPage: async () => ({
        records: [{ source: 'a', field: 'id', value: '1' }],
        nextCursor: null,
      }),
    };
    const b: SourceAdapter = {
      name: 'b',
      warehouseTable: 'b',
      readPage: async () => {
        throw new Error('table b is unavailable');
      },
    };
    const c: SourceAdapter = {
      name: 'c',
      warehouseTable: 'c',
      readPage: async () => ({
        records: [{ source: 'c', field: 'id', value: '3' }],
        nextCursor: null,
      }),
    };
    const writer = streamingWriter();

    const result = await streamExportSources({
      adapters: [a, b, c],
      initialAdapter: a,
      subject,
      snapshotAt,
      writer,
      encoder: new TextEncoder(),
      processingStartedAt: Date.now(),
      onSourceFailed: failed,
    });

    expect(result.failedSources).toEqual(['b']);
    expect(failed).toHaveBeenCalledWith('b', expect.any(Error));
    expect(result.recordCount).toBe(2);
    expect(writer.chunks.map(chunk => new TextDecoder().decode(chunk)).join('')).toContain(
      '"source":"c"'
    );
  });

  it('propagates a terminal error raised by a prefetched read unchanged', async () => {
    const terminal = new TerminalExportError(
      'export_identity_row_missing',
      'Your account was not found in the data snapshot this export reads from.',
      'Identity row was not present in the export warehouse'
    );
    const a: SourceAdapter = {
      name: 'a',
      warehouseTable: 'a',
      readPage: async () => ({
        records: [{ source: 'a', field: 'id', value: '1' }],
        nextCursor: null,
      }),
    };
    const b: SourceAdapter = {
      name: 'b',
      warehouseTable: 'b',
      readPage: async () => {
        throw terminal;
      },
    };
    const onSourceFailed = vi.fn();

    await expect(
      streamExportSources({
        adapters: [a, b],
        initialAdapter: a,
        subject,
        snapshotAt,
        writer: streamingWriter(),
        encoder: new TextEncoder(),
        processingStartedAt: Date.now(),
        onSourceFailed,
      })
    ).rejects.toBe(terminal);
    expect(onSourceFailed).not.toHaveBeenCalled();
  });

  it('does not launch a lookahead read once the source processing deadline has passed', async () => {
    const readPage = vi.fn(async () => ({
      records: [{ source: 'widgets', field: 'id', value: '1' }],
      nextCursor: { key: ['1'] },
    }));
    const adapter: SourceAdapter = { name: 'widgets', warehouseTable: 'widgets', readPage };
    const times = [0, 1_000_000];
    const now = vi.fn(() => times.shift() ?? 1_000_000);

    await expect(
      streamExportSources({
        adapters: [adapter],
        initialAdapter: adapter,
        subject,
        snapshotAt,
        writer: streamingWriter(),
        encoder: new TextEncoder(),
        processingStartedAt: 0,
        now,
      })
    ).rejects.toMatchObject({ failureCode: 'export_deadline_exceeded' });
    expect(readPage).toHaveBeenCalledTimes(1);
  });
});

describe('contributor champion export telemetry', () => {
  it('keeps contributor canary PII out of logs and spans', async () => {
    const canaryEmail = 'canary-contributor@example.test';
    const canaryPrEmail = 'canary-pr-author@example.test';
    const canaryProfileUrl = 'https://example.test/canary-profile';
    const canaryPrTitle = 'Synthetic canary PR title';
    const canaryMarkers = [canaryEmail, canaryPrEmail, canaryProfileUrl, canaryPrTitle];

    const warehouseQuery: ReplicaQuery = async text => {
      if (text.includes('\nFROM contributor_champion_memberships')) {
        return [
          {
            id: 'membership-canary-1',
            contributor_id: 'contributor-canary-1',
            selected_tier: 'champion',
            enrolled_tier: 'ambassador',
            enrolled_at: '2026-02-04T05:06:07.000Z',
            credit_amount_microdollars: 5000000,
            credits_last_granted_at: '2026-02-05T06:07:08.000Z',
            credits_window_granted_microdollars: 2500000,
          },
        ];
      }
      if (text.includes('\nFROM contributor_champion_contributors')) {
        return [
          {
            id: 'contributor-canary-1',
            github_login: 'canary-login',
            github_profile_url: canaryProfileUrl,
            github_user_id: 987654321,
            first_contribution_at: '2026-01-02T03:04:05.000Z',
            last_contribution_at: '2026-02-03T04:05:06.000Z',
            all_time_contributions: 7,
            manual_email: canaryEmail,
          },
        ];
      }
      if (text.includes('\nFROM contributor_champion_events')) {
        return [
          {
            id: 'event-canary-1',
            contributor_id: 'contributor-canary-1',
            repo_full_name: 'example/repo',
            github_pr_number: 42,
            github_pr_url: 'https://example.test/pr/42',
            github_pr_title: canaryPrTitle,
            github_author_login: 'canary-login',
            github_author_email: canaryPrEmail,
            merged_at: '2026-02-03T04:05:06.000Z',
          },
        ];
      }
      return [];
    };
    const contributorAdapters = createSourceAdapters({ warehouseQuery }).filter(adapter =>
      adapter.name.startsWith('contributor_champion_')
    );
    expect(contributorAdapters).toHaveLength(3);

    const consoleCalls: string[] = [];
    const capture = (...args: unknown[]) => {
      consoleCalls.push(args.map(String).join(' '));
    };
    vi.spyOn(console, 'log').mockImplementation(capture);
    vi.spyOn(console, 'warn').mockImplementation(capture);
    vi.spyOn(console, 'error').mockImplementation(capture);
    const spanAttributes: string[] = [];
    const spanImplementation = (name: string, callback: (span: unknown) => unknown): unknown =>
      callback({
        isTraced: true,
        setAttribute: (key: string, value: unknown) => {
          spanAttributes.push(`${name}:${key}=${String(value)}`);
        },
      });
    vi.spyOn(tracing, 'enterSpan').mockImplementation(
      spanImplementation as unknown as typeof tracing.enterSpan
    );

    const chunks: Uint8Array[] = [];
    const writer = {
      write: vi.fn(async (chunk: Uint8Array) => {
        chunks.push(chunk);
      }),
    };
    const adapters: SourceAdapter[] = [
      ...contributorAdapters,
      {
        name: 'contributor_champion_failing_source',
        readPage: async () => {
          throw new Error(`query failure carrying ${canaryMarkers.join(' ')}`);
        },
      },
    ];

    const result = await streamExportSources({
      adapters,
      initialAdapter: adapters[0]!,
      subject: { type: 'user', kiloUserId: 'user-1' },
      snapshotAt: '2026-01-01T00:00:00.000000Z',
      writer,
      encoder: new TextEncoder(),
      processingStartedAt: Date.now(),
      onSourceFailed: (source, cause) => {
        logExportEvent('warn', 'export_source_failed', {
          exportId: 'export-canary-1',
          source,
          ...safeError(cause),
        });
      },
    });

    const exportFile = chunks.map(chunk => new TextDecoder().decode(chunk)).join('');
    expect(exportFile).toContain(canaryEmail);
    expect(exportFile).toContain(canaryProfileUrl);
    expect(exportFile).toContain(canaryPrTitle);
    expect(exportFile).toContain(canaryPrEmail);
    expect(result.failedSources).toEqual(['contributor_champion_failing_source']);

    const telemetry = [...consoleCalls, ...spanAttributes].join('\n');
    for (const marker of canaryMarkers) {
      expect(telemetry).not.toContain(marker);
    }
    expect(spanAttributes.length).toBeGreaterThan(0);
  });
});

describe('api request log export telemetry', () => {
  it('reads R2 payloads into the export and keeps canary PII out of logs and spans', async () => {
    const logId = '11111111-1111-4111-8111-111111111111';
    const createdAt = '2026-08-02T10:00:00.000Z';
    const expectedKey = `2026/08/02/${logId}.json`;
    const canaryMarkers = [
      'CANARY_REQUEST_PII',
      'CANARY_RESPONSE_PII',
      'CANARY_ERROR_PII',
      'CANARY_ENKRYPT_PII',
      'CANARY_READ_ERROR_PII',
    ];
    const bucketGet = vi.fn(async (key: string) => {
      if (key !== expectedKey) return null;
      return {
        text: async () =>
          JSON.stringify({
            version: 2,
            request: { prompt: canaryMarkers[0] },
            response: canaryMarkers[1],
            response_truncated: false,
            error: { message: canaryMarkers[2], details: canaryMarkers[4] },
            enkrypt: [{ text: canaryMarkers[3] }],
          }),
      };
    });
    const warehouseQuery: ReplicaQuery = async () => [
      {
        id: logId,
        created_at: createdAt,
        generation_id: 'generation-canary-1',
        session_id: 'session-canary-1',
        requested_model: 'canary-model',
      },
    ];
    const adapters = createExportSourceAdapters(
      { API_REQUEST_LOG_BUCKET: { get: bucketGet } as unknown as R2Bucket },
      warehouseQuery
    ).filter(adapter => adapter.name === 'api_request_log_2');
    expect(adapters).toHaveLength(1);

    const consoleCalls: string[] = [];
    const capture = (...args: unknown[]) => {
      consoleCalls.push(args.map(String).join(' '));
    };
    vi.spyOn(console, 'log').mockImplementation(capture);
    vi.spyOn(console, 'warn').mockImplementation(capture);
    vi.spyOn(console, 'error').mockImplementation(capture);
    const spanAttributes: string[] = [];
    const spanImplementation = (name: string, callback: (span: unknown) => unknown): unknown =>
      callback({
        isTraced: true,
        setAttribute: (key: string, value: unknown) => {
          spanAttributes.push(`${name}:${key}=${String(value)}`);
        },
      });
    vi.spyOn(tracing, 'enterSpan').mockImplementation(
      spanImplementation as unknown as typeof tracing.enterSpan
    );

    const chunks: Uint8Array[] = [];
    const writer = {
      write: vi.fn(async (chunk: Uint8Array) => {
        chunks.push(chunk);
      }),
    };
    const failingSource: SourceAdapter = {
      name: 'api_request_log_failing_source',
      readPage: async () => {
        throw new Error(`simulated read error carrying ${canaryMarkers[4]}`);
      },
    };
    const streamingAdapters = [...adapters, failingSource];
    const result = await streamExportSources({
      adapters: streamingAdapters,
      initialAdapter: streamingAdapters[0]!,
      subject: { type: 'user', kiloUserId: 'user-1' },
      snapshotAt: '2026-01-01T00:00:00.000000Z',
      writer,
      encoder: new TextEncoder(),
      processingStartedAt: Date.now(),
      onSourceFailed: (source, cause) => {
        logExportEvent('warn', 'export_source_failed', {
          exportId: 'export-canary-api-request-log',
          source,
          ...safeError(cause),
        });
      },
    });

    expect(bucketGet).toHaveBeenCalledWith(expectedKey);
    const exportFile = chunks.map(chunk => new TextDecoder().decode(chunk)).join('');
    for (const marker of canaryMarkers) {
      expect(exportFile).toContain(marker);
    }
    for (const field of [
      'created_at',
      'generation_id',
      'session_id',
      'requested_model',
      'request',
      'response',
      'response_truncated',
      'error',
      'enkrypt',
    ]) {
      expect(exportFile).toContain(`"field":"${field}"`);
    }
    expect(result.failedSources).toEqual(['api_request_log_failing_source']);

    const telemetry = [...consoleCalls, ...spanAttributes].join('\n');
    for (const marker of canaryMarkers) {
      expect(telemetry).not.toContain(marker);
    }
    expect(spanAttributes.length).toBeGreaterThan(0);
  });
});

describe('bot request and briefing snapshot export telemetry', () => {
  const CANARY_MARKERS = [
    'CANARY_BOT_USER_MESSAGE_PII',
    'CANARY_BOT_ERROR_MESSAGE_PII',
    'CANARY_BOT_STEP_PII',
    'CANARY_BOT_FINAL_MESSAGE_PII',
    'CANARY_BOT_FINAL_MESSAGE_ERROR_PII',
    'CANARY_BRIEFING_FACTS_PII',
    'CANARY_BRIEFING_SUMMARY_PII',
  ];

  const BOT_REQUEST_ROW = {
    id: '33333333-3333-4333-8333-333333333333',
    platform_integration_id: '11111111-1111-4111-8111-111111111111',
    platform: 'slack',
    platform_thread_id: 'thread-1',
    platform_message_id: 'message-1',
    user_message: CANARY_MARKERS[0],
    status: 'failed',
    error_message: CANARY_MARKERS[1],
    model_used: 'synthetic/model',
    steps: [{ label: CANARY_MARKERS[2] }],
    cloud_agent_session_id: 'cloud-session-1',
    response_time_ms: 1234,
  };

  const BOT_REQUEST_SESSION_ROW = {
    id: '44444444-4444-4444-8444-444444444444',
    bot_request_id: BOT_REQUEST_ROW.id,
    spawn_group_id: null,
    cloud_agent_session_id: 'cloud-session-1',
    kilo_session_id: 'kilo-session-1',
    execution_id: 'execution-1',
    status: 'completed',
    mode: 'code',
    github_repo: 'example/repo',
    gitlab_project: null,
    callback_step: 2,
    error_message: null,
    final_message: CANARY_MARKERS[3],
    final_message_fetched_at: '2026-01-01T00:02:00.000Z',
    final_message_error: CANARY_MARKERS[4],
    terminal_at: '2026-01-01T00:03:00.000Z',
    continuation_started_at: null,
  };

  const BRIEFING_SNAPSHOT_ROW = {
    id: '66666666-6666-4666-8666-666666666666',
    context_key: 'personal',
    timezone: 'Europe/Amsterdam',
    language: 'en',
    local_date: '2026-01-01',
    captured_at: '2026-01-01T05:00:00.000Z',
    night_start_at: '2026-01-01T00:00:00.000Z',
    cutoff_at: '2026-01-01T04:00:00.000Z',
    morning_end_at: '2026-01-01T06:00:00.000Z',
    published_at: '2026-01-01T05:05:00.000Z',
    read_at: null,
    dismissed_at: null,
    facts: { marker: CANARY_MARKERS[5] },
    summary: { text: CANARY_MARKERS[6] },
    notification_sent_at: null,
    expires_at: '2026-01-31T05:00:00.000Z',
  };

  const TARGET_SOURCES = [
    'bot_requests',
    'bot_request_cloud_agent_sessions',
    'agent_briefing_snapshots',
  ] as const;

  function captureTelemetry() {
    const consoleCalls: string[] = [];
    const capture = (...args: unknown[]) => {
      consoleCalls.push(args.map(String).join(' '));
    };
    vi.spyOn(console, 'log').mockImplementation(capture);
    vi.spyOn(console, 'warn').mockImplementation(capture);
    vi.spyOn(console, 'error').mockImplementation(capture);
    const spanAttributes: string[] = [];
    const spanImplementation = (name: string, callback: (span: unknown) => unknown): unknown =>
      callback({
        isTraced: true,
        setAttribute: (key: string, value: unknown) => {
          spanAttributes.push(`${name}:${key}=${String(value)}`);
        },
      });
    vi.spyOn(tracing, 'enterSpan').mockImplementation(
      spanImplementation as unknown as typeof tracing.enterSpan
    );
    return { consoleCalls, spanAttributes };
  }

  it('streams canary fields only to the export archive and keeps them out of logs and spans', async () => {
    const warehouseQuery: ReplicaQuery = async text => {
      if (text.includes('\nFROM bot_request_cloud_agent_sessions')) {
        return [BOT_REQUEST_SESSION_ROW];
      }
      if (text.includes('\nFROM bot_requests')) return [BOT_REQUEST_ROW];
      if (text.includes('\nFROM agent_briefing_snapshots')) return [BRIEFING_SNAPSHOT_ROW];
      return [];
    };
    const adapters = createSourceAdapters({ warehouseQuery }).filter(adapter =>
      (TARGET_SOURCES as readonly string[]).includes(adapter.name)
    );
    expect(adapters.map(adapter => adapter.name)).toEqual([...TARGET_SOURCES]);
    const { consoleCalls, spanAttributes } = captureTelemetry();
    const chunks: Uint8Array[] = [];

    const result = await streamExportSources({
      adapters,
      initialAdapter: adapters[0]!,
      subject: { type: 'user', kiloUserId: 'user-1' },
      snapshotAt: '2026-01-01T00:00:00.000000Z',
      writer: {
        write: vi.fn(async (chunk: Uint8Array) => {
          chunks.push(chunk);
        }),
      },
      encoder: new TextEncoder(),
      processingStartedAt: Date.now(),
      onSourceFailed: (source, cause) => {
        logExportEvent('warn', 'export_source_failed', {
          exportId: 'export-canary-bot-export',
          source,
          ...safeError(cause),
        });
      },
    });

    const exportFile = chunks.map(chunk => new TextDecoder().decode(chunk)).join('');
    for (const marker of CANARY_MARKERS) expect(exportFile).toContain(marker);
    for (const field of [
      'user_message',
      'error_message',
      'steps',
      'final_message',
      'final_message_error',
      'facts',
      'summary',
    ]) {
      expect(exportFile).toContain(`"field":"${field}"`);
    }
    expect(result.failedSources).toEqual([]);
    const telemetry = [...consoleCalls, ...spanAttributes].join('\n');
    for (const marker of CANARY_MARKERS) expect(telemetry).not.toContain(marker);
    expect(spanAttributes.length).toBeGreaterThan(0);
  });

  it('keeps canary markers out of logs and spans when a warehouse query fails', async () => {
    const canaryError = CANARY_MARKERS.join(' ');
    const warehouseQuery: ReplicaQuery = async () => {
      throw new Error(`simulated warehouse read failure carrying ${canaryError}`);
    };
    const adapters = createSourceAdapters({ warehouseQuery }).filter(adapter =>
      (TARGET_SOURCES as readonly string[]).includes(adapter.name)
    );
    const { consoleCalls, spanAttributes } = captureTelemetry();
    const chunks: Uint8Array[] = [];

    const result = await streamExportSources({
      adapters,
      initialAdapter: adapters[0]!,
      subject: { type: 'user', kiloUserId: 'user-1' },
      snapshotAt: '2026-01-01T00:00:00.000000Z',
      writer: {
        write: vi.fn(async (chunk: Uint8Array) => {
          chunks.push(chunk);
        }),
      },
      encoder: new TextEncoder(),
      processingStartedAt: Date.now(),
      onSourceFailed: (source, cause) => {
        logExportEvent('warn', 'export_source_failed', {
          exportId: 'export-canary-bot-export-error',
          source,
          ...safeError(cause),
        });
      },
    });

    expect(result.failedSources).toEqual([...TARGET_SOURCES]);
    const exportFile = chunks.map(chunk => new TextDecoder().decode(chunk)).join('');
    expect(exportFile).not.toContain(canaryError);
    const telemetry = [...consoleCalls, ...spanAttributes].join('\n');
    for (const marker of CANARY_MARKERS) expect(telemetry).not.toContain(marker);
    expect(spanAttributes.length).toBeGreaterThan(0);
  });
});

describe('dispatchReadyNotifications', () => {
  const pending = { pendingNotifications: async () => [{ id: 'export-1' }, { id: 'export-2' }] };
  const sts = (minted: unknown[]) => ({
    async mintTokens(request: { tokens: { audience: string; scope: string }[] }) {
      minted.push(request);
      return {
        status: 'ok' as const,
        tokens: request.tokens.map(({ audience, scope }) => ({
          status: 'issued' as const,
          audience,
          scope,
          token: 'sts-ready-token',
          jti: 'jti-ready',
          expiresAt: Math.floor(Date.now() / 1000) + 300,
        })),
      };
    },
    // The token arm must never read the bundle; the shared-key case supplies its own reply.
    async getBundle(): Promise<never> {
      throw new Error('dispatchReadyNotifications tests never read a bundle');
    },
  });

  it('sends each ready callback with a web:user-data-exports.ready STS token on the local stack', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const minted: unknown[] = [];
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null));

    await dispatchReadyNotifications(
      {
        USER_DATA_EXPORT_WEB_URL: 'https://api.kilo.ai',
        STS_ISSUER: LOCAL_STS_ISSUER,
        STS: sts(minted),
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-user-data-export-test-broker-key',
      },
      pending
    );

    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const [url, init] of fetchMock.mock.calls) {
      expect(url instanceof URL ? url.href : url).toBe(
        'https://api.kilo.ai/api/internal/user-data-exports/ready'
      );
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe('Bearer sts-ready-token');
      expect(headers.has('x-internal-api-key')).toBe(false);
      expect(init?.redirect).toBe('manual');
    }
    expect(minted).toEqual([
      { tokens: [{ audience: 'web', scope: 'web:user-data-exports.ready' }] },
    ]);
  });

  it('sends the internal secret, and mints nothing, outside production and the local stack', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const minted: unknown[] = [];
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null));
    const getBundle = vi.fn(testSts({ INTERNAL_API_SECRET: 'shared-secret' }).getBundle);

    await dispatchReadyNotifications(
      {
        USER_DATA_EXPORT_WEB_URL: 'https://api.kilo.ai',
        STS: { ...sts(minted), getBundle },
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-user-data-export-test-broker-key',
      },
      pending
    );

    const headers = new Headers(fetchMock.mock.calls[0]?.[1]?.headers);
    expect(headers.get('x-internal-api-key')).toBe('shared-secret');
    expect(headers.has('authorization')).toBe(false);
    expect(minted).toEqual([]);
    // One read for the whole sweep, however many items it sends.
    expect(getBundle).toHaveBeenCalledOnce();
  });

  it('leaves the sweep for the next run when no credential can be built', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null));

    // The shared key is missing and the source cannot serve it: a credential failure, reported like
    // the unavailable path, not a rejected sweep.
    await expect(
      dispatchReadyNotifications({ USER_DATA_EXPORT_WEB_URL: 'https://api.kilo.ai' }, pending)
    ).resolves.toBeUndefined();

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends nothing, leaving every item leased, when no token can be had', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null));

    await dispatchReadyNotifications(
      {
        USER_DATA_EXPORT_WEB_URL: 'https://api.kilo.ai',
        WORKER_ENV: 'production',
      },
      pending
    );

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends with a minted token in production without a sender selector', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const minted: unknown[] = [];
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null));
    const state = { pendingNotifications: vi.fn(async () => [{ id: 'export-1' }]) };

    // No INTERNAL_API_SECRET at all: the token path must not need it, or a cutover that drops the
    // shared key would fail the sweep.
    await dispatchReadyNotifications(
      {
        USER_DATA_EXPORT_WEB_URL: 'https://api.kilo.ai',
        WORKER_ENV: 'production',
        STS: sts(minted),
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-user-data-export-test-broker-key',
      },
      state
    );

    expect(state.pendingNotifications).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const headers = new Headers(fetchMock.mock.calls[0]?.[1]?.headers);
    expect(headers.get('authorization')).toBe('Bearer sts-ready-token');
    expect(headers.has('x-internal-api-key')).toBe(false);
    expect(minted).toHaveLength(1);
  });

  it('does not send a callback or read the shared key when production mint is unavailable', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null));
    const getBundle = vi.fn(testSts({ INTERNAL_API_SECRET: 'shared-secret' }).getBundle);
    const mintTokens = vi.fn(async () => ({
      status: 'unavailable' as const,
      retryAfterSeconds: 10,
    }));

    await dispatchReadyNotifications(
      {
        USER_DATA_EXPORT_WEB_URL: 'https://api.kilo.ai',
        WORKER_ENV: 'production',
        STS: { getBundle, mintTokens },
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-user-data-export-test-broker-key',
      },
      pending
    );

    expect(mintTokens).toHaveBeenCalledWith(
      { tokens: [{ audience: 'web', scope: 'web:user-data-exports.ready' }] },
      expect.any(String)
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getBundle).not.toHaveBeenCalled();
  });

  it('does not read any secret when nothing is pending', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null));

    // A read without STS would throw, so resolving proves none happened.
    await expect(
      dispatchReadyNotifications(
        { USER_DATA_EXPORT_WEB_URL: 'https://api.kilo.ai' },
        { pendingNotifications: async () => [] }
      )
    ).resolves.toBeUndefined();

    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('writeExportRecords', () => {
  const records = [
    { source: 'kilocode_users', field: 'email', value: 'a@example.com' },
    { source: 'kilocode_users', field: 'name', value: 'Zoë 🚀' },
    { source: 'kilocode_users', field: 'active', value: true },
  ];

  function collectingWriter() {
    const chunks: Uint8Array[] = [];
    return {
      chunks,
      write: vi.fn(async (chunk: Uint8Array) => {
        chunks.push(chunk);
      }),
    };
  }

  it('writes byte-for-byte identical JSONL with bounded chunk writes', async () => {
    const writer = collectingWriter();
    const encoder = new TextEncoder();
    const bytes = await writeExportRecords(records, writer, { encoder, maxChunkChars: 128 });
    const expected = encoder.encode(records.map(record => `${JSON.stringify(record)}\n`).join(''));

    expect(writer.chunks.length).toBeGreaterThan(1);
    expect(writer.chunks.length).toBeLessThan(records.length);
    expect(writer.write).toHaveBeenCalledTimes(writer.chunks.length);

    const combined = new Uint8Array(bytes);
    let offset = 0;
    for (const chunk of writer.chunks) {
      const text = new TextDecoder().decode(chunk);
      expect(text.length).toBeLessThanOrEqual(128);
      expect(text.endsWith('\n')).toBe(true);
      combined.set(chunk, offset);
      offset += chunk.byteLength;
    }
    expect(offset).toBe(bytes);
    expect(combined).toEqual(expected);
  });

  it('counts UTF-8 bytes rather than UTF-16 code units', async () => {
    const writer = collectingWriter();
    const value = 'Zoë 🚀';
    const bytes = await writeExportRecords(
      [{ source: 'kilocode_users', field: 'name', value }],
      writer
    );

    const serialized = JSON.stringify({ source: 'kilocode_users', field: 'name', value });
    expect(bytes).toBe(new TextEncoder().encode(`${serialized}\n`).byteLength);
    expect(bytes).toBeGreaterThan(serialized.length + 1);
  });

  it('performs zero encodes and zero writes for an empty page', async () => {
    const encode = vi.spyOn(TextEncoder.prototype, 'encode');
    const writer = collectingWriter();

    try {
      await expect(writeExportRecords([], writer, { encoder: new TextEncoder() })).resolves.toBe(0);

      expect(encode).not.toHaveBeenCalled();
      expect(writer.write).not.toHaveBeenCalled();
    } finally {
      encode.mockRestore();
    }
  });

  it('flushes a single record larger than the chunk bound on its own', async () => {
    const oversized = { source: 'kilocode_users', field: 'bio', value: 'x'.repeat(200) };
    const writer = collectingWriter();

    const bytes = await writeExportRecords([oversized], writer, { maxChunkChars: 128 });

    expect(writer.chunks).toHaveLength(1);
    expect(bytes).toBe(writer.chunks[0]?.byteLength);
    expect(new TextDecoder().decode(writer.chunks[0])).toBe(`${JSON.stringify(oversized)}\n`);
  });

  it('encodes once per written chunk rather than once per record', async () => {
    const many = Array.from({ length: 500 }, (_, index) => ({
      source: 'kilocode_users',
      field: 'row',
      value: index,
    }));
    const encode = vi.spyOn(TextEncoder.prototype, 'encode');
    const writer = collectingWriter();

    try {
      await writeExportRecords(many, writer, { encoder: new TextEncoder() });

      expect(writer.write.mock.calls.length).toBeLessThan(many.length / 10);
      expect(encode).toHaveBeenCalledTimes(writer.write.mock.calls.length);
    } finally {
      encode.mockRestore();
    }
  });

  it('propagates writer rejections unchanged', async () => {
    const failure = new Error('stream aborted');
    const writer = { write: vi.fn().mockRejectedValue(failure) };

    await expect(writeExportRecords(records, writer)).rejects.toBe(failure);
  });
});

describe('v2 session transcript export', () => {
  const SESSION_ROW = {
    session_id: 'ses_alpha',
    kilo_user_id: 'user-1',
    title: 'CANARY_SESSION_METADATA_PII',
  };

  const captureSpan = (spanAttributes: string[]) =>
    ((name: string, callback: (span: unknown) => unknown) =>
      callback({
        isTraced: true,
        setAttribute: (key: string, value: unknown) => {
          spanAttributes.push(`${name}:${key}=${String(value)}`);
        },
      })) as unknown as typeof tracing.enterSpan;

  function transcriptEnvironment(
    response: (request: Request) => Promise<Response>,
    options: { sessionIngest?: boolean; sts?: boolean } = {}
  ) {
    const minted: unknown[] = [];
    const requests: Request[] = [];
    const responses: Response[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      requests.push(request);
      const result = await response(request);
      responses.push(result);
      return result;
    });
    const env = {
      API_REQUEST_LOG_BUCKET: { get: vi.fn(async () => null) },
      WORKER_ENV: 'production',
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-user-data-export-test-broker-key',
      ...(options.sts === false
        ? {}
        : {
            STS: {
              async mintTokens(request: { tokens: { audience: string; scope: string }[] }) {
                minted.push(request);
                return {
                  status: 'ok' as const,
                  tokens: request.tokens.map(({ audience, scope }) => ({
                    status: 'issued' as const,
                    audience,
                    scope,
                    token: 'session-transcript-token',
                    jti: 'jti-session-transcript',
                    expiresAt: Math.floor(Date.now() / 1000) + 300,
                  })),
                };
              },
              async getBundle(): Promise<never> {
                throw new Error('transcript reads mint service tokens only');
              },
            },
          }),
      ...(options.sessionIngest === false ? {} : { SESSION_INGEST: { fetch: fetchMock } }),
    };
    return { env: env as unknown as ExportEnv, minted, requests, responses };
  }

  function transcriptAdapter(env: ExportEnv): SourceAdapter {
    const adapter = createExportSourceAdapters(env, warehouseQuery).find(
      candidate => candidate.name === 'cli_sessions_v2'
    );
    if (!adapter) throw new Error('missing cli_sessions_v2 adapter');
    return adapter;
  }

  async function streamAdapter(
    adapter: SourceAdapter,
    onSourceFailed: (source: string, cause: unknown) => void = () => undefined
  ) {
    const chunks: Uint8Array[] = [];
    const result = await streamExportSources({
      adapters: [adapter],
      initialAdapter: adapter,
      subject: { type: 'user', kiloUserId: 'user-1' },
      snapshotAt: '2026-01-01T00:00:00.000000Z',
      writer: {
        write: vi.fn(async (chunk: Uint8Array) => {
          chunks.push(chunk);
        }),
      },
      encoder: new TextEncoder(),
      processingStartedAt: Date.now(),
      onSourceFailed,
    });
    return {
      result,
      exportFile: chunks.map(chunk => new TextDecoder().decode(chunk)).join(''),
    };
  }

  const warehouseQuery: ReplicaQuery = async () => [SESSION_ROW];
  const readInput = {
    subject: { type: 'user', kiloUserId: 'user-1' },
    snapshotAt: '2026-01-01T00:00:00.000Z',
    cursor: null,
    limit: 10,
  } as const;

  it('mints the session-ingest export scope and embeds the returned transcript', async () => {
    const { env, minted, requests } = transcriptEnvironment(async () =>
      Response.json({ events: [{ text: 'CANARY_TRANSCRIPT_PII' }] })
    );
    const adapter = createExportSourceAdapters(env, warehouseQuery).find(
      candidate => candidate.name === 'cli_sessions_v2'
    );
    if (!adapter) throw new Error('missing cli_sessions_v2 adapter');

    const page = await adapter.readPage?.(readInput);

    expect(minted).toEqual([
      { tokens: [{ audience: 'session-ingest', scope: 'session-ingest:user-data-export.read' }] },
    ]);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe(
      'https://session-ingest/internal/user-data-export/session-transcript'
    );
    expect(requests[0]?.headers.get('authorization')).toBe('Bearer session-transcript-token');
    expect(await requests[0]?.json()).toEqual({ sessionId: 'ses_alpha', kiloUserId: 'user-1' });
    expect(page?.records.find(record => record.field === 'title')?.value).toBe(
      'CANARY_SESSION_METADATA_PII'
    );
    expect(page?.records.find(record => record.field === 'transcript')?.value).toBe(
      JSON.stringify({ events: [{ text: 'CANARY_TRANSCRIPT_PII' }] })
    );
  });

  it('treats the route not-found payload as a missing transcript', async () => {
    const { env, responses } = transcriptEnvironment(async () =>
      Response.json({ error: 'session_transcript_not_found' }, { status: 404 })
    );

    const page = await transcriptAdapter(env).readPage?.(readInput);

    expect(page?.records.find(record => record.field === 'transcript')?.value).toBeNull();
    expect(responses[0]?.bodyUsed).toBe(true);
  });

  it('fails the cli_sessions_v2 source on an unexpected 404 response', async () => {
    const canary = 'CANARY_UNEXPECTED_404_PII';
    const { env } = transcriptEnvironment(async () =>
      Response.json({ error: canary }, { status: 404 })
    );
    const consoleCalls: string[] = [];
    const capture = (...args: unknown[]) => {
      consoleCalls.push(args.map(String).join(' '));
    };
    vi.spyOn(console, 'warn').mockImplementation(capture);
    const spanAttributes: string[] = [];
    vi.spyOn(tracing, 'enterSpan').mockImplementation(captureSpan(spanAttributes));

    const { result, exportFile } = await streamAdapter(transcriptAdapter(env), (source, cause) => {
      logExportEvent('warn', 'export_source_failed', {
        exportId: 'export-canary-unexpected-404',
        source,
        ...safeError(cause),
      });
    });

    expect(result.failedSources).toEqual(['cli_sessions_v2']);
    expect(exportFile).not.toContain(canary);
    expect([...consoleCalls, ...spanAttributes].join('\n')).not.toContain(canary);
  });

  it('fails the cli_sessions_v2 source on a non-200 response and cancels its body', async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('CANARY_NON_200_PII'));
      },
      cancel() {
        cancelled = true;
      },
    });
    const { env } = transcriptEnvironment(async () => new Response(body, { status: 503 }));

    await expect(transcriptAdapter(env).readPage?.(readInput)).rejects.toThrow(
      'session transcript service responded 503'
    );
    expect(cancelled).toBe(true);
  });
  it.each<{
    name: string;
    response: () => Promise<Response>;
    options: { sessionIngest?: boolean; sts?: boolean };
    expected: { errorCode: string; reason: string; statusCode?: number };
  }>([
    {
      name: 'non-200 response with canary body',
      response: async () =>
        new Response('CANARY_FAILURE_BODY_PII', {
          status: 503,
          statusText: 'CANARY_FAILURE_TEXT_PII',
        }),
      options: {},
      expected: {
        errorCode: 'TRANSCRIPT_HTTP_ERROR',
        reason: 'http_status',
        statusCode: 503,
      },
    },
    {
      name: 'unexpected 404 payload',
      response: async () =>
        Response.json({ error: 'CANARY_UNEXPECTED_404_TELEMETRY_PII' }, { status: 404 }),
      options: {},
      expected: {
        errorCode: 'TRANSCRIPT_UNEXPECTED_404',
        reason: 'unexpected_not_found',
        statusCode: 404,
      },
    },
    {
      name: 'missing transcript service binding',
      response: async () => Response.json({}),
      options: { sessionIngest: false },
      expected: {
        errorCode: 'TRANSCRIPT_BINDING_MISSING',
        reason: 'binding_unavailable',
      },
    },
    {
      name: 'unavailable STS credential',
      response: async () => Response.json({}),
      options: { sts: false },
      expected: {
        errorCode: 'TRANSCRIPT_CREDENTIAL_UNAVAIL',
        reason: 'sts_binding_missing',
      },
    },
    {
      name: 'thrown fetch timeout',
      response: async () => {
        throw new DOMException('CANARY_TIMEOUT_DETAIL_PII', 'TimeoutError');
      },
      options: {},
      expected: {
        errorCode: 'TRANSCRIPT_TIMEOUT',
        reason: 'timeout',
      },
    },
    {
      name: 'thrown fetch connection failure',
      response: async () => {
        throw new TypeError('fetch failed: CANARY_CONNECTION_DETAIL_PII');
      },
      options: {},
      expected: {
        errorCode: 'TRANSCRIPT_FETCH_FAILED',
        reason: 'connection',
      },
    },
  ])(
    'emits bounded source-failure telemetry for $name',
    async ({ response, options, expected }) => {
      const canaries = [
        'CANARY_FAILURE_BODY_PII',
        'CANARY_FAILURE_TEXT_PII',
        'CANARY_UNEXPECTED_404_TELEMETRY_PII',
        'CANARY_TIMEOUT_DETAIL_PII',
        'CANARY_CONNECTION_DETAIL_PII',
      ];
      const { env } = transcriptEnvironment(response, options);
      const warnings: string[] = [];
      vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
        warnings.push(args.map(String).join(' '));
      });
      const spanAttributes = new Map<string, string>();
      vi.spyOn(tracing, 'enterSpan').mockImplementation(((
        name: string,
        callback: (span: unknown) => unknown
      ) =>
        callback({
          isTraced: true,
          setAttribute: (key: string, value: unknown) => {
            spanAttributes.set(`${name}:${key}`, String(value));
          },
        })) as unknown as typeof tracing.enterSpan);

      const { result } = await streamAdapter(transcriptAdapter(env), (source, cause) => {
        logExportEvent('warn', 'export_source_failed', {
          exportId: 'export-failure-telemetry',
          source,
          ...safeError(cause),
        });
      });

      expect(result.failedSources).toEqual(['cli_sessions_v2']);
      expect(warnings).toHaveLength(1);
      expect(JSON.parse(warnings[0]!)).toEqual({
        event: 'export_source_failed',
        service: 'user-data-export',
        exportId: 'export-failure-telemetry',
        source: 'cli_sessions_v2',
        errorName: 'SessionTranscriptFetchError',
        ...expected,
      });
      expect(spanAttributes.get('export_source_page:export.page.failed')).toBe('true');
      expect(spanAttributes.get('export_source_page:errorName')).toBe(
        'SessionTranscriptFetchError'
      );
      expect(spanAttributes.get('export_source_page:errorCode')).toBe(expected.errorCode);
      expect(spanAttributes.get('export_source_page:reason')).toBe(expected.reason);
      expect(spanAttributes.get('export_source_page:statusCode')).toBe(
        expected.statusCode === undefined ? undefined : String(expected.statusCode)
      );
      const telemetry = [...warnings, ...spanAttributes.values()].join('\n');
      for (const canary of canaries) expect(telemetry).not.toContain(canary);
    }
  );

  it('passes a timeout signal to the transcript request', async () => {
    const { env, requests } = transcriptEnvironment(async () => Response.json({ ok: true }));

    await transcriptAdapter(env).readPage?.(readInput);

    expect(requests[0]?.signal).toBeInstanceOf(AbortSignal);
    expect(requests[0]?.signal.aborted).toBe(false);
  });

  it('bounds the transcript response body and cancels an oversized stream', async () => {
    const chunk = new Uint8Array(1024 * 1024);
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
    const { env } = transcriptEnvironment(async () => new Response(body, { status: 200 }));

    await expect(transcriptAdapter(env).readPage?.(readInput)).rejects.toThrow(
      'session transcript response exceeded the size limit'
    );
    await expect.poll(() => cancelled).toBe(true);
  });

  it('fails the source when the transcript request aborts during the body read', async () => {
    const controller = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
    const body = new ReadableStream<Uint8Array>({
      pull(readController) {
        controller.abort();
        readController.enqueue(new TextEncoder().encode('CANARY_ABORTED_TRANSCRIPT_PII'));
      },
    });
    const { env } = transcriptEnvironment(async () => new Response(body, { status: 200 }));

    await expect(transcriptAdapter(env).readPage?.(readInput)).rejects.toMatchObject({
      code: 'TRANSCRIPT_ABORTED',
      reason: 'aborted',
    });
    expect(timeout).toHaveBeenCalled();
  });

  it('classifies a transcript body timeout as TRANSCRIPT_TIMEOUT in logs and spans', async () => {
    const controller = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
    const body = new ReadableStream<Uint8Array>({
      pull(readController) {
        controller.abort(new DOMException('timed out', 'TimeoutError'));
        readController.enqueue(new TextEncoder().encode('CANARY_ABORTED_TRANSCRIPT_PII'));
      },
    });
    const { env } = transcriptEnvironment(async () => new Response(body, { status: 200 }));
    const warnings: string[] = [];
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      warnings.push(args.map(String).join(' '));
    });
    const spanAttributes = new Map<string, string>();
    vi.spyOn(tracing, 'enterSpan').mockImplementation(((
      name: string,
      callback: (span: unknown) => unknown
    ) =>
      callback({
        isTraced: true,
        setAttribute: (key: string, value: unknown) => {
          spanAttributes.set(`${name}:${key}`, String(value));
        },
      })) as unknown as typeof tracing.enterSpan);

    const { result } = await streamAdapter(transcriptAdapter(env), (source, cause) => {
      logExportEvent('warn', 'export_source_failed', {
        exportId: 'export-transcript-body-timeout',
        source,
        ...safeError(cause),
      });
    });

    expect(result.failedSources).toEqual(['cli_sessions_v2']);
    expect(JSON.parse(warnings[0]!)).toMatchObject({
      event: 'export_source_failed',
      errorCode: 'TRANSCRIPT_TIMEOUT',
      reason: 'timeout',
    });
    expect(spanAttributes.get('export_source_page:errorCode')).toBe('TRANSCRIPT_TIMEOUT');
    expect(spanAttributes.get('export_source_page:reason')).toBe('timeout');
    expect([...warnings, ...spanAttributes.values()].join('\n')).not.toContain(
      'CANARY_ABORTED_TRANSCRIPT_PII'
    );
  });

  it('fails the cli_sessions_v2 source when the session-ingest binding is absent', async () => {
    const { env, requests } = transcriptEnvironment(async () => Response.json({}), {
      sessionIngest: false,
    });

    const { result } = await streamAdapter(transcriptAdapter(env));

    expect(result.failedSources).toEqual(['cli_sessions_v2']);
    expect(requests).toHaveLength(0);
  });

  it('fails the cli_sessions_v2 source when the STS credential is unavailable', async () => {
    const { env, requests } = transcriptEnvironment(async () => Response.json({}), {
      sts: false,
    });

    const { result } = await streamAdapter(transcriptAdapter(env));

    expect(result.failedSources).toEqual(['cli_sessions_v2']);
    expect(requests).toHaveLength(0);
  });

  it('keeps canary session metadata and transcript markers out of logs and spans', async () => {
    const canaryMarkers = ['CANARY_SESSION_METADATA_PII', 'CANARY_TRANSCRIPT_PII'];
    const { env } = transcriptEnvironment(async () =>
      Response.json({ events: [{ text: canaryMarkers[1] }] })
    );
    const adapters = createExportSourceAdapters(env, warehouseQuery).filter(
      candidate => candidate.name === 'cli_sessions_v2'
    );
    const consoleCalls: string[] = [];
    const capture = (...args: unknown[]) => {
      consoleCalls.push(args.map(String).join(' '));
    };
    vi.spyOn(console, 'log').mockImplementation(capture);
    vi.spyOn(console, 'warn').mockImplementation(capture);
    vi.spyOn(console, 'error').mockImplementation(capture);
    const spanAttributes: string[] = [];
    vi.spyOn(tracing, 'enterSpan').mockImplementation(captureSpan(spanAttributes));
    const chunks: Uint8Array[] = [];
    const writer = {
      write: vi.fn(async (chunk: Uint8Array) => {
        chunks.push(chunk);
      }),
    };

    const result = await streamExportSources({
      adapters,
      initialAdapter: adapters[0]!,
      subject: { type: 'user', kiloUserId: 'user-1' },
      snapshotAt: '2026-01-01T00:00:00.000000Z',
      writer,
      encoder: new TextEncoder(),
      processingStartedAt: Date.now(),
      onSourceFailed: (source, cause) => {
        logExportEvent('warn', 'export_source_failed', {
          exportId: 'export-canary-v2-session',
          source,
          ...safeError(cause),
        });
      },
    });

    const exportFile = chunks.map(chunk => new TextDecoder().decode(chunk)).join('');
    for (const marker of canaryMarkers) expect(exportFile).toContain(marker);
    expect(result.failedSources).toEqual([]);
    const telemetry = [...consoleCalls, ...spanAttributes].join('\n');
    for (const marker of canaryMarkers) expect(telemetry).not.toContain(marker);
    expect(spanAttributes.length).toBeGreaterThan(0);
  });

  it('fails the cli_sessions_v2 source on a transcript service error without leaking its message', async () => {
    const canary = 'CANARY_TRANSCRIPT_ERROR_PII';
    const { env } = transcriptEnvironment(async () => {
      throw new Error(`session transcript read failed: ${canary}`);
    });
    const adapters = createExportSourceAdapters(env, warehouseQuery).filter(
      candidate => candidate.name === 'cli_sessions_v2'
    );
    const consoleCalls: string[] = [];
    const capture = (...args: unknown[]) => {
      consoleCalls.push(args.map(String).join(' '));
    };
    vi.spyOn(console, 'warn').mockImplementation(capture);
    const spanAttributes: string[] = [];
    vi.spyOn(tracing, 'enterSpan').mockImplementation(captureSpan(spanAttributes));
    const chunks: Uint8Array[] = [];
    const writer = {
      write: vi.fn(async (chunk: Uint8Array) => {
        chunks.push(chunk);
      }),
    };

    const result = await streamExportSources({
      adapters,
      initialAdapter: adapters[0]!,
      subject: { type: 'user', kiloUserId: 'user-1' },
      snapshotAt: '2026-01-01T00:00:00.000000Z',
      writer,
      encoder: new TextEncoder(),
      processingStartedAt: Date.now(),
      onSourceFailed: (source, cause) => {
        logExportEvent('warn', 'export_source_failed', {
          exportId: 'export-canary-v2-session-error',
          source,
          ...safeError(cause),
        });
      },
    });

    expect(result.failedSources).toEqual(['cli_sessions_v2']);
    const exportFile = chunks.map(chunk => new TextDecoder().decode(chunk)).join('');
    expect(exportFile).not.toContain(canary);
    const telemetry = [...consoleCalls, ...spanAttributes].join('\n');
    expect(telemetry).not.toContain(canary);
    expect(spanAttributes.length).toBeGreaterThan(0);
  });

  it('keeps canary closed-turn fields out of logs and spans', async () => {
    const canaryMarkers = [
      'CANARY_CLOSED_TURN_REASON_PII',
      'CANARY_CLOSED_TURN_MODEL_PII',
      'CANARY_CLOSED_TURN_CONTINUATION_PII',
    ];
    const warehouseQuery: ReplicaQuery = async () => [
      {
        kilo_user_id: 'user-1',
        session_id: 'ses_alpha',
        turn_message_id: 'msg_turn_1',
        closed_at: '2026-01-01T01:00:00.000Z',
        reason: canaryMarkers[0],
        requested_model: { providerID: canaryMarkers[1], modelID: 'model-a' },
        auto: true,
        continuation_message_ids: [canaryMarkers[2]],
      },
    ];
    const adapters = createSourceAdapters({ warehouseQuery }).filter(
      candidate => candidate.name === 'session_closed_turns'
    );
    const adapter = adapters[0];
    if (!adapter) throw new Error('missing session_closed_turns adapter');
    const consoleCalls: string[] = [];
    const capture = (...args: unknown[]) => {
      consoleCalls.push(args.map(String).join(' '));
    };
    vi.spyOn(console, 'log').mockImplementation(capture);
    vi.spyOn(console, 'warn').mockImplementation(capture);
    vi.spyOn(console, 'error').mockImplementation(capture);
    const spanAttributes: string[] = [];
    vi.spyOn(tracing, 'enterSpan').mockImplementation(captureSpan(spanAttributes));

    const { result, exportFile } = await streamAdapter(adapter);

    for (const marker of canaryMarkers) expect(exportFile).toContain(marker);
    expect(result.failedSources).toEqual([]);
    const telemetry = [...consoleCalls, ...spanAttributes].join('\n');
    for (const marker of canaryMarkers) expect(telemetry).not.toContain(marker);
    expect(spanAttributes.length).toBeGreaterThan(0);
  });

  it('fails session_closed_turns on a query error without leaking its message', async () => {
    const canary = 'CANARY_CLOSED_TURN_QUERY_ERROR_PII';
    const warehouseQuery: ReplicaQuery = async () => {
      throw new Error(`closed turn query failed: ${canary}`);
    };
    const adapters = createSourceAdapters({ warehouseQuery }).filter(
      candidate => candidate.name === 'session_closed_turns'
    );
    const adapter = adapters[0];
    if (!adapter) throw new Error('missing session_closed_turns adapter');
    const consoleCalls: string[] = [];
    const capture = (...args: unknown[]) => {
      consoleCalls.push(args.map(String).join(' '));
    };
    vi.spyOn(console, 'warn').mockImplementation(capture);
    const spanAttributes: string[] = [];
    vi.spyOn(tracing, 'enterSpan').mockImplementation(captureSpan(spanAttributes));

    const { result, exportFile } = await streamAdapter(adapter, (source, cause) => {
      logExportEvent('warn', 'export_source_failed', {
        exportId: 'export-canary-closed-turn-error',
        source,
        ...safeError(cause),
      });
    });

    expect(result.failedSources).toEqual(['session_closed_turns']);
    expect(exportFile).not.toContain(canary);
    expect([...consoleCalls, ...spanAttributes].join('\n')).not.toContain(canary);
    expect(spanAttributes.length).toBeGreaterThan(0);
  });
});
