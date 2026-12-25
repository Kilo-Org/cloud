jest.mock('@/lib/kfactory/runtime', () => ({
  kfactoryEnabled: jest.fn(),
  withKFactoryDatabase: jest.fn(),
}));
jest.mock('@/lib/kfactory/blob', () => ({
  kfactoryBlobStore: jest.fn(),
}));
jest.mock('@/lib/kfactory/erasure', () => ({
  eraseKFactoryOwnerData: jest.fn(),
}));

import { randomUUID } from 'node:crypto';
import type { UserDeletionRequest, UserDeletionStep } from '@kilocode/db/schema';
import {
  UserDeletionCloudSubjectResolution,
  UserDeletionStepKey,
  UserDeletionStepStatus,
} from '@kilocode/db/schema-types';
import { USER_DELETION_RESOURCE_BATCH_SIZE } from '@kilocode/web-shared/lib/user/deletion-queue/deletion-constants';
import type { KFactoryBlobStore } from '@/lib/kfactory/blob-store';
import { kfactoryBlobStore } from '@/lib/kfactory/blob';
import { eraseKFactoryOwnerData } from '@/lib/kfactory/erasure';
import { kfactoryEnabled, withKFactoryDatabase } from '@/lib/kfactory/runtime';
import { handleFactoryData } from '@/lib/user/deletion-queue/handlers/factory-data';
import type { DeletionHandlerContext } from '@/lib/user/deletion-queue/deletion-types';

const CANARY = 'CANARY_FACTORY_DATA_6b8e4a';

function fakeStore(): KFactoryBlobStore {
  return {
    put: async () => {},
    get: async () => null,
    delete: async () => {},
  };
}

function requestFor(userId: string | null): UserDeletionRequest {
  return {
    user_id: userId,
    cloud_subject_resolution: userId
      ? UserDeletionCloudSubjectResolution.CurrentUser
      : UserDeletionCloudSubjectResolution.AuthoritativeAbsence,
  } as UserDeletionRequest;
}

function stepFor(progress: Record<string, unknown> = {}): UserDeletionStep {
  return {
    step_key: UserDeletionStepKey.FactoryData,
    status: UserDeletionStepStatus.Running,
    progress_json: progress,
  } as UserDeletionStep;
}

function contextWithRemaining(remainingMs = 60_000): DeletionHandlerContext {
  return {
    requestId: randomUUID(),
    stepKey: UserDeletionStepKey.FactoryData,
    claimToken: 'claim',
    deadlineAt: Date.now() + remainingMs,
    remainingMs: () => remainingMs,
    signal: new AbortController().signal,
  };
}

function wireDatabaseCallback(fakeDb: object) {
  jest
    .mocked(withKFactoryDatabase)
    .mockImplementation(async operation => operation(fakeDb as never));
}

