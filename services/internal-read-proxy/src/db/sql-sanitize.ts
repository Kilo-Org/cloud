import { INTERNAL_READ_PROXY_SQL_PREVIEW_MAX_CHARS } from '@kilocode/sts-contracts';

const FORBIDDEN_FUNCTIONS = new Set([
  'pg_terminate_backend',
  'pg_cancel_backend',
  'pg_advisory_lock',
  'pg_advisory_lock_shared',
  'pg_advisory_xact_lock',
  'pg_advisory_xact_lock_shared',
  'pg_try_advisory_lock',
  'pg_try_advisory_lock_shared',
  'pg_try_advisory_xact_lock',
  'pg_try_advisory_xact_lock_shared',
  'pg_advisory_unlock',
  'pg_advisory_unlock_shared',
  'pg_advisory_unlock_all',
  'pg_sleep',
  'pg_sleep_for',
  'pg_sleep_until',
  'pg_reload_conf',
  'pg_rotate_logfile',
  'set_config',
]);

const FORBIDDEN_RELATIONS = new Set(['pg_stat_activity']);

const SAFE_QUOTED_IDENT = /^[A-Za-z_][A-Za-z0-9_$]*$/;
const FULL_TOKEN_OR_DSN =
  /kilo_irp_[A-Za-z0-9_-]+|postgres(?:ql)?\s*:\s*\/\s*\/\s*[^\s,;)]+(?:\s*[:/@._-]\s*[^\s,;)]+)*/gi;

type SqlToken =
  | { kind: 'word'; text: string; lower: string; start: number; end: number }
  | { kind: 'quoted_ident'; raw: string; inner: string; start: number; end: number }
  | { kind: 'string_literal'; start: number; end: number }
  | { kind: 'number_literal'; start: number; end: number }
  | { kind: 'param'; text: string; start: number; end: number }
  | { kind: 'semicolon'; start: number; end: number }
  | { kind: 'punct'; text: string; start: number; end: number };

function isIdentStart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code >= 0x80;
}

function isIdentCont(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return isIdentStart(ch) || (code >= 48 && code <= 57) || code === 36;
}

function isDigit(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return code >= 48 && code <= 57;
}

function isDollarTagStart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code >= 0x80;
}

function isDollarTagCont(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return isDollarTagStart(ch) || (code >= 48 && code <= 57);
}

/**
 * Matches a PostgreSQL dollar-quote delimiter `$tag$` or `$$` at `pos` only when the preceding
 * character is not an identifier continuation character (so `e$q$` stays a single identifier).
 */
function matchDollarQuoteTag(sql: string, pos: number): string | null {
  if (sql[pos] !== '$') return null;
  if (pos > 0 && isIdentCont(sql[pos - 1])) return null;
  if (sql[pos + 1] === '$') return '$$';
  if (pos + 1 >= sql.length || !isDollarTagStart(sql[pos + 1])) return null;
  let j = pos + 2;
  while (j < sql.length && isDollarTagCont(sql[j])) j += 1;
  if (j < sql.length && sql[j] === '$') {
    return sql.slice(pos, j + 1);
  }
  return null;
}

/**
 * Single Postgres-faithful SQL lexer shared by normalization, policy checks, and audit preview
 * redaction so the three can never diverge on escapes, dollar-quotes, comments, or identifiers.
 *
 * Follows PostgreSQL `standard_conforming_strings = on`: backslash escapes are honored ONLY inside
 * `E'...'` / `e'...'` escape strings (where `E`/`e` is not preceded by an identifier character).
 */
