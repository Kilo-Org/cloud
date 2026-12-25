// List builder for the PR diff FlashList. Split from
// `pr-diff-list-items.ts` so each file stays under the max-lines limit.

import { languageForPath } from '@/lib/pr-review/diff/highlight';
import { type ParsedHunk, type ParsedPatch } from '@/lib/pr-review/diff/parse-patch';
import {
  getOrBuildDiffFileSlice,
  parsedPatchFor,
} from '@/lib/pr-review/diff/pr-diff-file-slice-cache';
import { pushGapItems } from '@/lib/pr-review/diff/pr-diff-gap-builder';
import {
  buildGithubFileUrl,
  type BuildItemsArgs,
  type DiffFileItemsArgs,
  type DiffFileSource,
  type DiffViewMode,
  type ListItem,
  shouldShowTruncationBanner,
  truncationBannerCopy,
} from '@/lib/pr-review/diff/pr-diff-list-items';
import { buildPaginationItem } from '@/lib/pr-review/diff/pr-diff-pagination-items';
import { sideBySideRowsFor } from '@/lib/pr-review/diff/side-by-side';

type ParsedFile = ParsedPatch;

function pushSideBySideHunk(args: {
  items: ListItem[];
  file: DiffFileItemsArgs['files'][number];
  hunk: ParsedHunk;
  hunkIndex: number;
  language: string | null;
  now: number;
}): void {
  const { items, file, hunk, hunkIndex, language, now } = args;
  items.push({
    kind: 'hunk-side-by-side',
    key: `hunk-sbs:${file.path}:${hunkIndex}`,
    hunk,
    hunkIndex,
    language,
  });
  const rows = sideBySideRowsFor(hunk, now);
  for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
    const row = rows[rowIndex];
    if (!row) {
      break;
    }
    const rowKeyId = `sbs:${file.path}:${hunkIndex}:${rowIndex}`;
    items.push({
      kind: 'side-by-side-row',
      key: rowKeyId,
      rowKey: rowKeyId,
      filePath: file.path,
      hunkIndex,
      rowIndex,
      row,
      language,
      rowKeyId,
    });
  }
}

function pushUnifiedHunk(args: {
  items: ListItem[];
  file: DiffFileItemsArgs['files'][number];
  hunk: ParsedHunk;
  hunkIndex: number;
  parsed: ParsedFile;
  language: string | null;
}): void {
  const { items, file, hunk, hunkIndex, parsed, language } = args;
  items.push({
    kind: 'hunk-header',
    key: `hunk:${file.path}:${hunkIndex}`,
    header: hunk.header,
  });
  for (let lineIndex = 0; lineIndex < hunk.lines.length; lineIndex += 1) {
    const line = hunk.lines[lineIndex];
    if (!line) {
      break;
    }
    items.push({
      kind: 'diff-line',
      key: `line:${file.path}:${hunkIndex}:${lineIndex}`,
      lineKey: `line:${file.path}:${hunkIndex}:${lineIndex}`,
      filePath: file.path,
      hunkIndex,
      lineIndex,
      parsed,
      line,
      language,
      lineKeyId: `line:${file.path}:${hunkIndex}:${lineIndex}`,
    });
  }
}

function pushPatchMissingItems(
  items: ListItem[],
  file: DiffFileItemsArgs['files'][number],
  source: DiffFileSource
): void {
  const pr = source.kind === 'pr' ? source : null;
  items.push({
    kind: 'file-patch-missing',
    key: `file-pm:${file.path}`,
    file,
    viewed: pr ? pr.viewed(file.path) : null,
    githubUrl: pr
      ? buildGithubFileUrl({ owner: pr.owner, repo: pr.repo, number: pr.number, path: file.path })
      : null,
  });
}

