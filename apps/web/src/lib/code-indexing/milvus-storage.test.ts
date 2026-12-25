import { afterEach, describe, expect, test } from '@jest/globals';
import type { EmbeddingService } from '@/lib/embeddings/embedding-providers';
import { MilvusIndexStorage } from './milvus-storage';
import { CodebaseIndexingManifestResponseSchema } from './types';

type MilvusDelete = { collection_name: string; filter: string };

const mockDeletes: MilvusDelete[] = [];
const mockExecuteResults: Array<{ rows: unknown[] }> = [];

jest.mock('./milvus', () => ({
  getMilvusClient: async () => ({
    delete: async (params: MilvusDelete) => {
      mockDeletes.push(params);
    },
  }),
}));

const mockManifestDeletes: unknown[] = [];

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {
    delete: () => ({
      where: async (condition: unknown) => {
        mockManifestDeletes.push(condition);
      },
    }),
    execute: async () => mockExecuteResults.shift() ?? { rows: [] },
  },
}));

function createStorage() {
  return new MilvusIndexStorage({} as EmbeddingService);
}

test('getManifest returns a payload conforming to the canonical manifest schema', async () => {
  mockExecuteResults.push({
    rows: [{ files: { hash: 'src/a.ts' }, total_lines: 10, total_ai_lines: 4 }],
  });

  const manifest = await createStorage().getManifest({
    organizationId: '00000000-0000-4000-8000-000000000001',
    projectId: 'project',
    gitBranch: 'main',
  });

  expect(CodebaseIndexingManifestResponseSchema.parse(manifest)).toEqual({
    organizationId: '00000000-0000-4000-8000-000000000001',
    projectId: 'project',
    gitBranch: 'main',
    files: { hash: 'src/a.ts' },
    totalFiles: 1,
    lastUpdated: manifest.lastUpdated,
    totalLines: 10,
    totalAILines: 4,
    percentageOfAILines: 40,
  });
});

test('deleteByFilePath keeps the customer file path out of the log', async () => {
  const log = jest.spyOn(console, 'log').mockImplementation(() => {});

  await createStorage().deleteByFilePath({
    organizationId: '00000000-0000-4000-8000-000000000001',
    projectId: 'project',
    gitBranch: 'main',
    filePath: 'secret/path.ts\n[forged] line',
  });

  expect(mockDeletes.pop()?.filter).toContain('secret/path.ts');
  expect(mockManifestDeletes).toHaveLength(1);
  expect(JSON.stringify(log.mock.calls)).not.toMatch(/secret|forged/);
  log.mockRestore();
});

describe('MilvusIndexStorage.deleteOrganizationIndex', () => {
  afterEach(() => {
    mockDeletes.length = 0;
    jest.restoreAllMocks();
  });

  test('deletes every point for only the requested organization id', async () => {
    const organizationId = '00000000-0000-4000-8000-000000000001';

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
    const organizationId = '00000000-0000-4000-8000-000000000002';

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