describe('handleFactoryData', () => {
  beforeEach(() => {
    jest.mocked(kfactoryEnabled).mockReset().mockReturnValue(true);
    jest.mocked(kfactoryBlobStore).mockReset().mockResolvedValue(fakeStore());
    jest.mocked(withKFactoryDatabase).mockReset();
    jest.mocked(eraseKFactoryOwnerData).mockReset();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('returns not_applicable when Factory is disabled', async () => {
    jest.mocked(kfactoryEnabled).mockReturnValue(false);

    const outcome = await handleFactoryData({
      request: requestFor(`user-${randomUUID()}`),
      step: stepFor(),
      context: contextWithRemaining(),
    });

    expect(outcome).toEqual({ kind: 'not_applicable' });
    expect(withKFactoryDatabase).not.toHaveBeenCalled();
    expect(eraseKFactoryOwnerData).not.toHaveBeenCalled();
  });

  it('returns the absence outcome without touching Factory storage', async () => {
    const outcome = await handleFactoryData({
      request: requestFor(null),
      step: stepFor(),
      context: contextWithRemaining(),
    });

    expect(outcome).toEqual({ kind: 'not_applicable', errorCode: 'authoritative_absence' });
    expect(kfactoryBlobStore).not.toHaveBeenCalled();
    expect(withKFactoryDatabase).not.toHaveBeenCalled();
  });

  it('returns not_applicable when the user owns no Factory records or blobs', async () => {
    const userId = `user-${randomUUID()}`;
    const fakeDb = { kind: 'factory-db' };
    const store = fakeStore();
    jest.mocked(kfactoryBlobStore).mockResolvedValue(store);
    wireDatabaseCallback(fakeDb);
    jest.mocked(eraseKFactoryOwnerData).mockResolvedValue({
      deletedRecords: 0,
      deletedBlobs: 0,
      complete: true,
    });

    const outcome = await handleFactoryData({
      request: requestFor(userId),
      step: stepFor(),
      context: contextWithRemaining(),
    });

    expect(outcome).toEqual({ kind: 'not_applicable' });
    expect(withKFactoryDatabase).toHaveBeenCalledTimes(1);
    expect(eraseKFactoryOwnerData).toHaveBeenCalledWith(
      fakeDb,
      store,
      userId,
      expect.objectContaining({
        batchSize: USER_DELETION_RESOURCE_BATCH_SIZE,
        shouldContinue: expect.any(Function),
      })
    );
  });

  it('erases the Factory owner data and reports processed records', async () => {
    const userId = `user-${randomUUID()}`;
    const fakeDb = { kind: 'factory-db' };
    const store = fakeStore();
    jest.mocked(kfactoryBlobStore).mockResolvedValue(store);
    wireDatabaseCallback(fakeDb);
    jest.mocked(eraseKFactoryOwnerData).mockResolvedValue({
      deletedRecords: 7,
      deletedBlobs: 3,
      complete: true,
    });

    const outcome = await handleFactoryData({
      request: requestFor(userId),
      step: stepFor(),
      context: contextWithRemaining(),
    });

    expect(outcome).toEqual({ kind: 'succeeded', progress: { processed_count: 7 } });
    expect(withKFactoryDatabase).toHaveBeenCalledTimes(1);
    expect(eraseKFactoryOwnerData).toHaveBeenCalledWith(
      fakeDb,
      store,
      userId,
      expect.objectContaining({
        batchSize: USER_DELETION_RESOURCE_BATCH_SIZE,
        shouldContinue: expect.any(Function),
      })
    );
  });

  it('passes a deadline check that continues when batches are incomplete', async () => {
    const userId = `user-${randomUUID()}`;
    const fakeDb = { kind: 'factory-db' };
    const store = fakeStore();
    let remaining = 60_000;
    const context: DeletionHandlerContext = {
      ...contextWithRemaining(remaining),
      remainingMs: () => remaining,
    };
    jest.mocked(kfactoryBlobStore).mockResolvedValue(store);
    wireDatabaseCallback(fakeDb);
    jest
      .mocked(eraseKFactoryOwnerData)
      .mockImplementation(async (db, blobStore, ownerId, options) => {
        expect(db).toBe(fakeDb);
        expect(blobStore).toBe(store);
        expect(ownerId).toBe(userId);
        expect(options?.batchSize).toBe(USER_DELETION_RESOURCE_BATCH_SIZE);
        expect(options?.shouldContinue?.()).toBe(true);
        remaining = 1_000;
        expect(options?.shouldContinue?.()).toBe(false);
        return { deletedRecords: 4, deletedBlobs: 2, complete: false };
      });

    const outcome = await handleFactoryData({
      request: requestFor(userId),
      step: stepFor(),
      context,
    });

    expect(outcome).toEqual({ kind: 'continue', progress: { processed_count: 4 } });
    expect(eraseKFactoryOwnerData).toHaveBeenCalledTimes(1);
  });

  it('continues when time is low without starting erasure', async () => {
    const outcome = await handleFactoryData({
      request: requestFor(`user-${randomUUID()}`),
      step: stepFor(),
      context: contextWithRemaining(1_000),
    });

    expect(outcome).toEqual({ kind: 'continue', progress: {} });
    expect(withKFactoryDatabase).not.toHaveBeenCalled();
    expect(eraseKFactoryOwnerData).not.toHaveBeenCalled();
  });

  it('retries without exposing error details or canary markers', async () => {
    const userId = `user-${randomUUID()}`;
    const fakeDb = { kind: 'factory-db' };
    wireDatabaseCallback(fakeDb);
    jest
      .mocked(eraseKFactoryOwnerData)
      .mockRejectedValue(new Error(`erasure failed for ${CANARY} owner=${userId}`));

    const outcome = await handleFactoryData({
      request: requestFor(userId),
      step: stepFor(),
      context: contextWithRemaining(),
    });

    expect(outcome).toEqual({
      kind: 'retry',
      errorCode: 'factory_data_erasure_failed',
      httpStatusClass: 'error',
    });
    expect(JSON.stringify(outcome)).not.toContain(CANARY);
    expect(JSON.stringify(outcome)).not.toContain(userId);
  });
});