function pushExpandedFileItems(params: {
  items: ListItem[];
  file: DiffFileItemsArgs['files'][number];
  args: DiffFileItemsArgs;
  now: number;
}): void {
  const { items, file, args, now } = params;
  const parsed: ParsedFile = parsedPatchFor(file);
  const hunks = parsed.hunks;

  if (file.patchMissing || hunks.length === 0) {
    pushPatchMissingItems(items, file, args.source);
    return;
  }

  const language = languageForPath(file.path);
  const viewMode: DiffViewMode = args.viewMode ?? 'unified';
  // Gap expansion reads file contents at the PR head; a session snapshot has
  // no ref to read, so its hunks render without expand separators.
  const gaps =
    args.source.kind === 'pr'
      ? {
          headSha: args.source.headSha,
          fileContext: args.source.expandedContext[file.path] ?? {},
        }
      : null;

  for (let hunkIndex = 0; hunkIndex < hunks.length; hunkIndex += 1) {
    const hunk = hunks[hunkIndex];
    if (!hunk) {
      break;
    }

    if (gaps && hunkIndex === 0 && hunk.newStart > 1) {
      pushGapItems({
        items,
        file,
        startLine: 1,
        endLine: hunk.newStart - 1,
        gapIndex: -1,
        hunkIndex: 0,
        fileContext: gaps.fileContext,
        parsed,
        language,
        headSha: gaps.headSha,
        viewMode,
      });
    }

    if (gaps && hunkIndex > 0) {
      const prevHunk = hunks[hunkIndex - 1];
      if (prevHunk) {
        const prevNewEnd = prevHunk.newStart + prevHunk.newLines - 1;
        const gap = hunk.newStart - prevNewEnd - 1;
        if (gap > 3) {
          pushGapItems({
            items,
            file,
            startLine: prevNewEnd + 1,
            endLine: hunk.newStart - 1,
            gapIndex: hunkIndex - 1,
            hunkIndex,
            fileContext: gaps.fileContext,
            parsed,
            language,
            headSha: gaps.headSha,
            viewMode,
          });
        }
      }
    }

    if (viewMode === 'side-by-side') {
      pushSideBySideHunk({ items, file, hunk, hunkIndex, language, now });
    } else {
      pushUnifiedHunk({ items, file, hunk, hunkIndex, parsed, language });
    }
  }

  const lastHunk = hunks.at(-1);
  if (gaps && lastHunk) {
    pushGapItems({
      items,
      file,
      startLine: lastHunk.newStart + lastHunk.newLines,
      endLine: Infinity,
      gapIndex: hunks.length,
      hunkIndex: hunks.length - 1,
      fileContext: gaps.fileContext,
      parsed,
      language,
      headSha: gaps.headSha,
      viewMode,
    });
  }
}

function buildFileSlice(input: {
  file: DiffFileItemsArgs['files'][number];
  expanded: boolean;
  viewed: boolean | null;
  args: DiffFileItemsArgs;
  now: number;
}): ListItem[] {
  const { file, expanded, viewed, args, now } = input;
  const items: ListItem[] = [
    {
      kind: 'file-header',
      key: `file-header:${file.path}`,
      file,
      expanded,
      hasDiff: !file.patchMissing,
      viewed,
    },
  ];
  if (expanded) {
    pushExpandedFileItems({ items, file, args, now });
  }
  return items;
}

export function buildFileItems(args: DiffFileItemsArgs): ListItem[] {
  const now = Date.now();
  const viewMode = args.viewMode ?? 'unified';
  const showTruncation = shouldShowTruncationBanner(args.changedFiles);
  const slices: (readonly ListItem[])[] = [];
  let totalLength = showTruncation ? 1 : 0;

  for (const file of args.files) {
    const expanded = args.expanded[file.path] ?? false;
    const viewed = args.source.kind === 'pr' ? args.source.viewed(file.path) : null;
    const slice = getOrBuildDiffFileSlice({
      file,
      expanded,
      viewed,
      viewMode,
      source: args.source,
      now,
      build: () => buildFileSlice({ file, expanded, viewed, args, now }),
    });
    slices.push(slice);
    totalLength += slice.length;
  }

  const items: ListItem[] = [];
  items.length = totalLength;
  let index = 0;
  if (showTruncation) {
    items[index] = {
      kind: 'truncation-banner',
      key: 'truncation-banner',
      text: truncationBannerCopy(args.changedFiles),
    };
    index += 1;
  }
  let sliceIndex = 0;
  while (sliceIndex < slices.length) {
    const slice = slices[sliceIndex];
    if (slice) {
      let itemIndex = 0;
      while (itemIndex < slice.length) {
        const item = slice[itemIndex];
        if (item) {
          items[index] = item;
          index += 1;
        }
        itemIndex += 1;
      }
    }
    sliceIndex += 1;
  }

  return items;
}

/** The file-row args of a PR review list. */
function prFileItemsArgs(args: BuildItemsArgs): DiffFileItemsArgs {
  return {
    files: args.files,
    expanded: args.expanded,
    changedFiles: args.changedFiles,
    viewMode: args.viewMode,
    source: {
      kind: 'pr',
      owner: args.owner,
      repo: args.repo,
      number: args.number,
      headSha: args.headSha,
      expandedContext: args.expandedContext,
      viewed: args.viewed,
    },
  };
}

export function buildItems(args: BuildItemsArgs): ListItem[] {
  const items = buildFileItems(prFileItemsArgs(args));
  items.push(buildPaginationItem(args));
  return items;
}

export { buildPaginationItem };
