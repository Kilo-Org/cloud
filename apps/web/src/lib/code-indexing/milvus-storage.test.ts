import { afterEach, describe, expect, test } from '@jest/globals';
import type { EmbeddingService } from '@/lib/embeddings/embedding-providers';
import type { ChunkWithMetadata } from './types';
import { MilvusIndexStorage } from './milvus-storage';

type MilvusDelete = { collection_name: string; filter: string };
type MilvusUpsert = {
  collection_name: string;
  data: Array<{ id: string }>;
};

const mockDeletes: MilvusDelete[] = [];
const mockDeleteClients: number[] = [];
const mockUpserts: Array<{ client: number; params: MilvusUpsert }> = [];
let mockClientCounter = 0;
let mockFailNextDelete = false;

jest.mock('./milvus', () => ({
  getMilvusClient: async () => {
    const client = ++mockClientCounter;
    return {
      delete: async (params: MilvusDelete) => {
        if (mockFailNextDelete) {
          mockFailNextDelete = false;
          throw new Error('milvus delete failed');
        }
        mockDeleteClients.push(client);
        mockDeletes.push(params);
      },
      upsert: async (params: MilvusUpsert) => {
        mockUpserts.push({ client, params });
      },
    };
  },
}));

const mockManifestDeletes: unknown[] = [];

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {
    delete: () => ({
      where: async (condition: unknown) => {
        mockManifestDeletes.push(condition);
      },
    }),
  },
}));

function createEmbeddingService(): EmbeddingService {
  return {
    embedMany: async (texts: string[]) => ({
      embeddings: texts.map((_, index) => [index, 1]),
    }),
  } as unknown as EmbeddingService;
}

function createStorage() {
  return new MilvusIndexStorage(createEmbeddingService());
}

function chunk(text: string, startLine: number): ChunkWithMetadata {
  return {
    text,
    startLine,
    endLine: startLine,
    organizationId: '11111111-2222-5333-8444-555555555555',
    userId: null,
    projectId: 'project',
    filePath: 'src/a.ts',
    fileHash: 'hash',
    gitBranch: 'main',
    isBaseBranch: true,
  };
}

afterEach(() => {
  mockDeletes.length = 0;
  mockDeleteClients.length = 0;
  mockUpserts.length = 0;
  mockManifestDeletes.length = 0;
  mockClientCounter = 0;
  mockFailNextDelete = false;
  jest.restoreAllMocks();
});

test('deleteByFilePath keeps the customer file path out of the log', async () => {
  const log = jest.spyOn(console, 'log').mockImplementation(() => {});

  await createStorage().deleteByFilePath({
    organizationId: '11111111-2222-5333-8444-555555555555',
    projectId: 'project',
    gitBranch: 'main',
    filePath: 'secret/path.ts\n[forged] line',
  });

  expect(mockDeletes.pop()?.filter).toContain('secret/path.ts');
  expect(mockManifestDeletes).toHaveLength(1);
  expect(JSON.stringify(log.mock.calls)).not.toMatch(/secret|forged/);
});

test('deleteByFilePath keeps the manifest when vector deletion fails', async () => {
  mockFailNextDelete = true;
  const log = jest.spyOn(console, 'log').mockImplementation(() => {});

  await expect(
    createStorage().deleteByFilePath({
      organizationId: '11111111-2222-5333-8444-555555555555',
      projectId: 'project',
      gitBranch: 'main',
      filePath: 'src/a.ts',
    })
  ).rejects.toThrow('milvus delete failed');

  expect(mockManifestDeletes).toHaveLength(0);
  expect(log).not.toHaveBeenCalled();
});

test('upload sessions reuse one milvus client and do not share it across uploads', async () => {
  const log = jest.spyOn(console, 'log').mockImplementation(() => {});
  const storage = createStorage();

  const first = storage.createUploadSession();
  await first.deleteByFilePath({
    organizationId: '11111111-2222-5333-8444-555555555555',
    projectId: 'project',
    gitBranch: 'main',
    filePath: 'src/a.ts',
  });
  const firstBatch = await first.prepareBatch([chunk('duplicate', 1), chunk('duplicate', 2)]);
  await first.upsertPrepared(firstBatch);
  const secondBatch = await first.prepareBatch([chunk('later', 3)]);
  await first.upsertPrepared(secondBatch);

  expect(mockClientCounter).toBe(1);
  expect(mockDeleteClients).toEqual([1]);
  expect(mockUpserts.map(entry => entry.client)).toEqual([1, 1]);

  const second = storage.createUploadSession();
  await second.deleteByFilePath({
    organizationId: '11111111-2222-5333-8444-555555555555',
    projectId: 'project',
    gitBranch: 'main',
    filePath: 'src/a.ts',
  });

  expect(mockClientCounter).toBe(2);
  expect(mockDeleteClients).toEqual([1, 2]);
  expect(JSON.stringify(log.mock.calls)).not.toMatch(/duplicate|later|src\/a\.ts/);
});

test('prepares identical chunk text with the same deterministic vector id across batches', async () => {
  const storage = createStorage();

  const first = await storage.prepareBatch([chunk('same text', 1)]);
  const second = await storage.prepareBatch([chunk('same text', 5)]);

  expect(first.data[0].id).toBe(second.data[0].id);
});

describe('MilvusIndexStorage.deleteOrganizationIndex', () => {
  test('deletes every point for only the requested organization id', async () => {
    const organizationId = '11111111-2222-5333-8444-555555555555';

    await createStorage().deleteOrganizationIndex(organizationId);

    expect(mockDeletes).toEqual([
      {
        collection_name: 'org_code_indexing',
        filter: `organization_id == "${organizationId}"`,
      },
    ]);
  });

  test('is idempotent, escapes the filter value, and logs no index content', async () => {
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    const storage = createStorage();
    const organizationId = '22222222-3333-5444-8555-666666666666';

    await storage.deleteOrganizationIndex(organizationId);
    await storage.deleteOrganizationIndex(organizationId);

    expect(mockDeletes).toEqual([
      { collection_name: 'org_code_indexing', filter: `organization_id == "${organizationId}"` },
      { collection_name: 'org_code_indexing', filter: `organization_id == "${organizationId}"` },
    ]);
    expect(log).not.toHaveBeenCalled();

    mockDeletes.length = 0;
    await storage.deleteOrganizationIndex('id-with-"quote"');
    expect(mockDeletes).toEqual([
      {
        collection_name: 'org_code_indexing',
        filter: 'organization_id == "id-with-\\"quote\\""',
      },
    ]);
  });
});
