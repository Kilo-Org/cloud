/**
 * Skills over MCP (`io.modelcontextprotocol/skills`, SEP-2640) + MCP Resources.
 *
 * Serves the canonical generated `.kilo/skills/kilo-mcp/SKILL.md` at
 * `skill://kilo-mcp/SKILL.md` with live-computed SHA-256 digest, UTF-8 byte
 * size, verbatim YAML frontmatter, and `resources/directory/read`
 * (`directoryRead: true`) for `skill://kilo-mcp`.
 */
import kiloMcpSkillMd from '../../../.kilo/skills/kilo-mcp/SKILL.md';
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

function parseYamlScalar(raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed === 'null' || trimmed === '~') return null;
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    if (trimmed.startsWith('"')) {
      try {
        return JSON.parse(trimmed);
      } catch {
        return trimmed.slice(1, -1);
      }
    }
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) return [];
    return splitFlowItems(inner).map(parseYamlScalar);
  }
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) return {};
    const out: Record<string, unknown> = {};
    for (const part of splitFlowItems(inner)) {
      const colon = part.indexOf(':');
      if (colon <= 0) continue;
      const key = part
        .slice(0, colon)
        .trim()
        .replace(/^["']|["']$/g, '');
      out[key] = parseYamlScalar(part.slice(colon + 1));
    }
    return out;
  }
  if (/^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isFinite(num)) return num;
  }
  return trimmed;
}

function splitFlowItems(inner: string): string[] {
  const items: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let depth = 0;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (quote) {
      current += ch;
      if (ch === '\\' && quote === '"' && i + 1 < inner.length) {
        i += 1;
        current += inner[i];
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
    } else if (ch === '[' || ch === '{') {
      depth += 1;
      current += ch;
    } else if (ch === ']' || ch === '}') {
      depth = Math.max(0, depth - 1);
      current += ch;
    } else if (ch === ',' && depth === 0) {
      items.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim().length > 0) items.push(current.trim());
  return items;
}

function lineIndent(line: string): number {
  let i = 0;
  while (i < line.length && line[i] === ' ') i += 1;
  return i;
}

function stripInlineComment(value: string): string {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (quote) {
      if (ch === '\\' && quote === '"') i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '#' && (i === 0 || value[i - 1] === ' ' || value[i - 1] === '\t')) {
      return value.slice(0, i).trimEnd();
    }
  }
  return value.trimEnd();
}

