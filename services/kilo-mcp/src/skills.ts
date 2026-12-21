/**
 * Skills over MCP (`io.modelcontextprotocol/skills`, SEP-2640) + MCP Resources.
 *
 * Serves the canonical generated `.kilo/skills/kilo-mcp/SKILL.md` at
 * `skill://kilo-mcp/SKILL.md` with live-computed SHA-256 digest, UTF-8 byte
 * size, verbatim YAML 1.2 frontmatter (via `yaml`), and
 * `resources/directory/read` (`directoryRead: true`) for `skill://kilo-mcp`.
 */
import kiloMcpSkillMd from '../../../.kilo/skills/kilo-mcp/SKILL.md';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';

export const SKILLS_EXTENSION_ID = 'io.modelcontextprotocol/skills';
export const KILO_MCP_SKILL_DIR_URI = 'skill://kilo-mcp';
export const KILO_MCP_SKILL_URI = 'skill://kilo-mcp/SKILL.md';
export const PUBLIC_SKILL_TTL_MS = 3_600_000;

export const skillsListParamsSchema = z
  .object({
    cursor: z.string().optional(),
  })
  .passthrough()
  .optional();

export const skillGetParamsSchema = z
  .object({
    uri: z.string().trim().min(1),
  })
  .passthrough();

export const resourceReadParamsSchema = z
  .object({
    uri: z.string().trim().min(1),
  })
  .passthrough();

export const resourceDirectoryReadParamsSchema = z
  .object({
    uri: z.string().trim().min(1),
    cursor: z.string().optional(),
  })
  .passthrough();

export type SkillEntry = {
  uri: string;
  frontmatter: {
    name: string;
    description: string;
    [key: string]: unknown;
  };
  resources: Array<{
    uri: string;
    digest: string;
    size: number;
  }>;
};

export type ResourceEntry = {
  uri: string;
  name: string;
  title: string;
  description: string;
  mimeType: 'text/markdown';
  size: number;
};

/**
 * Parse YAML 1.2 frontmatter from a `SKILL.md` document verbatim into a JSON
 * object per SEP-2640.
 */
export function parseSkillFrontmatter(markdown: string): {
  name: string;
  description: string;
  [key: string]: unknown;
} {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(markdown);
  if (!match?.[1]) {
    throw new Error('SKILL.md must begin with YAML frontmatter');
  }
  const parsed: unknown = parseYaml(match[1], { schema: 'core' });
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('SKILL.md frontmatter must be a YAML mapping');
  }
  const record = parsed as Record<string, unknown>;
  const name = record['name'];
  const description = record['description'];
  if (typeof name !== 'string' || name.trim().length === 0) {
    throw new Error('SKILL.md frontmatter must declare name and description');
  }
  if (typeof description !== 'string' || description.trim().length === 0) {
    throw new Error('SKILL.md frontmatter must declare name and description');
  }
  return {
    ...record,
    name,
    description,
  };
}

const SKILL_BYTES = new TextEncoder().encode(kiloMcpSkillMd);
const SKILL_FRONTMATTER = parseSkillFrontmatter(kiloMcpSkillMd);

let cachedDigestPromise: Promise<string> | undefined;

async function skillSha256Digest(): Promise<string> {
  if (!cachedDigestPromise) {
    cachedDigestPromise = crypto.subtle.digest('SHA-256', SKILL_BYTES).then(buffer => {
      const hex = Array.from(new Uint8Array(buffer), byte =>
        byte.toString(16).padStart(2, '0')
      ).join('');
      return `sha256:${hex}`;
    });
  }
  return cachedDigestPromise;
}

/** Build the complete SEP-2640 skill manifest entry for `skill://kilo-mcp/SKILL.md`. */
export async function kiloMcpSkillEntry(): Promise<SkillEntry> {
  const digest = await skillSha256Digest();
  return {
    uri: KILO_MCP_SKILL_URI,
    frontmatter: structuredClone(SKILL_FRONTMATTER),
    resources: [
      {
        uri: KILO_MCP_SKILL_URI,
        digest,
        size: SKILL_BYTES.byteLength,
      },
    ],
  };
}

/** List all MCP skills served by this server. */
export async function listSkills(): Promise<SkillEntry[]> {
  return [await kiloMcpSkillEntry()];
}

/** Fetch one MCP skill entry by URI, or `null` if not found. */
export async function getSkill(uri: string): Promise<SkillEntry | null> {
  if (uri !== KILO_MCP_SKILL_URI) return null;
  return kiloMcpSkillEntry();
}

/** List MCP resources served by this server. */
export function listResources(): ResourceEntry[] {
  return [
    {
      uri: KILO_MCP_SKILL_URI,
      name: SKILL_FRONTMATTER.name,
      title: 'Kilo MCP Skill',
      description: SKILL_FRONTMATTER.description,
      mimeType: 'text/markdown',
      size: SKILL_BYTES.byteLength,
    },
  ];
}

/** Read one MCP resource by URI, or `null` if not found. */
export function readResource(uri: string): {
  uri: string;
  mimeType: 'text/markdown';
  text: string;
} | null {
  if (uri !== KILO_MCP_SKILL_URI) return null;
  return {
    uri: KILO_MCP_SKILL_URI,
    mimeType: 'text/markdown',
    text: kiloMcpSkillMd,
  };
}

/**
 * SEP-2640 `resources/directory/read`: list direct children of a skill
 * directory resource (no trailing slash). Returns `null` for non-directories or
 * unknown URIs so the caller answers `-32602` Invalid params.
 */
export function readResourceDirectory(uri: string): ResourceEntry[] | null {
  if (uri !== KILO_MCP_SKILL_DIR_URI) return null;
  return listResources();
}
