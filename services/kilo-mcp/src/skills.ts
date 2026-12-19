/**
 * Skills over MCP (`io.modelcontextprotocol/skills`, SEP-2640) + MCP Resources.
 *
 * Serves the canonical generated `.kilo/skills/kilo-mcp/SKILL.md` at
 * `skill://kilo-mcp/SKILL.md` with live-computed SHA-256 digest, UTF-8 byte
 * size, and parsed YAML frontmatter so the manifest never drifts from the
 * served content.
 */
import kiloMcpSkillMd from '../../../.kilo/skills/kilo-mcp/SKILL.md';
import { z } from 'zod';

export const SKILLS_EXTENSION_ID = 'io.modelcontextprotocol/skills';
export const KILO_MCP_SKILL_URI = 'skill://kilo-mcp/SKILL.md';
export const PUBLIC_SKILL_TTL_MS = 3_600_000;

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

export type SkillEntry = {
  uri: string;
  frontmatter: Record<string, string>;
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
 * Parse flat key: value YAML frontmatter from a `SKILL.md` document.
 * Preserves all frontmatter fields as strings.
 */
export function parseSkillFrontmatter(markdown: string): Record<string, string> {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(markdown);
  if (!match?.[1]) {
    throw new Error('SKILL.md must begin with YAML frontmatter');
  }
  const fields: Record<string, string> = {};
  for (const rawLine of match[1].split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith('#')) continue;
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim();
    let value = line.slice(colon + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    fields[key] = value;
  }
  if (!fields['name'] || !fields['description']) {
    throw new Error('SKILL.md frontmatter must declare name and description');
  }
  return fields;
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
    frontmatter: { ...SKILL_FRONTMATTER },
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
      name: SKILL_FRONTMATTER['name'] ?? 'kilo-mcp',
      title: 'Kilo MCP Skill',
      description: SKILL_FRONTMATTER['description'] ?? 'Kilo MCP usage instructions.',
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
