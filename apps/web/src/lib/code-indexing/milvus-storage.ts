import type { EmbeddingService } from '@/lib/embeddings/embedding-providers';
import { getMilvusClient } from './milvus';
import type {
  ChunkWithMetadata,
  DeleteByFilePathParams,
  DeleteParams,
  SearchParams,
  SearchResult,
  GetManifestParams,
  ManifestResult,
} from './types';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { code_indexing_manifest } from '@kilocode/db/schema';
import { eq, and, isNull, sql, inArray, lt } from 'drizzle-orm';
import { createHash } from 'crypto';

export const DEFAULT_COLLECTION_NAME = 'org_code_indexing';

type MilvusClient = Awaited<ReturnType<typeof getMilvusClient>>;
type ResolveMilvusClient = () => Promise<MilvusClient>;

type MilvusPoint = {
  id: string;
  vector: number[];
  organization_id: string;
  project_id: string;
  file_path: string;
  file_hash: string;
  start_line: number;
  end_line: number;
  git_branch: string;
  created_at: number;
};

export type PreparedMilvusBatch = {
  data: MilvusPoint[];
  chunkCount: number;
};

function escapeFilterValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

export class MilvusIndexStorage {
  private collectionName: string;
  private scoreThreshold: number;

  constructor(
    private embeddingService: EmbeddingService,
    collectionName: string = DEFAULT_COLLECTION_NAME
  ) {
    this.collectionName = collectionName;
    this.scoreThreshold = 0.6;
  }

  createUploadSession(): MilvusUploadSession {
    return new MilvusUploadSession(this);
  }

  async deleteByFilePath(
    params: DeleteByFilePathParams,
    resolveClient: ResolveMilvusClient = getMilvusClient
  ): Promise<void> {
    const filter = `organization_id == "${escapeFilterValue(params.organizationId)}" && project_id == "${escapeFilterValue(params.projectId)}" && git_branch == "${escapeFilterValue(params.gitBranch)}" && file_path == "${escapeFilterValue(params.filePath)}"`;

    const start = Date.now();
    await (
      await resolveClient()
    ).delete({
      collection_name: this.collectionName,
      filter,
    });

    console.log(`[milvus] - deleted one file in ${Date.now() - start}ms`);

    await db
      .delete(code_indexing_manifest)
      .where(
        and(
          params.organizationId
            ? eq(code_indexing_manifest.organization_id, params.organizationId)
            : isNull(code_indexing_manifest.organization_id),
          eq(code_indexing_manifest.project_id, params.projectId),
          eq(code_indexing_manifest.git_branch, params.gitBranch),
          eq(code_indexing_manifest.file_path, params.filePath)
        )
      );
  }

  async delete(params: DeleteParams): Promise<number> {
    const filterParts: string[] = [
      `organization_id == "${escapeFilterValue(params.organizationId)}"`,
      `project_id == "${escapeFilterValue(params.projectId)}"`,
    ];

    if (params.gitBranch) {
      filterParts.push(`git_branch == "${escapeFilterValue(params.gitBranch)}"`);
    }

    if (params.filePaths && params.filePaths.length > 0) {
      const escapedPaths = params.filePaths.map(p => `"${escapeFilterValue(p)}"`).join(', ');
      filterParts.push(`file_path in [${escapedPaths}]`);
    }

    const filter = filterParts.join(' && ');

    const start = Date.now();
    await (
      await getMilvusClient()
    ).delete({
      collection_name: this.collectionName,
      filter,
    });

    const manifestConditions = [
      params.organizationId
        ? eq(code_indexing_manifest.organization_id, params.organizationId)
        : isNull(code_indexing_manifest.organization_id),
      eq(code_indexing_manifest.project_id, params.projectId),
    ];

    if (params.gitBranch) {
      manifestConditions.push(eq(code_indexing_manifest.git_branch, params.gitBranch));
    }

    if (params.filePaths && params.filePaths.length > 0) {
      manifestConditions.push(inArray(code_indexing_manifest.file_path, params.filePaths));
    }

    const result = await db.delete(code_indexing_manifest).where(and(...manifestConditions));
    const deletedFiles = result.rowCount ?? 0;
    console.log(`[milvus] - deleted ${deletedFiles} files in ${Date.now() - start}ms`);

    return deletedFiles;
  }