function lexPostgresSql(
  sql: string
): { ok: true; tokens: SqlToken[] } | { ok: false; message: string } {
  const tokens: SqlToken[] = [];
  let i = 0;

  while (i < sql.length) {
    const ch = sql[i];
    const next = i + 1 < sql.length ? sql[i + 1] : '';

    // Whitespace
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f') {
      i += 1;
      continue;
    }

    // Line comment `-- ...`
    if (ch === '-' && next === '-') {
      i += 2;
      while (i < sql.length && sql[i] !== '\n') i += 1;
      continue;
    }

    // Nested block comment `/* ... */`
    if (ch === '/' && next === '*') {
      let depth = 1;
      i += 2;
      while (i < sql.length && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') {
          depth += 1;
          i += 2;
        } else if (sql[i] === '*' && sql[i + 1] === '/') {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      if (depth > 0) return { ok: false, message: 'Unterminated string literal or comment in SQL' };
      continue;
    }

    // Escape string literal `E'...'` / `e'...'` (backslash escapes honored)
    if ((ch === 'E' || ch === 'e') && next === "'" && (i === 0 || !isIdentCont(sql[i - 1]))) {
      const start = i;
      i += 2;
      let closed = false;
      while (i < sql.length) {
        if (sql[i] === '\\' && i + 1 < sql.length) {
          i += 2;
        } else if (sql[i] === "'" && sql[i + 1] === "'") {
          i += 2;
        } else if (sql[i] === "'") {
          i += 1;
          closed = true;
          break;
        } else {
          i += 1;
        }
      }
      if (!closed) return { ok: false, message: 'Unterminated string literal or comment in SQL' };
      tokens.push({ kind: 'string_literal', start, end: i });
      continue;
    }

    // Standard single-quoted string literal `'...'` (standard_conforming_strings = on: ONLY `''` escapes)
    if (ch === "'") {
      const start = i;
      i += 1;
      let closed = false;
      while (i < sql.length) {
        if (sql[i] === "'" && sql[i + 1] === "'") {
          i += 2;
        } else if (sql[i] === "'") {
          i += 1;
          closed = true;
          break;
        } else {
          i += 1;
        }
      }
      if (!closed) return { ok: false, message: 'Unterminated string literal or comment in SQL' };
      tokens.push({ kind: 'string_literal', start, end: i });
      continue;
    }

    // Dollar-quoted string literal `$tag$...$tag$` (including high-bit tag chars)
    if (ch === '$') {
      const tag = matchDollarQuoteTag(sql, i);
      if (tag !== null) {
        const start = i;
        const closeAt = sql.indexOf(tag, i + tag.length);
        if (closeAt === -1) {
          return { ok: false, message: 'Unterminated string literal or comment in SQL' };
        }
        i = closeAt + tag.length;
        tokens.push({ kind: 'string_literal', start, end: i });
        continue;
      }
      // Positional parameter `$1`, `$2`, ...
      if (i + 1 < sql.length && isDigit(sql[i + 1])) {
        const start = i;
        i += 1;
        while (i < sql.length && isDigit(sql[i])) i += 1;
        tokens.push({ kind: 'param', text: sql.slice(start, i), start, end: i });
        continue;
      }
    }

    // Double-quoted identifier `"..."`
    if (ch === '"') {
      const start = i;
      let inner = '';
      i += 1;
      let closed = false;
      while (i < sql.length) {
        if (sql[i] === '"' && sql[i + 1] === '"') {
          inner += '"';
          i += 2;
        } else if (sql[i] === '"') {
          i += 1;
          closed = true;
          break;
        } else {
          inner += sql[i];
          i += 1;
        }
      }
      if (!closed) return { ok: false, message: 'Unterminated string literal or comment in SQL' };
      tokens.push({ kind: 'quoted_ident', raw: sql.slice(start, i), inner, start, end: i });
      continue;
    }

    // Numeric literal: hex (0x...), octal (0o...), binary (0b...), or decimal/scientific
    if (isDigit(ch) || (ch === '.' && next !== '' && isDigit(next))) {
      const start = i;
      if (ch === '0' && (next === 'x' || next === 'X')) {
        i += 2;
        while (i < sql.length && /[0-9a-fA-F_]/.test(sql[i])) i += 1;
      } else if (ch === '0' && (next === 'o' || next === 'O')) {
        i += 2;
        while (i < sql.length && /[0-7_]/.test(sql[i])) i += 1;
      } else if (ch === '0' && (next === 'b' || next === 'B')) {
        i += 2;
        while (i < sql.length && /[01_]/.test(sql[i])) i += 1;
      } else {
        while (i < sql.length && (isDigit(sql[i]) || sql[i] === '_')) i += 1;
        if (i < sql.length && sql[i] === '.' && sql[i + 1] !== '.') {
          i += 1;
          while (i < sql.length && (isDigit(sql[i]) || sql[i] === '_')) i += 1;
        }
        if (i < sql.length && (sql[i] === 'e' || sql[i] === 'E')) {
          const expStart = i;
          i += 1;
          if (i < sql.length && (sql[i] === '+' || sql[i] === '-')) i += 1;
          if (i < sql.length && isDigit(sql[i])) {
            while (i < sql.length && (isDigit(sql[i]) || sql[i] === '_')) i += 1;
          } else {
            i = expStart;
          }
        }
      }
      tokens.push({ kind: 'number_literal', start, end: i });
      continue;
    }

    // Unquoted identifier / keyword
    if (isIdentStart(ch)) {
      const start = i;
      i += 1;
      while (i < sql.length && isIdentCont(sql[i])) i += 1;
      const text = sql.slice(start, i);
      tokens.push({ kind: 'word', text, lower: text.toLowerCase(), start, end: i });
      continue;
    }

    if (ch === ';') {
      tokens.push({ kind: 'semicolon', start: i, end: i + 1 });
      i += 1;
      continue;
    }

    tokens.push({ kind: 'punct', text: ch, start: i, end: i + 1 });
    i += 1;
  }

  return { ok: true, tokens };
}

function identLower(token: SqlToken | undefined): string | null {
  if (!token) return null;
  if (token.kind === 'word') return token.lower;
  if (token.kind === 'quoted_ident') return token.inner.toLowerCase();
  return null;
}

