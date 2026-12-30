import * as z from 'zod';

export type Logger = (message: string, ...args: unknown[]) => void;

export const CodeIndexingOrganizationIdSchema = z.uuid().nullable().optional();

export function isOrganizationCodeIndexingEnabled(
  settings: { code_indexing_enabled?: boolean } | null | undefined
): boolean {
  return settings?.code_indexing_enabled === true;
}

export type ChunkWithMetadata = {
  text: string;
  startLine: number;
  endLine: number;
  organizationId: string;
  userId: string | null;
  projectId: string;
  filePath: string;
  fileHash: string;
  gitBranch: string;
  isBaseBranch: boolean;
};

export type DeleteByFilePathParams = {
  organizationId: string;
  projectId: string;
  gitBranch: string;
  filePath: string;
};

export type DeleteParams = {
  organizationId: string;
  projectId: string;
  gitBranch?: string;
  filePaths?: string[];
};

export type SearchParams = {
  query: string;
  organizationId: string;
  projectId: string;
  path?: string;
  preferBranch?: string;
  fallbackBranch: string;
  excludeFiles: string[];
};

export const CodebaseIndexingSearchResultSchema = z.object({
  id: z.string(),
  filePath: z.string(),
  startLine: z.number().min(1),
  endLine: z.number().min(1),
  score: z.number(),
  gitBranch: z.string(),
  fromPreferredBranch: z.boolean(),
});

export const CodebaseIndexingSearchResponseSchema = z.array(CodebaseIndexingSearchResultSchema);

export type SearchResult = z.infer<typeof CodebaseIndexingSearchResultSchema>;

export type GetManifestParams = {
  organizationId: string;
  projectId: string;
  gitBranch: string;
};

export const CodebaseIndexingManifestResponseSchema = z.object({
  organizationId: z.uuid(),
  projectId: z.string(),
  gitBranch: z.string(),
  files: z.record(z.string(), z.string()), // Map of fileHash to filePath
  totalFiles: z.number(),
  lastUpdated: z.string(),
  totalLines: z.number(),
  totalAILines: z.number(),
  percentageOfAILines: z.number(),
});

export type ManifestResult = z.infer<typeof CodebaseIndexingManifestResponseSchema>;