function parseYamlBlock(
  lines: string[],
  startIndex: number,
  minIndent: number
): { value: Record<string, unknown> | unknown[]; nextIndex: number } {
  let idx = startIndex;
  while (idx < lines.length && (lines[idx].trim() === '' || lines[idx].trim().startsWith('#'))) {
    idx += 1;
  }
  if (idx >= lines.length || lineIndent(lines[idx]) < minIndent) {
    return { value: {}, nextIndex: idx };
  }
  const blockIndent = lineIndent(lines[idx]);
  const isSequence = lines[idx].slice(blockIndent).startsWith('- ') || lines[idx].trim() === '-';

  if (isSequence) {
    const arr: unknown[] = [];
    while (idx < lines.length) {
      const raw = lines[idx];
      const trimmed = raw.trim();
      if (trimmed === '' || trimmed.startsWith('#')) {
        idx += 1;
        continue;
      }
      const indent = lineIndent(raw);
      if (indent < blockIndent) break;
      if (indent > blockIndent) break;
      const rest = raw.slice(indent);
      if (!rest.startsWith('-')) break;
      const afterDash = rest.length === 1 ? '' : rest.slice(1).trimStart();
      if (afterDash.length === 0) {
        const nested = parseYamlBlock(lines, idx + 1, blockIndent + 1);
        arr.push(nested.value);
        idx = nested.nextIndex;
      } else {
        arr.push(parseYamlScalar(stripInlineComment(afterDash)));
        idx += 1;
      }
    }
    return { value: arr, nextIndex: idx };
  }

  const obj: Record<string, unknown> = {};
  while (idx < lines.length) {
    const raw = lines[idx];
    const trimmed = raw.trim();
    if (trimmed === '' || trimmed.startsWith('#')) {
      idx += 1;
      continue;
    }
    const indent = lineIndent(raw);
    if (indent < blockIndent) break;
    if (indent > blockIndent) break;
    const content = raw.slice(indent);
    const colon = content.indexOf(':');
    if (colon <= 0) {
      idx += 1;
      continue;
    }
    const key = content
      .slice(0, colon)
      .trim()
      .replace(/^["']|["']$/g, '');
    const rawRest = stripInlineComment(content.slice(colon + 1).trimStart());

    if (rawRest === '|' || rawRest === '|-' || rawRest === '>' || rawRest === '>-') {
      const folded = rawRest.startsWith('>');
      const stripFinal = rawRest.endsWith('-');
      idx += 1;
      const blockLines: string[] = [];
      let contentIndent: number | null = null;
      while (idx < lines.length) {
        const candidate = lines[idx];
        if (candidate.trim() === '') {
          blockLines.push('');
          idx += 1;
          continue;
        }
        const candIndent = lineIndent(candidate);
        if (candIndent <= blockIndent) break;
        if (contentIndent === null) contentIndent = candIndent;
        blockLines.push(candidate.slice(Math.min(candIndent, contentIndent)));
        idx += 1;
      }
      while (blockLines.length > 0 && blockLines[blockLines.length - 1] === '') {
        blockLines.pop();
      }
      const joined = folded ? blockLines.join(' ').replace(/  +/g, '\n') : blockLines.join('\n');
      obj[key] = stripFinal ? joined : `${joined}\n`;
      continue;
    }

    if (rawRest === '') {
      // Support compact block sequences written at the same indent as the key
      // (e.g. `allowed-tools:\n- search`) as well as indented nested blocks.
      let probe = idx + 1;
      while (
        probe < lines.length &&
        (lines[probe].trim() === '' || lines[probe].trim().startsWith('#'))
      ) {
        probe += 1;
      }
      const compactSeq =
        probe < lines.length &&
        lineIndent(lines[probe]) === blockIndent &&
        (lines[probe].slice(blockIndent).startsWith('- ') || lines[probe].trim() === '-');
      const nested = parseYamlBlock(lines, idx + 1, compactSeq ? blockIndent : blockIndent + 1);
      obj[key] = nested.value;
      idx = nested.nextIndex;
      continue;
    }

    // Fold indented continuation lines of a multi-line plain scalar.
    let scalarRaw = rawRest;
    idx += 1;
    const isQuotedOrFlow =
      scalarRaw.startsWith('"') ||
      scalarRaw.startsWith("'") ||
      scalarRaw.startsWith('[') ||
      scalarRaw.startsWith('{');
    if (!isQuotedOrFlow) {
      while (idx < lines.length) {
        const cont = lines[idx];
        const contTrimmed = cont.trim();
        if (contTrimmed === '' || contTrimmed.startsWith('#')) break;
        if (lineIndent(cont) <= blockIndent) break;
        scalarRaw = `${scalarRaw} ${stripInlineComment(contTrimmed)}`;
        idx += 1;
      }
    }
    obj[key] = parseYamlScalar(scalarRaw);
  }
  return { value: obj, nextIndex: idx };
}

/**
 * Parse YAML frontmatter from a `SKILL.md` document verbatim into a JSON object
 * (supporting nested mappings, sequences, flow collections, typed scalars, and
 * literal/folded block scalars per SEP-2640).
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
  const lines = match[1].split(/\r?\n/);
  const { value } = parseYamlBlock(lines, 0, 0);
  if (Array.isArray(value) || typeof value !== 'object' || value === null) {
    throw new Error('SKILL.md frontmatter must be a YAML mapping');
  }
  const name = value['name'];
  const description = value['description'];
  if (typeof name !== 'string' || name.trim().length === 0) {
    throw new Error('SKILL.md frontmatter must declare name and description');
  }
  if (typeof description !== 'string' || description.trim().length === 0) {
    throw new Error('SKILL.md frontmatter must declare name and description');
  }
  return {
    ...value,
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
