import { INTERNAL_READ_PROXY_SQL_PREVIEW_MAX_CHARS } from '@kilocode/sts-contracts';

/**
 * Strips one optional trailing semicolon + whitespace. Rejects any internal unquoted semicolon
 * early (Postgres extended query protocol provides the authoritative single-statement guarantee).
 */
export function normalizeSingleStatementSql(
  rawSql: string
): { ok: true; sql: string } | { ok: false; message: string } {
  const trimmed = rawSql.trim();
  if (trimmed.length === 0) return { ok: false, message: 'SQL statement must not be empty' };

  let i = 0;
  let inSingle = false;
  let inDouble = false;
  let dollarTag: string | null = null;
  let lineComment = false;
  let blockDepth = 0;
  let firstSemicolonAt = -1;

  while (i < trimmed.length) {
    const ch = trimmed[i];
    const next = i + 1 < trimmed.length ? trimmed[i + 1] : '';

    if (lineComment) {
      if (ch === '\n') lineComment = false;
      i += 1;
      continue;
    }
    if (blockDepth > 0) {
      if (ch === '/' && next === '*') {
        blockDepth += 1;
        i += 2;
        continue;
      }
      if (ch === '*' && next === '/') {
        blockDepth -= 1;
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }
    if (dollarTag !== null) {
      if (trimmed.startsWith(dollarTag, i)) {
        i += dollarTag.length;
        dollarTag = null;
        continue;
      }
      i += 1;
      continue;
    }
    if (inSingle) {
      if (ch === "'" && next === "'") {
        i += 2;
        continue;
      }
      if (ch === "'") inSingle = false;
      i += 1;
      continue;
    }
    if (inDouble) {
      if (ch === '"' && next === '"') {
        i += 2;
        continue;
      }
      if (ch === '"') inDouble = false;
      i += 1;
      continue;
    }

    if (ch === '-' && next === '-') {
      lineComment = true;
      i += 2;
      continue;
    }
    if (ch === '/' && next === '*') {
      blockDepth = 1;
      i += 2;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      i += 1;
      continue;
    }
    if (ch === '$') {
      const m = /^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/.exec(trimmed.slice(i));
      if (m !== null) {
        dollarTag = m[0];
        i += dollarTag.length;
        continue;
      }
    }
    if (ch === ';') {
      if (firstSemicolonAt === -1) {
        firstSemicolonAt = i;
      } else {
        return { ok: false, message: 'Multiple SQL statements are not allowed' };
      }
    }
    i += 1;
  }

  if (inSingle || inDouble || dollarTag !== null || blockDepth > 0) {
    return { ok: false, message: 'Unterminated string literal or comment in SQL' };
  }

  if (firstSemicolonAt !== -1) {
    const trailing = trimmed.slice(firstSemicolonAt + 1).trim();
    if (trailing.length > 0) {
      return { ok: false, message: 'Multiple SQL statements are not allowed' };
    }
    const withoutTrailing = trimmed.slice(0, firstSemicolonAt).trim();
    if (withoutTrailing.length === 0) {
      return { ok: false, message: 'SQL statement must not be empty' };
    }
    return { ok: true, sql: withoutTrailing };
  }

  return { ok: true, sql: trimmed };
}

/**
 * Produces a deterministic, literal-redacted SQL preview capped at 512 characters for audit logs.
 * Strips SQL comments, replaces single-quoted strings, dollar-quoted strings, and numeric literals
 * with `?`, and collapses whitespace so customer emails/IDs never enter immutable audit logs.
 */
export function redactSqlPreview(sql: string): string {
  let out = '';
  let i = 0;
  let blockDepth = 0;

  while (i < sql.length) {
    const ch = sql[i];
    const next = i + 1 < sql.length ? sql[i + 1] : '';

    if (blockDepth > 0) {
      if (ch === '/' && next === '*') {
        blockDepth += 1;
        i += 2;
      } else if (ch === '*' && next === '/') {
        blockDepth -= 1;
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }

    if (ch === '-' && next === '-') {
      i += 2;
      while (i < sql.length && sql[i] !== '\n') i += 1;
      out += ' ';
      continue;
    }
    if (ch === '/' && next === '*') {
      blockDepth = 1;
      i += 2;
      out += ' ';
      continue;
    }
    // Single-quoted literal (including E'...' / B'...' / X'...')
    if (ch === "'") {
      i += 1;
      while (i < sql.length) {
        if (sql[i] === "'" && sql[i + 1] === "'") {
          i += 2;
        } else if (sql[i] === '\\' && sql[i + 1] !== undefined) {
          i += 2;
        } else if (sql[i] === "'") {
          i += 1;
          break;
        } else {
          i += 1;
        }
      }
      out += "'?'";
      continue;
    }
    // Dollar-quoted literal
    if (ch === '$') {
      const m = /^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/.exec(sql.slice(i));
      if (m !== null) {
        const tag = m[0];
        const end = sql.indexOf(tag, i + tag.length);
        i = end === -1 ? sql.length : end + tag.length;
        out += "'?'";
        continue;
      }
      // Keep $1 parameter placeholder intact
      const param = /^\$[0-9]+/.exec(sql.slice(i));
      if (param !== null) {
        out += param[0];
        i += param[0].length;
        continue;
      }
    }
    // Double-quoted identifier — keep intact
    if (ch === '"') {
      out += ch;
      i += 1;
      while (i < sql.length) {
        out += sql[i];
        if (sql[i] === '"' && sql[i + 1] === '"') {
          out += sql[i + 1];
          i += 2;
        } else if (sql[i] === '"') {
          i += 1;
          break;
        } else {
          i += 1;
        }
      }
      continue;
    }
    // Numeric literal (not part of an identifier)
    if (/[0-9]/.test(ch) && (i === 0 || !/[A-Za-z0-9_$]/.test(sql[i - 1]))) {
      while (i < sql.length && /[0-9.eE+-]/.test(sql[i])) i += 1;
      out += '?';
      continue;
    }

    out += ch;
    i += 1;
  }

  const collapsed = out
    .replace(/kilo_irp_|postgresql:\/\/|postgres:\/\//gi, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim();
  if (collapsed.length <= INTERNAL_READ_PROXY_SQL_PREVIEW_MAX_CHARS) return collapsed;
  return `${collapsed.slice(0, INTERNAL_READ_PROXY_SQL_PREVIEW_MAX_CHARS - 3)}...`;
}
