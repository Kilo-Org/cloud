/** Maximum folders accepted in one `admin.secrets.devExport` request (shared by router and UI). */
export const MAX_DEV_EXPORT_FOLDERS = 200;

const dotenvKeyPattern = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * One dotenv-safe `KEY=value` line for the dev `.env.local` export, serialized so BOTH readers of
 * that file agree byte-for-byte: `@next/env` (dotenv plus the `dotenv-expand` pass, which expands
 * `$VAR`/`${VAR}` even inside single quotes) and the plain `dotenv.parse` callers
 * (`apps/web/src/lib/load-env.ts`, `packages/db/drizzle.config.ts`, which keep `\$` literal).
 *
 * No single line can carry a literal `$` through both — one parser expands it, the other keeps
 * the backslash — so a value containing `$` returns null and the export flags the key instead of
 * handing either reader a silently corrupted secret.
 *
 * Otherwise: bare for plain values, single-quoted (fully literal) when the value has no single
 * quote or line break, double-quoted with escapes when it does. The double-quoted form is used
 * only when no line can be plainer, and it returns null for a value that cannot round-trip there:
 * a bare carriage return (no line expresses it), a backslash (dotenv expands `\n`/`\r`), or an
 * unescaped interior `"` (dotenv stops the quoted value there and reads a following `#` as a
 * comment, truncating it under `@next/env`).
 */
export function dotenvLine(key: string, value: string): string | null {
  if (!dotenvKeyPattern.test(key)) return null;
  // `dotenv-expand` expands `$` (even inside single quotes) while the plain-dotenv readers keep
  // `\$` literal, so no line satisfies both parsers.
  if (value.includes('$')) return null;
  if (/^[A-Za-z0-9_./:@%+-]*$/.test(value)) return `${key}=${value}`;
  // `A='end\'` escapes the closing quote under dotenv, which then reads the following key line
  // as part of the value. No single-quoted line can end in a backslash.
  if (value.endsWith('\\')) return null;
  if (!value.includes("'") && !value.includes('\n') && !value.includes('\r')) {
    return `${key}='${value}'`;
  }
  if (/\r(?!\n)/.test(value)) return null;
  // dotenv keeps backslashes literal inside double quotes (it expands only \n and \r),
  // so a value that needs double quotes and contains a backslash cannot round-trip.
  if (value.includes('\\')) return null;
  // An interior `"` closes the quoted value early; verbatim is the only escape dotenv knows,
  // and `@next/env` then treats a following `#` as the start of a comment.
  if (value.includes('"')) return null;
  // dotenv's double-quoted form expands only \n and \r and keeps every other character
  // literal, so only line breaks are escaped.
  const escaped = value.replace(/\r\n/g, '\\r\\n').replace(/\n/g, '\\n');
  return `${key}="${escaped}"`;
}

export type DotenvExportGroup = {
  folder: string;
  entries: readonly { key: string; value: string }[];
};

export type DotenvExportConflict = { key: string; folders: string[] };

export type DotenvExport = {
  text: string;
  conflicts: DotenvExportConflict[];
  skipped: string[];
  count: number;
};

/**
 * Merges per-folder dev exports into one `.env.local` body. Precedence per key: the
 * `primaryFolder` when selected and holding the key; otherwise the non-`/shared` folders
 * (one value when they agree, a conflict when they differ); otherwise `/shared`. Comments
 * name folders only, never values, so a shadowed or conflicting secret never leaks into them.
 */
export function buildDotenvExport(
  groups: readonly DotenvExportGroup[],
  primaryFolder: string | null
): DotenvExport {
  const byKey = new Map<string, Array<{ folder: string; value: string }>>();
  for (const group of groups) {
    for (const entry of group.entries) {
      const holders = byKey.get(entry.key) ?? [];
      holders.push({ folder: group.folder, value: entry.value });
      byKey.set(entry.key, holders);
    }
  }

  const lines: string[] = [];
  const conflicts: DotenvExportConflict[] = [];
  const skipped: string[] = [];
  let count = 0;

  for (const key of [...byKey.keys()].sort((a, b) => a.localeCompare(b))) {
    if (!dotenvKeyPattern.test(key)) {
      skipped.push(key);
      continue;
    }
    const holders = byKey.get(key) ?? [];
    const nonShared = holders.filter(holder => holder.folder !== '/shared');
    const shared = holders.filter(holder => holder.folder === '/shared');
    const primary =
      primaryFolder !== null ? holders.find(holder => holder.folder === primaryFolder) : undefined;

    let chosen: { folder: string; value: string } | undefined;
    let conflictFolders: string[] | undefined;
    if (primary !== undefined) {
      chosen = primary;
    } else if (nonShared.length > 0) {
      const distinctValues = new Set(nonShared.map(holder => holder.value));
      if (distinctValues.size === 1) {
        chosen = nonShared[0];
      } else {
        conflictFolders = nonShared.map(holder => holder.folder);
      }
    } else {
      chosen = shared[0];
    }

    if (conflictFolders !== undefined || chosen === undefined) {
      const folders = [...new Set(conflictFolders ?? [])].sort((a, b) => a.localeCompare(b));
      conflicts.push({ key, folders });
      lines.push(`# CONFLICT (differs in ${folders.join(', ')}; not exported): ${key}`);
      continue;
    }

    const line = dotenvLine(key, chosen.value);
    if (line === null) {
      skipped.push(key);
      lines.push(`# SKIPPED (unrepresentable value): ${key}`);
      continue;
    }
    const shadowedFolders = [
      ...new Set(
        holders
          .filter(holder => holder.folder !== chosen.folder && holder.value !== chosen.value)
          .map(holder => holder.folder)
      ),
    ].sort((a, b) => a.localeCompare(b));
    if (shadowedFolders.length > 0) {
      lines.push(
        `# SHADOWED (using ${chosen.folder}; also in ${shadowedFolders.join(', ')}): ${key}`
      );
    }
    lines.push(line);
    count += 1;
  }

  return { text: lines.join('\n'), conflicts, skipped, count };
}
