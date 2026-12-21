import { JSON_SCHEMA, load } from 'js-yaml';
import pLimit from 'p-limit';
import type { ReviewGuidelineImport } from '@kilocode/db/schema-types';
import type { GitHubEgressFetch } from '@kilocode/github-egress-client';
import { fetchGitHubRepositoryDefaultBranchSha } from '@/lib/integrations/platforms/github/adapter';
import { fetchGitHubRegularFileAtCommit } from '@/lib/integrations/platforms/github/regular-file-at-commit';
import {
  cleanReviewInstructions,
  MAX_REVIEW_INSTRUCTIONS_CHARS,
  normalizeRepositoryReviewInstructions,
  REVIEW_INSTRUCTIONS_FILE,
} from './prompts/repository-review-instructions';
import type { CodeReviewPlatform } from './core/schemas';

export const MAX_REVIEW_GUIDELINE_IMPORTS = 10;
const CONFLICT_RULE =
  'Apply these guideline blocks in order. The repository text wins on conflict.';
const INVALID_IMPORT_SOURCE = '[invalid entry]';
const FRONT_MATTER_SENTINELS = new Set(['[invalid front matter]', '[extends must be a list]']);

export type ReviewGuidanceWarningCode =
  | 'invalid_front_matter'
  | 'extends_must_be_list'
  | 'invalid_import_entry'
  | 'import_entry_limit'
  | 'unsupported_platform'
  | 'self_import'
  | 'import_not_allowed'
  | 'import_not_accessible'
  | 'import_not_found'
  | 'import_fetch_error'
  | 'import_dropped_budget'
  | 'guidance_truncated';

export type ReviewGuidanceWarning = {
  code: ReviewGuidanceWarningCode;
  message: string;
  source?: string;
};

export type EffectiveReviewGuidancePreview = {
  content: string | null;
  used: boolean;
  truncated: boolean;
  effectiveChars: number;
  droppedImports: string[];
  warnings: ReviewGuidanceWarning[];
};

export type ResolvedReviewGuidanceImport = {
  source: string;
  content?: string;
  status: ReviewGuidelineImport['status'];
};

export type RepositoryReviewInstructionsLookup = {
  content: string | null;
  used: boolean;
  ref: string | null;
  truncated: boolean;
  imports: ReviewGuidelineImport[];
  warnings: ReviewGuidanceWarning[];
  effectiveChars: number;
  droppedImports: string[];
};

export function unusedRepositoryReviewInstructionsLookup(): RepositoryReviewInstructionsLookup {
  return {
    content: null,
    used: false,
    ref: null,
    truncated: false,
    imports: [],
    warnings: [],
    effectiveChars: 0,
    droppedImports: [],
  };
}

type ParsedFrontMatter = {
  body: string;
  entries: unknown[];
  warnings: ReviewGuidanceWarning[];
};