  /** Removes every vector point belonging to one code-index organization. */
  async deleteOrganizationIndex(organizationId: string): Promise<void> {
    const filter = `organization_id == "${escapeFilterValue(organizationId)}"`;

    await (
      await getMilvusClient()
    ).delete({
      collection_name: this.collectionName,
      filter,
    });
  }

  async deleteByOrganizationBeforeDate(params: {
    organizationId: string;
    beforeDate: Date;
  }): Promise<void> {
    // created_at is stored as unix timestamp (milliseconds)
    const beforeTimestamp = params.beforeDate.getTime();
    const filter = `organization_id == "${escapeFilterValue(params.organizationId)}" && created_at < ${beforeTimestamp}`;

    await (
      await getMilvusClient()
    ).delete({
      collection_name: this.collectionName,
      filter,
    });

    await db
      .delete(code_indexing_manifest)
      .where(
        and(
          eq(code_indexing_manifest.organization_id, params.organizationId),
          lt(code_indexing_manifest.created_at, params.beforeDate.toISOString())
        )
      );
  }

  async prepareBatch(chunks: ChunkWithMetadata[]): Promise<PreparedMilvusBatch> {
    if (chunks.length === 0) {
      return { data: [], chunkCount: 0 };
    }
    const created_at = Date.now();

    const texts = chunks.map(chunk => chunk.text);

    const { embeddings } = await this.embeddingService.embedMany(texts);

    const data = chunks.map((chunk, index) => {
      const idString = `${chunk.organizationId}|${chunk.projectId}|${chunk.filePath}|${chunk.text}|${chunk.gitBranch}`;
      const id = createHash('md5').update(idString).digest('hex');

      return {
        id,
        vector: embeddings[index],
        organization_id: chunk.organizationId,
        project_id: chunk.projectId,
        file_path: chunk.filePath,
        file_hash: chunk.fileHash,
        start_line: chunk.startLine,
        end_line: chunk.endLine,
        git_branch: chunk.gitBranch,
        created_at,
      };
    });

    return { data, chunkCount: chunks.length };
  }

  async upsertPrepared(
    prepared: PreparedMilvusBatch,
    resolveClient: ResolveMilvusClient = getMilvusClient
  ): Promise<number> {
    if (prepared.chunkCount === 0) return 0;

    const start = Date.now();
    await (
      await resolveClient()
    ).upsert({
      collection_name: this.collectionName,
      data: prepared.data,
    });

    console.log(`[milvus] - inserted ${prepared.chunkCount} chunks in ${Date.now() - start}ms`);

    return prepared.chunkCount;
  }

  async processBatch(chunks: ChunkWithMetadata[]): Promise<number> {
    if (chunks.length === 0) return 0;
    const prepared = await this.prepareBatch(chunks);
    return await this.upsertPrepared(prepared);
  }

