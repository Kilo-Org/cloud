import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import type { run as runSetupMilvus } from '@/scripts/managed-indexing/setup-milvus';
import { PgDialect } from 'drizzle-orm/pg-core';
import { db } from '@kilocode/web-shared/lib/drizzle';

type QuestionHandler = (prompt: string, callback: (answer: string) => void) => void;

const mockQuestion = jest.fn<QuestionHandler>();
const mockClose = jest.fn<() => void>();
const mockDeleteCollectionIfExists = jest.fn<(collectionName: string) => Promise<void>>();
const mockEnsureCollectionExists = jest.fn<(collectionName: string) => Promise<void>>();

jest.mock('readline', () => ({
  createInterface: () => ({
    question: mockQuestion,
    close: mockClose,
  }),
}));

jest.mock('@/lib/code-indexing/milvus', () => ({
  deleteCollectionIfExists: mockDeleteCollectionIfExists,
  ensureCollectionExists: mockEnsureCollectionExists,
}));

let run: typeof runSetupMilvus;
let defaultCollectionName: string;
let executeSpy: jest.SpiedFunction<typeof db.execute>;

beforeAll(async () => {
  ({ run } = await import('@/scripts/managed-indexing/setup-milvus'));
  ({ DEFAULT_COLLECTION_NAME: defaultCollectionName } =
    await import('@/lib/code-indexing/milvus-storage'));
});

describe('managed indexing setup-milvus', () => {
  beforeEach(() => {
    mockQuestion.mockReset();
    mockClose.mockReset();
    mockDeleteCollectionIfExists.mockReset().mockResolvedValue(undefined);
    mockEnsureCollectionExists.mockReset().mockResolvedValue(undefined);
    executeSpy = jest.spyOn(db, 'execute').mockResolvedValue(undefined as never);
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each(['n', ''])(
    'skips destructive work without exiting when confirmation is declined with %j',
    async answer => {
      const exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => {
        throw new Error('process.exit should not be called');
      }) as never);
      mockQuestion.mockImplementation((_prompt, callback) => callback(answer));

      await expect(run()).resolves.toBeUndefined();

      expect(mockQuestion).toHaveBeenCalledWith(
        'Type "y" to confirm you want to proceed (y/N): ',
        expect.any(Function)
      );
      expect(mockClose).toHaveBeenCalledTimes(1);
      expect(exitSpy).not.toHaveBeenCalled();
      expect(mockDeleteCollectionIfExists).not.toHaveBeenCalled();
      expect(mockEnsureCollectionExists).not.toHaveBeenCalled();
      expect(executeSpy).not.toHaveBeenCalled();
    }
  );

  it('recreates the collection and truncates the manifest in order when confirmed', async () => {
    mockQuestion.mockImplementation((_prompt, callback) => callback('y'));

    await expect(run()).resolves.toBeUndefined();

    expect(mockQuestion).toHaveBeenCalledWith(
      'Type "y" to confirm you want to proceed (y/N): ',
      expect.any(Function)
    );
    expect(mockClose).toHaveBeenCalledTimes(1);
    expect(mockDeleteCollectionIfExists).toHaveBeenCalledTimes(1);
    expect(mockDeleteCollectionIfExists).toHaveBeenCalledWith(defaultCollectionName);
    expect(mockEnsureCollectionExists).toHaveBeenCalledTimes(1);
    expect(mockEnsureCollectionExists).toHaveBeenCalledWith(defaultCollectionName);
    expect(executeSpy).toHaveBeenCalledTimes(1);

    const statement = executeSpy.mock.calls[0]?.[0];
    expect(statement).toBeDefined();
    const { sql: text, params } = new PgDialect().sqlToQuery(statement as SQL);
    expect(text).toBe('TRUNCATE TABLE "code_indexing_manifest" CASCADE');
    expect(params).toEqual([]);

    expect(mockDeleteCollectionIfExists.mock.invocationCallOrder[0]).toBeLessThan(
      mockEnsureCollectionExists.mock.invocationCallOrder[0]
    );
    expect(mockEnsureCollectionExists.mock.invocationCallOrder[0]).toBeLessThan(
      executeSpy.mock.invocationCallOrder[0]
    );
  });
});
