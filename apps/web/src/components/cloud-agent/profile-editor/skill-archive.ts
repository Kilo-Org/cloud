/**
 * Client-side skill-bundle extraction: turns an uploaded skill ZIP into a
 * validated bundle. UI-free so the skill-specific archive contract can be
 * tested directly; the shared decoder owns bounded ZIP mechanics.
 */
import {
  decodeSkillBundleArchive,
  overLimitMessage,
  overTotalMessage,
  MAX_SKILL_COMPANION_FILE_SIZE,
  MAX_SKILL_COMPANION_FILES,
  MAX_SKILL_COMPANION_FILES_TOTAL,
  MAX_SKILL_COMPANION_PATH_LENGTH,
  MAX_SKILL_MARKDOWN_LENGTH,
  parseSkillFrontmatter as parseSharedSkillFrontmatter,
  skillCompanionFileIssues,
} from '@kilocode/cloud-agent-profile/import';

export const MAX_COMPANION_FILES = MAX_SKILL_COMPANION_FILES;
const MAX_SKILL_ZIP_BYTES = 5 * 1024 * 1024;

export type ExtractedSkill = {
  rawMarkdown: string;
  files: Record<string, string>;
  fileCount: number;
  totalBytes: number;
  frontmatterName?: string;
  frontmatterDescription?: string;
};

/** The only parts of a dropped `File` the extractor reads, so it can be unit-tested. */
export type SkillZipFile = {
  name: string;
  size: number;
  arrayBuffer(): Promise<ArrayBuffer>;
};

/**
 * Parse frontmatter `name` and `description` out of a SKILL.md body.
 * Matches the minimal extension parser (only these two fields).
 */
export function parseSkillFrontmatter(rawMarkdown: string): {
  name?: string;
  description?: string;
} {
  const { name, description } = parseSharedSkillFrontmatter(rawMarkdown);
  return {
    name: name ?? undefined,
    description: description ?? undefined,
  };
}

/**
 * Extract a skill bundle from a zip. The shared config-archive decoder owns the
 * archive mechanics (bounded extraction, root stripping, junk filtering,
 * duplicate detection) in skill-bundle mode, where the sole outer directory is
 * stripped like the marketplace's `tar --strip-components=1`.
 *
 * Every decoder issue is fatal here: skipped or oversized entries would
 * otherwise produce a "successful" import with missing companion files.
 * Throws an Error with a user-facing message on invalid archives.
 */
export async function extractSkillZip(file: SkillZipFile): Promise<ExtractedSkill> {
  if (!file.name.toLowerCase().endsWith('.zip')) {
    throw new Error('Expected a .zip file');
  }
  if (file.size > MAX_SKILL_ZIP_BYTES) {
    throw new Error('Zip file is larger than 5 MB');
  }
  const buf = new Uint8Array(await file.arrayBuffer());
  if (buf.byteLength > MAX_SKILL_ZIP_BYTES) {
    throw new Error('Zip file is larger than 5 MB');
  }

  let decoded;
  try {
    decoded = decodeSkillBundleArchive(buf);
  } catch (error) {
    throw new Error(`Unable to read zip: ${error instanceof Error ? error.message : 'unknown'}`);
  }
  const rejectableIssue =
    decoded.issues.find(issue => issue.severity === 'error') ?? decoded.issues[0];
  if (rejectableIssue) {
    throw new Error(rejectableIssue.message);
  }
  if (decoded.entries.length === 0) {
    throw new Error('Zip is empty');
  }

  let skillMd: string | null = null;
  const companionEntries: Array<[string, string]> = [];

  for (const entry of decoded.entries) {
    const rel = entry.path;
    if (rel.toLowerCase() === 'skill.md') {
      if (entry.content.length > MAX_SKILL_MARKDOWN_LENGTH) {
        throw new Error(overLimitMessage('SKILL.md', MAX_SKILL_MARKDOWN_LENGTH));
      }
      skillMd = entry.content;
      continue;
    }
    companionEntries.push([rel, entry.content]);
  }

  // Object.fromEntries defines own properties, so a path named `__proto__`
  // survives instead of hitting the prototype setter and escaping validation.
  const files: Record<string, string> = Object.fromEntries(companionEntries);

  skillCompanionFileIssues(
    files,
    {
      maxFiles: MAX_COMPANION_FILES,
      maxFileSize: MAX_SKILL_COMPANION_FILE_SIZE,
      maxTotalSize: MAX_SKILL_COMPANION_FILES_TOTAL,
      pathLength: {
        max: MAX_SKILL_COMPANION_PATH_LENGTH,
        tooLong: path => `Rejected file path "${path}"`,
      },
      tooManyFiles: `Skill may have at most ${MAX_COMPANION_FILES} companion files`,
      pathInvalidCharacters: path => `File "${path}" contains disallowed characters`,
      pathRejected: path => `Rejected file path "${path}"`,
      manifestInFiles: 'SKILL.md must be supplied as rawMarkdown, not in files',
      duplicatePath: path => `Skill file path duplicates another companion file: ${path}`,
      fileTooLarge: path => overLimitMessage(`File "${path}"`, MAX_SKILL_COMPANION_FILE_SIZE),
      totalTooLarge: total =>
        overTotalMessage('Companion files', total, MAX_SKILL_COMPANION_FILES_TOTAL),
    },
    message => {
      throw new Error(message);
    }
  );

  if (!skillMd) {
    throw new Error('Zip must contain SKILL.md at the root');
  }

  const companionFiles = Object.values(files);
  const fileCount = companionFiles.length;
  const totalBytes = companionFiles.reduce((total, content) => total + content.length, 0);

  const frontmatter = parseSkillFrontmatter(skillMd);
  return {
    rawMarkdown: skillMd,
    files,
    fileCount,
    totalBytes,
    frontmatterName: frontmatter.name,
    frontmatterDescription: frontmatter.description,
  };
}