function parseFrontMatter(raw: string): ParsedFrontMatter {
  const text = raw
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .trim();
  const match = /^---\n((?:[^\n]*\n)*?)(?:---|\.\.\.)[\t ]*(?:\n|$)/.exec(text);
  if (!match) return { body: cleanReviewInstructions(text), entries: [], warnings: [] };
  const body = cleanReviewInstructions(text.slice(match[0].length));
  if (match[1].split('\n').every(line => /^\s*(?:#.*)?$/.test(line))) {
    return { body, entries: [] };
  }
  try {
    const metadata: unknown = load(match[1], { schema: JSON_SCHEMA });
    if (metadata === undefined || metadata === null) return { body, entries: [], warnings: [] };
    if (typeof metadata !== 'object' || Array.isArray(metadata)) {
      return {
        body: cleanReviewInstructions(text),
        entries: [],
        warnings: [
          {
            code: 'invalid_front_matter',
            message:
              'REVIEW.md front matter must be a YAML mapping. The block is used as guidance text.',
          },
        ],
      };
    }
    if (!('extends' in metadata)) return { body, entries: [], warnings: [] };
    if (!Array.isArray(metadata.extends)) {
      return {
        body,
        entries: ['[extends must be a list]'],
        warnings: [
          {
            code: 'extends_must_be_list',
            message: 'REVIEW.md front matter extends must be a list. Imports were ignored.',
          },
        ],
      };
    }
    return { body, entries: metadata.extends, warnings: [] };
  } catch {
    return {
      body,
      entries: ['[invalid front matter]'],
      warnings: [
        {
          code: 'invalid_front_matter',
          message: 'REVIEW.md front matter is not valid YAML. Imports were ignored.',
        },
      ],
    };
  }
}

function parseEntry(entry: unknown): { repository: string; path: string } | null {
  if (typeof entry !== 'string') return null;
  const separator = entry.indexOf(':');
  if (separator < 0) return null;
  const repository = entry.slice(0, separator);
  const path = entry.slice(separator + 1);
  if (!/^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/.test(repository)) return null;
  if (
    !path.endsWith('.md') ||
    !path.isWellFormed() ||
    path.startsWith('/') ||
    /[\\\p{Cc}\p{Zl}\p{Zp}]/u.test(path) ||
    path.includes('://') ||
    /^[A-Za-z]:/.test(path) ||
    path.split('/').some(segment => segment === '..')
  )
    return null;
  return { repository, path };
}

function fetchFailureStatus(error: unknown): 'not_accessible' | 'fetch_error' {
  if (typeof error === 'object' && error !== null && 'status' in error) {
    if ([401, 403, 404].includes(Number(error.status))) return 'not_accessible';
  }
  return 'fetch_error';
}

function formatBlock(source: string, content: string): string {
  return `## Source: ${source}\n\n${content}`;
}

function previewImportsFromEntries(
  entries: readonly unknown[],
  repository: string,
  allowedRepositories: readonly string[]
): ResolvedReviewGuidanceImport[] {
  const allowed = new Set(allowedRepositories.map(entry => entry.toLowerCase()));
  return entries.map((entry, index) => {
    const source = typeof entry === 'string' ? entry : INVALID_IMPORT_SOURCE;
    if (FRONT_MATTER_SENTINELS.has(source)) return { source, status: 'invalid' };
    if (index >= MAX_REVIEW_GUIDELINE_IMPORTS) return { source, status: 'entry_limit' };
    const parsed = parseEntry(entry);
    if (!parsed) return { source, status: 'invalid' };
    const repositoryName = parsed.repository.toLowerCase();
    if (repositoryName === repository.toLowerCase()) return { source, status: 'self_import' };
    if (!allowed.has(repositoryName)) return { source, status: 'not_allowed' };
    return { source, status: 'imported' };
  });
}

function composeEffectiveReviewGuidance(input: {
  repository: string;
  body: string;
  hasEntries: boolean;
  imports: readonly ResolvedReviewGuidanceImport[];
}): {
  content: string | null;
  truncated: boolean;
  droppedImportIndexes: number[];
} {
  const repositoryText =
    input.hasEntries && input.body
      ? `${CONFLICT_RULE}\n\n${formatBlock(`${input.repository}:${REVIEW_INSTRUCTIONS_FILE}`, input.body)}`
      : input.body;
  const normalized = normalizeRepositoryReviewInstructions(repositoryText);
  let content = normalized?.content ?? '';
  const truncated = normalized?.truncated ?? false;
  const blocks = input.imports
    .map((entry, index) => ({
      index,
      source: entry.source,
      content: entry.content ?? '',
      status: entry.status,
    }))
    .filter(block => block.status === 'imported' && block.content.length > 0);
  const combined = () =>
    [
      CONFLICT_RULE,
      ...blocks.map(block => formatBlock(block.source, block.content)),
      formatBlock(`${input.repository}:${REVIEW_INSTRUCTIONS_FILE}`, input.body),
    ].join('\n\n');
  const droppedImportIndexes: number[] = [];
  while (blocks.length > 0 && combined().length > MAX_REVIEW_INSTRUCTIONS_CHARS) {
    const dropped = blocks.pop();
    if (dropped) droppedImportIndexes.push(dropped.index);
  }
  if (blocks.length > 0) content = combined();
  return {
    content: content || null,
    truncated,
    droppedImportIndexes,
  };
}

function importStatusWarning(
  status: ReviewGuidelineImport['status'],
  source: string
): ReviewGuidanceWarning | null {
  switch (status) {
    case 'imported':
    case 'dropped_budget':
      return null;
    case 'invalid':
      return {
        code: 'invalid_import_entry',
        source,
        message: `Import "${source}" is not a valid repository guidance reference and was ignored.`,
      };
    case 'entry_limit':
      return {
        code: 'import_entry_limit',
        source,
        message: `Import "${source}" was ignored because REVIEW.md can import at most ${MAX_REVIEW_GUIDELINE_IMPORTS} files.`,
      };
    case 'unsupported_platform':
      return {
        code: 'unsupported_platform',
        source,
        message: `Import "${source}" was ignored because REVIEW.md imports are supported only on GitHub.`,
      };
    case 'self_import':
      return {
        code: 'self_import',
        source,
        message: `Import "${source}" was ignored because a repository cannot import its own REVIEW.md.`,
      };
    case 'not_allowed':
      return {
        code: 'import_not_allowed',
        source,
        message: `Import "${source}" was ignored because its repository is not an allowed guideline source.`,
      };
    case 'not_accessible':
      return {
        code: 'import_not_accessible',
        source,
        message: `Import "${source}" was ignored because the repository is not accessible to the GitHub connection.`,
      };
    case 'not_found':
      return {
        code: 'import_not_found',
        source,
        message: `Import "${source}" was ignored because the file was not found.`,
      };
    case 'fetch_error':
      return {
        code: 'import_fetch_error',
        source,
        message: `Import "${source}" was ignored because it could not be read.`,
      };
  }
}

function buildEffectiveReviewGuidancePreview(
  parsed: ParsedFrontMatter,
  repository: string,
  imports: readonly ResolvedReviewGuidanceImport[]
): { preview: EffectiveReviewGuidancePreview; droppedImportIndexes: number[] } {
  const composition = composeEffectiveReviewGuidance({
    repository,
    body: parsed.body,
    hasEntries: parsed.entries.length > 0,
    imports,
  });
  const droppedImportIndexes = new Set<number>(composition.droppedImportIndexes);
  imports.forEach((entry, index) => {
    if (entry.status === 'dropped_budget') droppedImportIndexes.add(index);
  });
  const sortedDroppedIndexes = [...droppedImportIndexes].sort((left, right) => left - right);
  const droppedImports = sortedDroppedIndexes
    .map(index => imports[index]?.source)
    .filter((source): source is string => source !== undefined);

  const warnings: ReviewGuidanceWarning[] = [...parsed.warnings];
  const hasFrontMatterWarning = parsed.warnings.length > 0;
  imports.forEach((entry, index) => {
    if (droppedImportIndexes.has(index)) return;
    if (hasFrontMatterWarning && FRONT_MATTER_SENTINELS.has(entry.source)) return;
    const warning = importStatusWarning(entry.status, entry.source);
    if (warning) warnings.push(warning);
  });
  for (const index of sortedDroppedIndexes) {
    const source = imports[index]?.source;
    if (source === undefined) continue;
    warnings.push({
      code: 'import_dropped_budget',
      source,
      message: `Imported guidance "${source}" was dropped to stay within the ${MAX_REVIEW_INSTRUCTIONS_CHARS}-character review limit.`,
    });
  }
  if (composition.truncated) {
    warnings.push({
      code: 'guidance_truncated',
      message: `REVIEW.md guidance is truncated to ${MAX_REVIEW_INSTRUCTIONS_CHARS} characters for code review after front matter and import instructions are applied.`,
    });
  }

  return {
    preview: {
      content: composition.content,
      used: composition.content !== null,
      truncated: composition.truncated,
      effectiveChars: composition.content?.length ?? 0,
      droppedImports,
      warnings,
    },
    droppedImportIndexes: sortedDroppedIndexes,
  };
}

/**
 * Pure preview of the guidance that actually reaches the code review prompt.
 *
 * The front matter is parsed and validated statically. When `resolvedImports`
 * is omitted, valid allowed imports are treated as unresolved without content,
 * so the preview still reports front matter warnings, import errors, and the
 * truncation caused by the repository text and its block headers. A caller
 * that already fetched imports passes them to surface dropped-budget imports.
 */
export function previewEffectiveReviewGuidance(
  rawContent: string | null,
  repository: string,
  allowedRepositories: readonly string[],
  resolvedImports?: readonly ResolvedReviewGuidanceImport[]
): EffectiveReviewGuidancePreview {
  if (rawContent === null) {
    return {
      content: null,
      used: false,
      truncated: false,
      effectiveChars: 0,
      droppedImports: [],
      warnings: [],
    };
  }
  const parsed = parseFrontMatter(rawContent);
  const imports =
    resolvedImports ?? previewImportsFromEntries(parsed.entries, repository, allowedRepositories);
  return buildEffectiveReviewGuidancePreview(parsed, repository, imports).preview;
}

export async function resolveReviewGuidelines(params: {
  rawContent: string | null;
  platform: CodeReviewPlatform;
  repository: string;
  baseRef: string;
  allowedRepositories: readonly string[];
  githubToken?: string;
  /** Sends imported guideline reads through the shared egress; absent keeps the direct path. */
  githubFetch?: GitHubEgressFetch | null;
}): Promise<RepositoryReviewInstructionsLookup> {
  if (params.rawContent === null) return unusedRepositoryReviewInstructionsLookup();
  const parsed = parseFrontMatter(params.rawContent);
  const { entries } = parsed;
  const allowed = new Set(params.allowedRepositories.map(repository => repository.toLowerCase()));
  const limit = pLimit(3);
  const sourceShas = new Map<string, Promise<string>>();
  const resolved = await Promise.all(
    entries.map(async (entry, index) => {
      const metadata: ReviewGuidelineImport = {
        source: typeof entry === 'string' ? entry : INVALID_IMPORT_SOURCE,
        sha: null,
        status: 'invalid',
      };
      const result = { metadata, content: '' };
      if (index >= MAX_REVIEW_GUIDELINE_IMPORTS) {
        metadata.status = 'entry_limit';
        return result;
      }
      if (params.platform !== 'github') {
        metadata.status = 'unsupported_platform';
        return result;
      }
      const parsedEntry = parseEntry(entry);
      if (!parsedEntry) return result;
      const repository = parsedEntry.repository.toLowerCase();
      if (repository === params.repository.toLowerCase()) {
        metadata.status = 'self_import';
        return result;
      }
      if (!allowed.has(repository)) {
        metadata.status = 'not_allowed';
        return result;
      }
      const token = params.githubToken;
      if (!token || repository.split('/')[0] !== params.repository.toLowerCase().split('/')[0]) {
        metadata.status = 'not_accessible';
        return result;
      }
      const [owner, repo] = parsedEntry.repository.split('/');
      try {
        let sha = sourceShas.get(repository);
        if (!sha) {
          sha = limit(() =>
            fetchGitHubRepositoryDefaultBranchSha({
              token,
              owner,
              repo,
              egress: params.githubFetch,
            })
          );
          sourceShas.set(repository, sha);
        }
        metadata.sha = await sha;
        const commitSha = metadata.sha;
        const raw = await limit(() =>
          fetchGitHubRegularFileAtCommit({
            token,
            owner,
            repo,
            path: parsedEntry.path,
            commitSha,
            egress: params.githubFetch,
          })
        );
        metadata.status = raw === null ? 'not_found' : 'imported';
        result.content = raw === null ? '' : parseFrontMatter(raw).body;
      } catch (error) {
        metadata.status = fetchFailureStatus(error);
      }
      return result;
    })
  );

  const resolvedImports = resolved.map(result => ({
    source: result.metadata.source,
    status: result.metadata.status,
    content: result.content,
  }));
  const { preview, droppedImportIndexes } = buildEffectiveReviewGuidancePreview(
    parsed,
    params.repository,
    resolvedImports
  );
  for (const index of droppedImportIndexes) {
    const entry = resolved[index];
    if (entry && entry.metadata.status === 'imported') {
      entry.metadata.status = 'dropped_budget';
    }
  }
  const imports = resolved.map(result => result.metadata);
  return {
    content: preview.content,
    used: preview.used,
    ref: preview.used ? params.baseRef : null,
    truncated: preview.truncated,
    imports,
    warnings: preview.warnings,
    effectiveChars: preview.effectiveChars,
    droppedImports: preview.droppedImports,
  };
}