  async search(params: SearchParams): Promise<SearchResult[]> {
    const { embedding } = await this.embeddingService.embedSingle(params.query);

    const filterParts: string[] = [
      `organization_id == "${escapeFilterValue(params.organizationId)}"`,
      `project_id == "${escapeFilterValue(params.projectId)}"`,
    ];

    if (params.preferBranch) {
      filterParts.push(
        `(git_branch == "${escapeFilterValue(params.preferBranch)}" || git_branch == "${escapeFilterValue(params.fallbackBranch)}")`
      );
    } else {
      filterParts.push(`git_branch == "${escapeFilterValue(params.fallbackBranch)}"`);
    }

    const filter = filterParts.join(' && ');

    // Fetch more results than needed to allow for grouping by file_path
    const start = Date.now();
    const searchResults = await (
      await getMilvusClient()
    ).search({
      collection_name: this.collectionName,
      data: [embedding],
      limit: 200,
      filter,
      output_fields: ['file_path', 'start_line', 'end_line', 'git_branch'],
    });
    const resultMap = new Map<string, SearchResult>();
    const preferBranch = params.preferBranch;

    for (const point of searchResults.results) {
      const filePath = String(point.file_path);
      const gitBranch = String(point.git_branch);
      const score = point.score ?? 0;
      const fromPreferredBranch = preferBranch ? gitBranch === preferBranch : false;

      if (score < this.scoreThreshold) {
        continue;
      }

      if (params.excludeFiles.includes(filePath)) {
        continue;
      }

      if (params.path && params.path !== 'all' && params.path !== '/') {
        const pathLower = params.path.toLowerCase();
        if (!filePath.toLowerCase().startsWith(pathLower)) {
          continue;
        }
      }

      // Deduplicate by file path with preference logic:
      // - If result from preferred branch, always use it (or use if higher score)
      // - If result from fallback branch, only use if no preferred result exists or if higher score
      const existing = resultMap.get(filePath);
      if (!existing) {
        resultMap.set(filePath, {
          id: String(point.id),
          filePath,
          startLine: Number(point.start_line),
          endLine: Number(point.end_line),
          score,
          gitBranch,
          fromPreferredBranch,
        });
      } else {
        const shouldReplace =
          (fromPreferredBranch && !existing.fromPreferredBranch) ||
          (fromPreferredBranch === existing.fromPreferredBranch && score > existing.score);

        if (shouldReplace) {
          resultMap.set(filePath, {
            id: String(point.id),
            filePath,
            startLine: Number(point.start_line),
            endLine: Number(point.end_line),
            score,
            gitBranch,
            fromPreferredBranch,
          });
        }
      }
    }

    const finalResults = Array.from(resultMap.values())
      .sort((a, b) => b.score - a.score)
      .slice(0, 50);

    console.log(
      `[milvus] - search found ${finalResults.length} results in ${Date.now() - start}ms`
    );

    return finalResults;
  }

  async getManifest(params: GetManifestParams): Promise<ManifestResult> {
    const result = await db.execute(sql`
      SELECT
        json_object_agg(file_hash, file_path) as files,
        COALESCE(SUM(total_lines), 0)::int as total_lines,
        COALESCE(SUM(total_ai_lines), 0)::int as total_ai_lines
      FROM (
        SELECT DISTINCT ON (file_path)
          file_hash,
          file_path,
          total_lines,
          total_ai_lines
        FROM ${code_indexing_manifest}
        WHERE
          ${
            params.organizationId
              ? sql`organization_id = ${params.organizationId}`
              : sql`organization_id IS NULL`
          } AND
          project_id = ${params.projectId} AND
          git_branch = ${params.gitBranch} AND
          file_hash IS NOT NULL
        ORDER BY file_path, file_hash
      ) AS distinct_files
    `);

    const files: Record<string, string> = (result.rows[0]?.files as Record<string, string>) ?? {};

    const totalFiles = Object.keys(files).length;
    const totalLines = Number(result.rows[0]?.total_lines ?? 0);
    const totalAILines = Number(result.rows[0]?.total_ai_lines ?? 0);
    const percentageOfAILines = totalLines > 0 ? (totalAILines / totalLines) * 100 : 0;

    const lastUpdated = new Date().toISOString();

    return {
      organizationId: params.organizationId,
      projectId: params.projectId,
      gitBranch: params.gitBranch,
      files,
      totalFiles,
      lastUpdated,
      totalLines,
      totalAILines,
      percentageOfAILines,
    };
  }
}

/**
 * Per-upload scope that resolves one Milvus client lazily and reuses it for
 * that upload's delete and vector upserts only.
 */
export class MilvusUploadSession {
  private clientPromise: Promise<MilvusClient> | undefined;

  constructor(private readonly storage: MilvusIndexStorage) {}

  private readonly resolveClient: ResolveMilvusClient = () =>
    (this.clientPromise ??= getMilvusClient());

  deleteByFilePath(params: DeleteByFilePathParams): Promise<void> {
    return this.storage.deleteByFilePath(params, this.resolveClient);
  }

  prepareBatch(chunks: ChunkWithMetadata[]): Promise<PreparedMilvusBatch> {
    return this.storage.prepareBatch(chunks);
  }

  upsertPrepared(prepared: PreparedMilvusBatch): Promise<number> {
    return this.storage.upsertPrepared(prepared, this.resolveClient);
  }
}