/**
 * Strips one optional trailing semicolon + whitespace, rejects multiple statements, and rejects
 * side-effecting/pool-stalling Postgres admin, lock, sleep, and row-locking clauses before
 * dispatching to PostgreSQL extended protocol.
 */
export function normalizeSingleStatementSql(
  rawSql: string
): { ok: true; sql: string } | { ok: false; message: string } {
  const trimmed = rawSql.trim();
  if (trimmed.length === 0) {
    return { ok: false, message: 'SQL statement must not be empty' };
  }

  const lexed = lexPostgresSql(trimmed);
  if (!lexed.ok) return lexed;

  const { tokens } = lexed;
  if (tokens.length === 0) {
    return { ok: false, message: 'SQL statement must not be empty' };
  }

  let trailingSemicolonStart = -1;
  for (let idx = 0; idx < tokens.length; idx += 1) {
    const tok = tokens[idx];
    if (tok.kind === 'semicolon') {
      if (idx !== tokens.length - 1) {
        return { ok: false, message: 'Multiple SQL statements are not allowed' };
      }
      trailingSemicolonStart = tok.start;
    }
  }

  const effectiveTokens =
    trailingSemicolonStart === -1 ? tokens : tokens.slice(0, tokens.length - 1);
  if (effectiveTokens.length === 0) {
    return { ok: false, message: 'SQL statement must not be empty' };
  }

  // Reject dangerous backend-signaling, advisory-lock, sleep, config-mutation, or row-locking SQL.
  for (let idx = 0; idx < effectiveTokens.length; idx += 1) {
    const name = identLower(effectiveTokens[idx]);
    if (name === null) continue;
    if (FORBIDDEN_FUNCTIONS.has(name) || FORBIDDEN_RELATIONS.has(name)) {
      return { ok: false, message: `Forbidden PostgreSQL function or view: ${name}` };
    }
    if (name === 'for') {
      const next1 = identLower(effectiveTokens[idx + 1]);
      const next2 = identLower(effectiveTokens[idx + 2]);
      const next3 = identLower(effectiveTokens[idx + 3]);
      if (
        next1 === 'update' ||
        next1 === 'share' ||
        (next1 === 'key' && next2 === 'share') ||
        (next1 === 'no' && next2 === 'key' && next3 === 'update')
      ) {
        return { ok: false, message: 'Row-locking FOR UPDATE/SHARE clauses are not allowed' };
      }
    }
  }

  if (trailingSemicolonStart !== -1) {
    const withoutTrailing = trimmed.slice(0, trailingSemicolonStart).trim();
    if (withoutTrailing.length === 0) {
      return { ok: false, message: 'SQL statement must not be empty' };
    }
    return { ok: true, sql: withoutTrailing };
  }

  return { ok: true, sql: trimmed };
}

/**
 * Produces a deterministic, literal-redacted SQL preview capped at 512 characters for audit logs.
 * Uses the exact same Postgres-faithful lexer as `normalizeSingleStatementSql`:
 * - Strips comments and replaces all string/dollar-quoted/numeric literals with `?`.
 * - Replaces non-simple double-quoted strings (e.g. `"alice@example.com"`) with `"?"`.
 * - Scrubs any full `kilo_irp_*` token or `postgres(ql)://...` DSN substring.
 * - Preserves trailing FROM/JOIN table context when long SELECT projections exceed 512 chars.
 */
export function redactSqlPreview(sql: string): string {
  const lexed = lexPostgresSql(sql);
  if (!lexed.ok) {
    return '[unparseable sql]';
  }

  const parts: string[] = [];
  for (const tok of lexed.tokens) {
    switch (tok.kind) {
      case 'string_literal':
      case 'number_literal':
        parts.push('?');
        break;
      case 'quoted_ident':
        parts.push(SAFE_QUOTED_IDENT.test(tok.inner) ? tok.raw : '"?"');
        break;
      case 'word':
      case 'param':
      case 'punct':
        parts.push(tok.text);
        break;
      case 'semicolon':
        parts.push(';');
        break;
    }
  }

  const collapsed = parts
    .join(' ')
    .replace(/\s*([(),.;])\s*/g, '$1')
    .replace(/,/g, ', ')
    .replace(FULL_TOKEN_OR_DSN, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim();

  if (collapsed.length <= INTERNAL_READ_PROXY_SQL_PREVIEW_MAX_CHARS) return collapsed;

  // Keep head + tail (so long literal-padded SELECT lists never hide the trailing FROM/JOIN clause).
  const keepHead = Math.floor((INTERNAL_READ_PROXY_SQL_PREVIEW_MAX_CHARS - 7) / 2);
  const keepTail = INTERNAL_READ_PROXY_SQL_PREVIEW_MAX_CHARS - 7 - keepHead;
  return `${collapsed.slice(0, keepHead)} ... ${collapsed.slice(-keepTail)}`;
}
