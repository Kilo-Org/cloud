function sqlLiteral(value: unknown): string {
  if (value === null) return 'NULL';
  if (typeof value === 'boolean') return value ? '1' : '0';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('Cannot bind a non-finite D1 parameter');
    return String(value);
  }
  if (typeof value === 'string') return `'${value.replaceAll("'", "''")}'`;
  throw new Error(`Unsupported D1 bound parameter type: ${typeof value}`);
}

/**
 * Replaces positional D1 placeholders with SQL literals. Bare `?` placeholders
 * follow SQLite's indexing rule: one above the highest index seen so far.
 */
export function interpolateParams(sql: string, params: readonly unknown[]): string {
  let out = '';
  let maxIndex = 0;
  for (let index = 0; index < sql.length; index += 1) {
    const char = sql[index];
    if (char === "'" || char === '"' || char === '`') {
      const quote = char;
      out += char;
      index += 1;
      while (index < sql.length) {
        const current = sql[index];
        out += current;
        if (current === quote) {
          if (sql[index + 1] === quote) {
            out += sql[index + 1];
            index += 2;
            continue;
          }
          break;
        }
        index += 1;
      }
      continue;
    }
    if (char === '[') {
      const close = sql.indexOf(']', index + 1);
      const end = close === -1 ? sql.length : close + 1;
      out += sql.slice(index, end);
      index = end - 1;
      continue;
    }
    if (char === '-' && sql[index + 1] === '-') {
      const newline = sql.indexOf('\n', index);
      const end = newline === -1 ? sql.length : newline;
      out += sql.slice(index, end);
      index = end - 1;
      continue;
    }
    if (char === '/' && sql[index + 1] === '*') {
      const close = sql.indexOf('*/', index + 2);
      const end = close === -1 ? sql.length : close + 2;
      out += sql.slice(index, end);
      index = end - 1;
      continue;
    }
    if (char === '?') {
      let digitsEnd = index + 1;
      while (digitsEnd < sql.length && /[0-9]/.test(sql[digitsEnd])) digitsEnd += 1;
      const position =
        digitsEnd > index + 1 ? Number(sql.slice(index + 1, digitsEnd)) : maxIndex + 1;
      if (position < 1 || position > params.length) {
        throw new Error(`D1 statement placeholder ?${position} has no bound value`);
      }
      if (position > maxIndex) maxIndex = position;
      out += sqlLiteral(params[position - 1]);
      index = digitsEnd - 1;
      continue;
    }
    out += char;
  }
  if (maxIndex !== params.length) {
    throw new Error('D1 statement has more bound values than placeholders');
  }
  return out;
}

function skipSqlTrivia(sql: string, start: number): number {
  let index = start;
  while (index < sql.length) {
    const char = sql[index];
    if (/\s/.test(char)) {
      index += 1;
      continue;
    }
    if (char === '-' && sql[index + 1] === '-') {
      const newline = sql.indexOf('\n', index);
      index = newline === -1 ? sql.length : newline + 1;
      continue;
    }
    if (char === '/' && sql[index + 1] === '*') {
      const close = sql.indexOf('*/', index + 2);
      index = close === -1 ? sql.length : close + 2;
      continue;
    }
    break;
  }
  return index;
}

function skipQuotedSql(sql: string, start: number, quote: string): number {
  let index = start + 1;
  while (index < sql.length) {
    if (sql[index] === quote) {
      if (sql[index + 1] === quote) {
        index += 2;
        continue;
      }
      return index + 1;
    }
    index += 1;
  }
  return sql.length;
}

export function assertReadOnlySql(sql: string): void {
  let index = 0;
  let depth = 0;
  let firstWord: string | null = null;
  let sawWith = false;
  let sawAs = false;
  let expectMainOrComma = false;
  let mainKeywordChecked = false;
  while (index < sql.length) {
    const char = sql[index];
    if (/\s/.test(char)) {
      index += 1;
      continue;
    }
    if (char === '-' && sql[index + 1] === '-') {
      const newline = sql.indexOf('\n', index);
      index = newline === -1 ? sql.length : newline;
      continue;
    }
    if (char === '/' && sql[index + 1] === '*') {
      const close = sql.indexOf('*/', index + 2);
      index = close === -1 ? sql.length : close + 2;
      continue;
    }
    if (char === "'" || char === '"' || char === '`') {
      index = skipQuotedSql(sql, index, char);
      continue;
    }
    if (char === '[') {
      const close = sql.indexOf(']', index + 1);
      index = close === -1 ? sql.length : close + 1;
      continue;
    }
    if (/[A-Za-z_]/.test(char)) {
      let end = index + 1;
      while (end < sql.length && /[A-Za-z0-9_$]/.test(sql[end])) end += 1;
      const word = sql.slice(index, end).toUpperCase();
      if (firstWord === null) {
        firstWord = word;
        if (word !== 'SELECT' && word !== 'WITH') {
          throw new Error(`Read-only D1 shim rejected non-SELECT statement: ${word}`);
        }
        sawWith = word === 'WITH';
      } else if (sawWith && !mainKeywordChecked && depth === 0) {
        if (expectMainOrComma) {
          if (word !== 'SELECT') {
            throw new Error(`Read-only D1 shim rejected non-SELECT statement: ${word}`);
          }
          mainKeywordChecked = true;
          expectMainOrComma = false;
        } else if (word === 'AS') {
          sawAs = true;
        }
      }
      index = end;
      continue;
    }
    if (char === '(') {
      depth += 1;
      index += 1;
      continue;
    }
    if (char === ')') {
      depth = Math.max(0, depth - 1);
      if (depth === 0 && sawWith && sawAs && !mainKeywordChecked) {
        expectMainOrComma = true;
        sawAs = false;
      }
      index += 1;
      continue;
    }
    if (char === ',' && sawWith && !mainKeywordChecked && depth === 0 && expectMainOrComma) {
      expectMainOrComma = false;
      index += 1;
      continue;
    }
    if (char === ';' && depth === 0) {
      if (skipSqlTrivia(sql, index + 1) < sql.length) {
        throw new Error('Read-only D1 shim rejected multiple statements');
      }
      index += 1;
      continue;
    }
    index += 1;
  }
  if (firstWord === null) throw new Error('D1 statement is empty');
  if (sawWith && !mainKeywordChecked) {
    throw new Error('Read-only D1 shim rejected non-SELECT WITH statement');
  }
}
