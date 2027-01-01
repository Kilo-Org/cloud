import {
  INTERNAL_READ_PROXY_AUTH_HEADER_PATTERN,
  INTERNAL_READ_PROXY_SQL_PREVIEW_MAX_CHARS,
  INTERNAL_READ_PROXY_TOKEN_PREFIX,
} from '@kilocode/sts-contracts';
import { hasCredentialPrefix } from '../upstream';

function escapeRegExpLiteral(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Reject PostgreSQL catalog/system routines and views that:
// - execute dynamic/inner SQL strings (`query_to_xml*`, `table_to_xml*`, `cursor_to_xml*`,
//   `schema_to_xml*`, `database_to_xml*`, `ts_stat`, `dblink*`, tablefunc's `crosstab*` and
//   `connectby`, xml2's `xpath_table`),
// - expose other proxy principals' active SQL text or server internals (`pg_stat_*`,
//   `pg_locks`, `pg_lock_status`, `pg_prepared_statements`, `pg_cursors`, `pg_settings`,
//   `pg_file_settings`, `pg_hba_file_rules`),
// - signal backends, hold advisory locks, sleep, touch server files/large objects, or mutate config.
// Harmless `pg_*` scalar helpers a read query may use; every other `pg_*` identifier
// (catalog views/functions such as `pg_tables`, `pg_stat_get_activity`, `pg_get_viewdef`,
// `pg_sleep`, `pg_prepared_statement`) is rejected by the allowlist check in
// `normalizeSingleStatementSql`, so new catalog surface is denied by default. Relation and
// database size helpers (`pg_relation_size`, `pg_table_size`, `pg_database_size`, …) are NOT
// allowed: they size relations the caller may have no ACL for; approved size metrics belong
// in a separate pinned route. `pg_size_pretty`/`pg_column_size` only format a value already
// in hand, so they stay.
const ALLOWED_PG_HELPERS = new Set(['pg_typeof', 'pg_size_pretty', 'pg_column_size']);
// Server identity/address metadata routines, rejected in call form so ordinary columns that
// share a name (`SELECT version FROM t`) stay readable. Bare-keyword forms of the session
// identity keywords are rejected too (they need no parentheses in PostgreSQL).
const FORBIDDEN_META_FUNCTIONS = new Set([
  'inet_server_addr',
  'inet_server_port',
  'inet_client_addr',
  'inet_client_port',
  'version',
  'current_database',
  'current_schemas',
  'pg_postmaster_start_time',
  'nextval',
  'setval',
  'currval',
  'lastval',
  'obj_description',
  'col_description',
  'shobj_description',
  'row_security_active',
  'format_type',
  'format_type_be',
]);
const FORBIDDEN_META_KEYWORDS = new Set([
  'current_user',
  'session_user',
  'system_user',
  'current_role',
  'current_catalog',
  // `current_schema` needs no parentheses in PostgreSQL, so its bare form is the identity
  // function too, exactly like `current_user`: bare and call forms are both rejected.
  'current_schema',
]);
const FORBIDDEN_IDENT_PATTERN =
  /^(?:current_setting$|lo_|dblink|query_to_xml|table_to_xml|cursor_to_xml|schema_to_xml|database_to_xml|crosstab|connectby$|xpath_table$|ts_stat$|ts_rewrite$|set_config$|has_[a-z_]+_privilege$|reg(?:class|namespace|role|type|proc|procedure|oper|operator|collation|config|dictionary)$|to_reg(?:class|namespace|oper|operator|proc|procedure|role|type|collation)$)/;
const SAFE_QUOTED_IDENT = /^[A-Za-z_][A-Za-z0-9_$]*$/;
const FULL_TOKEN_OR_DSN = new RegExp(
  `${escapeRegExpLiteral(INTERNAL_READ_PROXY_TOKEN_PREFIX)}[A-Za-z0-9_]+(?:\\s*-\\s*[A-Za-z0-9_]+)*|postgres(?:ql)?\\s*:\\s*\\/\\s*\\/\\s*[^\\s,;)]+(?:\\s*[:/@._-]\\s*[^\\s,;)]+)*`,
  'gi'
);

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
function hasDisallowedControlChar(sql: string): boolean {
  for (let i = 0; i < sql.length; i += 1) {
    const code = sql.charCodeAt(i);
    if (code <= 0x08 || code === 0x0b || (code >= 0x0e && code <= 0x1f) || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function lexPostgresSql(
  sql: string
): { ok: true; tokens: SqlToken[] } | { ok: false; message: string } {
  if (hasDisallowedControlChar(sql)) {
    return { ok: false, message: 'Control characters are not allowed in SQL' };
  }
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

    // Line comment `-- ...` (PostgreSQL terminates line comments on either LF or CR)
    if (ch === '-' && next === '-') {
      i += 2;
      while (i < sql.length && sql[i] !== '\n' && sql[i] !== '\r') i += 1;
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

    // Reject PostgreSQL Unicode escape strings/identifiers (`U&"..."` / `U&'...'`) so forbidden
    // function/view names cannot be smuggled past the lexical check.
    if (
      (ch === 'U' || ch === 'u') &&
      next === '&' &&
      (sql[i + 2] === '"' || sql[i + 2] === "'") &&
      (i === 0 || !isIdentCont(sql[i - 1]))
    ) {
      return { ok: false, message: 'Unicode escape strings/identifiers (U&...) are not allowed' };
    }

    // Escape string literal `E'...'` / `e'...'` or standard `'...'` literal.
    // PostgreSQL carries escape mode across newline-separated literal continuations (`E'a'\n'b\'c'`).
    const isEscapeStart =
      (ch === 'E' || ch === 'e') && next === "'" && (i === 0 || !isIdentCont(sql[i - 1]));
    if (isEscapeStart || ch === "'") {
      const start = i;
      const escapeMode = isEscapeStart;
      i += isEscapeStart ? 2 : 1;
      while (true) {
        let closed = false;
        while (i < sql.length) {
          if (escapeMode && sql[i] === '\\' && i + 1 < sql.length) {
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
        if (!closed) {
          return { ok: false, message: 'Unterminated string literal or comment in SQL' };
        }
        let j = i;
        let sawNewline = false;
        while (j < sql.length) {
          const c = sql[j];
          const n = j + 1 < sql.length ? sql[j + 1] : '';
          if (c === '\n' || c === '\r') {
            sawNewline = true;
            j += 1;
          } else if (c === ' ' || c === '\t' || c === '\f' || c === '\v') {
            j += 1;
          } else if (c === '-' && n === '-') {
            j += 2;
            while (j < sql.length && sql[j] !== '\n' && sql[j] !== '\r') j += 1;
          } else if (c === '/' && n === '*') {
            j += 2;
            let depth = 1;
            while (j < sql.length && depth > 0) {
              if (sql[j] === '/' && sql[j + 1] === '*') {
                depth += 1;
                j += 2;
              } else if (sql[j] === '*' && sql[j + 1] === '/') {
                depth -= 1;
                j += 2;
              } else {
                if (sql[j] === '\n' || sql[j] === '\r') sawNewline = true;
                j += 1;
              }
            }
            if (depth !== 0) {
              return { ok: false, message: 'Unterminated string literal or comment in SQL' };
            }
          } else {
            break;
          }
        }
        if (sawNewline && sql[j] === "'") {
          i = j + 1;
          continue;
        }
        break;
      }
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

/** Unquoted SQL keyword only; quoted identifiers (e.g. alias `"where"`) are never keywords. */
function keywordLower(token: SqlToken | undefined): string | null {
  return token?.kind === 'word' ? token.lower : null;
}

/**
 * Strips one optional trailing semicolon + whitespace, rejects multiple statements, and rejects
 * side-effecting/pool-stalling Postgres admin, lock, sleep, and row-locking clauses before
 * dispatching to PostgreSQL extended protocol.
 */
export type NormalizedSqlResult = { ok: true; sql: string } | { ok: false; message: string };

export type AnalyzedSql = {
  normalized: NormalizedSqlResult;
  preview: string;
};

function normalizeLexedTokens(trimmed: string, tokens: SqlToken[]): NormalizedSqlResult {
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

  // Enforce balanced parentheses so the query can never break out of `FROM (\n<sql>\n) AS <alias>`.
  let parenDepth = 0;
  for (const tok of effectiveTokens) {
    if (tok.kind === 'punct' && tok.text === '(') {
      parenDepth += 1;
    } else if (tok.kind === 'punct' && tok.text === ')') {
      parenDepth -= 1;
      if (parenDepth < 0) {
        return { ok: false, message: 'Unbalanced parentheses in SQL statement' };
      }
    }
  }
  if (parenDepth !== 0) {
    return { ok: false, message: 'Unbalanced parentheses in SQL statement' };
  }

  // PREPARE/EXECUTE/DEALLOCATE manage server-side prepared statements outside the single
  // extended-protocol statement this proxy dispatches; reject them as statement leaders.
  const firstKeyword = keywordLower(effectiveTokens[0]);
  if (firstKeyword === 'prepare' || firstKeyword === 'execute' || firstKeyword === 'deallocate') {
    return {
      ok: false,
      message: `Forbidden statement type: ${firstKeyword.toUpperCase()}`,
    };
  }

  // Reject dangerous backend-signaling, advisory-lock, sleep, config-mutation, or row-locking SQL.
  for (let idx = 0; idx < effectiveTokens.length; idx += 1) {
    const name = identLower(effectiveTokens[idx]);
    if (name === null) continue;
    if (
      (name.startsWith('pg_') && !ALLOWED_PG_HELPERS.has(name)) ||
      FORBIDDEN_IDENT_PATTERN.test(name)
    ) {
      return { ok: false, message: `Forbidden PostgreSQL function or view: ${name}` };
    }
    if (FORBIDDEN_META_KEYWORDS.has(name)) {
      return { ok: false, message: `Forbidden PostgreSQL function or view: ${name}` };
    }
    // Bare unquoted `user` is PostgreSQL's synonym for `current_user` and needs no
    // parentheses. A qualified `t.user` or a quoted `"user"` is an ordinary column, and
    // `users` is a different identifier entirely, so only the bare word is rejected.
    if (name === 'user' && effectiveTokens[idx].kind === 'word') {
      const prev = effectiveTokens[idx - 1];
      if (!(prev?.kind === 'punct' && prev.text === '.')) {
        return { ok: false, message: `Forbidden PostgreSQL function or view: ${name}` };
      }
    }
    if (FORBIDDEN_META_FUNCTIONS.has(name)) {
      const nextTok = effectiveTokens[idx + 1];
      if (nextTok?.kind === 'punct' && nextTok.text === '(') {
        return { ok: false, message: `Forbidden PostgreSQL function or view: ${name}` };
      }
    }
    // Schema-qualified catalog calls (`pg_catalog.…`, `information_schema.…`, `pgsodium.…`) reach
    // backing metadata or extension routines the proxy must never invoke; reject the qualifier itself.
    if (name === 'pg_catalog' || name === 'information_schema' || name === 'pgsodium') {
      return { ok: false, message: `Forbidden PostgreSQL function or view: ${name}` };
    }
    if (idx === 0 && effectiveTokens[idx].kind === 'word' && name === 'explain') {
      // Reject EXPLAIN options that execute (ANALYZE) or generalize/expose backing catalog
      // detail (GENERIC_PLAN, VERBOSE); a bare parenthesized option list is scanned, as is the
      // unparenthesized `EXPLAIN ANALYZE` form.
      const next = effectiveTokens[idx + 1];
      if (next?.kind === 'punct' && next.text === '(') {
        let depth = 0;
        for (let j = idx + 1; j < effectiveTokens.length; j += 1) {
          const tok = effectiveTokens[j];
          if (tok.kind === 'punct' && tok.text === '(') depth += 1;
          if (tok.kind === 'punct' && tok.text === ')') {
            depth -= 1;
            if (depth === 0) break;
          }
          const option = identLower(tok);
          if (
            option === 'generic_plan' ||
            option === 'verbose' ||
            option === 'settings' ||
            option === 'analyze' ||
            option === 'analyse'
          ) {
            return { ok: false, message: `Forbidden EXPLAIN option: ${option}` };
          }
        }
      } else {
        for (let j = idx + 1; j < effectiveTokens.length; j += 1) {
          const option = keywordLower(effectiveTokens[j]);
          if (
            option === 'analyze' ||
            option === 'analyse' ||
            option === 'verbose' ||
            option === 'settings' ||
            option === 'generic_plan'
          ) {
            return { ok: false, message: `Forbidden EXPLAIN option: ${option}` };
          }
          break;
        }
      }
    }
    if (keywordLower(effectiveTokens[idx]) === 'for') {
      const next1 = keywordLower(effectiveTokens[idx + 1]);
      const next2 = keywordLower(effectiveTokens[idx + 2]);
      const next3 = keywordLower(effectiveTokens[idx + 3]);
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

export function normalizeSingleStatementSql(rawSql: string): NormalizedSqlResult {
  const trimmed = rawSql.trim();
  if (trimmed.length === 0) {
    return { ok: false, message: 'SQL statement must not be empty' };
  }
  // Never execute SQL containing raw bearer token or Postgres URI prefixes (prevents credential
  // exposure and blocks using credential markers inside comments to suppress audit previews).
  if (hasCredentialPrefix(trimmed)) {
    return {
      ok: false,
      message: 'Credential prefixes (kilo_irp_ / postgres://) are not allowed in SQL',
    };
  }
  const lexed = lexPostgresSql(trimmed);
  if (!lexed.ok) return lexed;
  return normalizeLexedTokens(trimmed, lexed.tokens);
}

const MAX_AUDIT_RELATIONS = 12;
const MAX_PAREN_UNWRAP = 16;
const FROM_CLAUSE_ENDERS = new Set([
  'where',
  'group',
  'having',
  'order',
  'limit',
  'offset',
  'fetch',
  'union',
  'intersect',
  'except',
  'window',
  'for',
]);

const SUBQUERY_STARTERS = new Set(['select', 'with', 'values', 'table']);

function readRelationNameAt(
  tokens: SqlToken[],
  startIdx: number
): { name: string; nextIdx: number; unwrappedParens: number } | null {
  let idx = startIdx;
  let unwrappedParens = 0;
  // Unwrap leading parentheses for parenthesized joined tables (`FROM ((ONLY a) JOIN b ON ...)`),
  // while stopping cleanly for derived subqueries (`FROM (SELECT ...)`).
  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (tok.kind === 'punct' && tok.text === '(') {
      let look = idx + 1;
      while (look < tokens.length) {
        const lookTok = tokens[look];
        if (lookTok && lookTok.kind === 'punct' && lookTok.text === '(') {
          look += 1;
        } else {
          break;
        }
      }
      // Bounded lookahead: a long paren run after FROM is preview-hostile, not a relation.
      if (look - idx > MAX_PAREN_UNWRAP) return null;
      const afterParens = keywordLower(tokens[look]);
      if (afterParens !== null && SUBQUERY_STARTERS.has(afterParens)) {
        return null;
      }
      unwrappedParens += look - idx;
      idx = look;
      continue;
    }
    const kw = keywordLower(tok);
    if (kw === 'only' || kw === 'lateral') {
      idx += 1;
      continue;
    }
    break;
  }
  const first = tokens[idx];
  if (!first) return null;
  let name = identLower(first);
  if (name === null) return null;
  if (first.kind === 'quoted_ident' && !SAFE_QUOTED_IDENT.test(first.inner)) {
    name = '"?"';
  }
  let nextIdx = idx + 1;
  // Consume up to 2 dotted qualifiers (`schema.relation` or `catalog.schema.relation`).
  for (let part = 0; part < 2; part += 1) {
    const dot = tokens[nextIdx];
    const qual = tokens[nextIdx + 1];
    if (dot?.kind !== 'punct' || dot.text !== '.' || !qual) break;
    const qName = identLower(qual);
    if (qName === null) break;
    const safeQual =
      qual.kind === 'quoted_ident' && !SAFE_QUOTED_IDENT.test(qual.inner) ? '"?"' : qName;
    name = `${name}.${safeQual}`;
    nextIdx += 2;
  }
  return { name, nextIdx, unwrappedParens };
}

/**
 * One bounded linear pass over the tokens. A stack of open FROM contexts tracks comma-separated
 * FROM items at the FROM's own paren depth; clause enders and closing parens pop contexts. Each
 * token is visited once (relation lookaheads are capped), so nested FROMs cannot rescan spans.
 */
function extractReferencedRelations(tokens: SqlToken[]): { names: string[]; overflow: number } {
  const seen = new Set<string>();
  const names: string[] = [];
  let overflow = 0;
  const record = (name: string) => {
    if (seen.has(name)) return;
    seen.add(name);
    if (names.length < MAX_AUDIT_RELATIONS) names.push(name);
    else overflow += 1;
  };
  const recordAt = (idx: number) => {
    const rel = readRelationNameAt(tokens, idx);
    if (rel !== null) record(rel.name);
  };

  let depth = 0;
  const fromDepths: number[] = [];
  for (let idx = 0; idx < tokens.length; idx += 1) {
    const tok = tokens[idx];
    if (tok.kind === 'punct' && tok.text === '(') {
      depth += 1;
      continue;
    }
    if (tok.kind === 'punct' && tok.text === ')') {
      depth = Math.max(0, depth - 1);
      while (fromDepths.length > 0 && fromDepths[fromDepths.length - 1] > depth) {
        fromDepths.pop();
      }
      continue;
    }
    if (tok.kind === 'semicolon') {
      fromDepths.length = 0;
      continue;
    }
    const kw = keywordLower(tok);
    if (kw !== null && FROM_CLAUSE_ENDERS.has(kw)) {
      while (fromDepths.length > 0 && fromDepths[fromDepths.length - 1] === depth) {
        fromDepths.pop();
      }
      continue;
    }
    if (kw === 'from') {
      recordAt(idx + 1);
      fromDepths.push(depth);
    } else if (kw === 'join' || kw === 'table') {
      recordAt(idx + 1);
    } else if (
      tok.kind === 'punct' &&
      tok.text === ',' &&
      fromDepths.length > 0 &&
      fromDepths[fromDepths.length - 1] === depth
    ) {
      recordAt(idx + 1);
    }
  }
  return { names, overflow };
}

function formatRelationSuffix(rels: { names: string[]; overflow: number }): string {
  const totalCount = rels.names.length + rels.overflow;
  // Shape-only: relation names never enter the audit preview, only their count.
  return totalCount === 0 ? '' : ` [tables: ${totalCount}]`;
}

// Shape-only previews: only this safe SQL keyword inventory survives verbatim; every other
// word, quoted identifier, and literal becomes `?`, so sensitive identifier text (credential-
// like names, emails, tokens split across markers) can never reach the audit preview.
const PREVIEW_KEYWORDS = new Set([
  'select',
  'from',
  'where',
  'group',
  'by',
  'having',
  'order',
  'limit',
  'offset',
  'fetch',
  'union',
  'all',
  'intersect',
  'except',
  'join',
  'inner',
  'left',
  'right',
  'full',
  'outer',
  'cross',
  'natural',
  'on',
  'using',
  'as',
  'and',
  'or',
  'not',
  'null',
  'is',
  'in',
  'like',
  'ilike',
  'between',
  'exists',
  'case',
  'when',
  'then',
  'else',
  'end',
  'distinct',
  'asc',
  'desc',
  'nulls',
  'first',
  'last',
  'with',
  'recursive',
  'values',
  'explain',
  'cast',
  'at',
  'time',
  'zone',
  'interval',
  'true',
  'false',
  'only',
  'lateral',
  'window',
  'over',
  'partition',
  'returning',
  'insert',
  'update',
  'delete',
  'into',
  'set',
  'primary',
  'key',
]);

/**
 * Formats and truncates already-lexed tokens for audit previews using `PREVIEW_KEYWORDS`;
 * shared by `redactSqlPreview` and `analyzeSingleStatementSql`.
 */
function formatRedactedPreviewFromTokens(tokens: SqlToken[]): string {
  const parts: string[] = [];
  for (const tok of tokens) {
    switch (tok.kind) {
      case 'string_literal':
      case 'number_literal':
        parts.push('?');
        break;
      case 'quoted_ident':
        parts.push('?');
        break;
      case 'word':
        parts.push(PREVIEW_KEYWORDS.has(tok.lower) ? tok.text : '?');
        break;
      case 'param':
      case 'punct':
        parts.push(tok.text);
        break;
      case 'semicolon':
        parts.push(';');
        break;
    }
  }

  const noSpaceBefore: Record<string, true> = { ')': true, ',': true, '.': true, ';': true };
  const noSpaceAfter: Record<string, true> = { '(': true, '.': true };
  let joined = '';
  for (let idx = 0; idx < parts.length; idx += 1) {
    const cur = parts[idx];
    if (idx > 0) {
      const prev = parts[idx - 1];
      if (prev === ',') {
        if (!Object.hasOwn(noSpaceBefore, cur)) joined += ' ';
      } else if (!Object.hasOwn(noSpaceAfter, prev) && !Object.hasOwn(noSpaceBefore, cur)) {
        joined += ' ';
      }
    }
    joined += cur;
  }
  const collapsed = joined.replace(FULL_TOKEN_OR_DSN, '[redacted]').replace(/\s+/g, ' ').trim();
  if (collapsed.length <= INTERNAL_READ_PROXY_SQL_PREVIEW_MAX_CHARS) return collapsed;

  const rels = extractReferencedRelations(tokens);
  const boundedRelSuffix = formatRelationSuffix(rels);
  const bodyBudget = INTERNAL_READ_PROXY_SQL_PREVIEW_MAX_CHARS - boundedRelSuffix.length;
  const keepHead = Math.floor((bodyBudget - 5) / 2);
  const keepTail = bodyBudget - 5 - keepHead;
  return `${collapsed.slice(0, keepHead)} ... ${collapsed.slice(-keepTail)}${boundedRelSuffix}`;
}

/**
 * Produces a deterministic, shape-only SQL preview capped at
 * `INTERNAL_READ_PROXY_SQL_PREVIEW_MAX_CHARS` characters for audit logs.
 * - Returns `[redacted credential in sql]` without lexing or echoing SQL when the input contains a
 *   credential prefix or matches the Authorization-header pattern.
 * - Strips comments and preserves only the allowlisted SQL keywords, parameters, and punctuation
 *   verbatim; every other word, quoted identifier, and string/dollar-quoted/number literal becomes
 *   `?`, so sensitive text can never reach the preview.
 * - When the preview is truncated, keeps a bounded head and tail around ` ... ` and appends only
 *   ` [tables: N]` with the referenced relation count; relation names are never emitted.
 */
export function redactSqlPreview(sql: string): string {
  if (hasCredentialPrefix(sql) || INTERNAL_READ_PROXY_AUTH_HEADER_PATTERN.test(sql)) {
    // Never lex or echo any identifier from credential-bearing SQL (a hyphenless bearer token or
    // pasted Authorization header is itself lexable as identifiers); execution is already rejected.
    return '[redacted credential in sql]';
  }
  const lexed = lexPostgresSql(sql);
  if (!lexed.ok) {
    return '[unparseable sql]';
  }
  return formatRedactedPreviewFromTokens(lexed.tokens);
}

/**
 * Produces both the normalized single-statement policy result and the redacted audit preview
 * from a single tokenization pass (`lexPostgresSql`), preserving exact suppression and error
 * precedence of `normalizeSingleStatementSql` and `redactSqlPreview`.
 */
export function analyzeSingleStatementSql(rawSql: string): AnalyzedSql {
  const hasRawCred = hasCredentialPrefix(rawSql);
  const hasAuthHeader = !hasRawCred && INTERNAL_READ_PROXY_AUTH_HEADER_PATTERN.test(rawSql);
  const trimmed = rawSql.trim();
  if (trimmed.length === 0) {
    return {
      normalized: { ok: false, message: 'SQL statement must not be empty' },
      preview: '',
    };
  }
  if (hasRawCred) {
    return {
      normalized: {
        ok: false,
        message: 'Credential prefixes (kilo_irp_ / postgres://) are not allowed in SQL',
      },
      preview: '[redacted credential in sql]',
    };
  }
  const lexed = lexPostgresSql(trimmed);
  if (!lexed.ok) {
    return {
      normalized: lexed,
      preview: hasAuthHeader ? '[redacted credential in sql]' : '[unparseable sql]',
    };
  }
  return {
    normalized: normalizeLexedTokens(trimmed, lexed.tokens),
    preview: hasAuthHeader
      ? '[redacted credential in sql]'
      : formatRedactedPreviewFromTokens(lexed.tokens),
  };
}
