// @ts-check
/**
 * Extracts the mobile EAS project ID from the canonical targets manifest
 * (`config/env/targets.yaml`). Plain `.js` with no imports so the Expo config
 * loader, plain Node scripts, and the mobile typecheck (through tsconfig
 * include) can all read the same implementation without workspace tooling.
 */

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Removes a YAML inline comment when `#` starts a comment outside quotes.
 * @param {string} line
 * @returns {string}
 */
function stripComment(line) {
  /** @type {'"' | "'" | null} */
  let quote = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#' && (i === 0 || /\s/.test(line.charAt(i - 1)))) {
      return line.slice(0, i);
    }
  }
  return line;
}

/**
 * Decodes a YAML scalar written as a plain, single-quoted, or double-quoted
 * value.
 * @param {string} raw
 * @returns {string}
 */
function decodeScalar(raw) {
  const value = raw.trim();
  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
    return value.slice(1, -1).replace(/''/g, "'");
  }
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    return JSON.parse(value);
  }
  return value;
}

/**
 * Collects the indented property lines that follow a target key.
 * @param {ReadonlyArray<string>} lines
 * @param {number} targetLineIndex
 * @returns {Array<string>}
 */
function collectTargetBlock(lines, targetLineIndex) {
  const block = [];
  for (const next of lines.slice(targetLineIndex + 1)) {
    const nextLine = stripComment(next).trimEnd();
    if (nextLine.trim() === '') {
      // Skip blank lines inside and after a target block.
    } else if (!/^ {3,}\S/.test(nextLine)) {
      break;
    } else {
      block.push(nextLine);
    }
  }
  return block;
}

/**
 * Returns the value of the `projectId` for the exact target key under
 * top-level `targets:`. Throws on duplicate, missing, non-EAS, or malformed
 * entries.
 * @param {string} source
 * @param {string} [targetId]
 * @returns {string}
 */
export function parseEasProjectId(source, targetId = 'eas:mobile') {
  const lines = source.split(/\r?\n/);
  const start = lines.findIndex(line => /^targets:\s*$/.test(stripComment(line).trimEnd()));
  if (start === -1) {
    throw new Error('Missing top-level targets block in targets manifest');
  }

  /** @type {Array<string> | null} */
  let block = null;
  for (let i = start + 1; i < lines.length; i += 1) {
    const trimmed = stripComment(lines[i] ?? '').trimEnd();
    if (/^\S/.test(trimmed)) {
      break;
    }
    const entry = /^ {2}(?! )(?<key>.+):$/.exec(trimmed);
    if (entry && decodeScalar(entry.groups?.key ?? '') === targetId) {
      if (block !== null) {
        throw new Error(`Duplicate target "${targetId}" in targets manifest`);
      }
      block = collectTargetBlock(lines, i);
    }
  }
  if (block === null) {
    throw new Error(`Missing target "${targetId}" in targets manifest`);
  }

  /** @type {string | undefined} */
  let kind = undefined;
  /** @type {string | undefined} */
  let projectId = undefined;
  for (const line of block) {
    const property = /^ {4}(?<key>[^:\s]+):\s*(?<value>.*)$/.exec(line);
    if (property) {
      const key = property.groups?.key ?? '';
      const value = decodeScalar(property.groups?.value ?? '');
      if (key === 'kind') {
        kind = value;
      }
      if (key === 'projectId') {
        projectId = value;
      }
    }
  }
  if (kind !== 'eas') {
    throw new Error(`Target "${targetId}" must have kind "eas" in targets manifest`);
  }
  if (projectId === undefined || !UUID_PATTERN.test(projectId)) {
    throw new Error(`Target "${targetId}" must declare a valid UUID projectId in targets manifest`);
  }
  return projectId;
}
