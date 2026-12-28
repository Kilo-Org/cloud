import { describe, expect, it } from '@jest/globals';
import { isBlockedAccount } from '@kilocode/app-shared/auth';
import { alias, PgDialect } from 'drizzle-orm/pg-core';

import { unblockedAccountSql } from './account-blocked';
import { kilocode_users } from './schema';

const dialect = new PgDialect();

const BLOCKED_AT = '"kilocode_users"."blocked_at"';
const BLOCKED_REASON = '"kilocode_users"."blocked_reason"';

type Row = { blocked_at: string | null; blocked_reason: string | null };

const ATOMIC = /^(.+?) (is null|=\s*'(.*)')$/i;

function splitTopLevel(expression: string, operator: ' and ' | ' or '): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < expression.length; index++) {
    const char = expression[index];
    if (char === '(') depth++;
    else if (char === ')') depth--;
    else if (
      depth === 0 &&
      expression.slice(index, index + operator.length).toLowerCase() === operator &&
      !insideQuotes(expression, index)
    ) {
      parts.push(expression.slice(start, index));
      start = index + operator.length;
      index += operator.length - 1;
    }
  }
  parts.push(expression.slice(start));
  return parts;
}

function insideQuotes(expression: string, index: number): boolean {
  let quotes = 0;
  for (let cursor = 0; cursor < index; cursor++) {
    if (expression[cursor] === "'") quotes++;
  }
  return quotes % 2 === 1;
}

function stripOuterParens(expression: string): string {
  const trimmed = expression.trim();
  if (!trimmed.startsWith('(') || !trimmed.endsWith(')')) return trimmed;
  let depth = 0;
  for (let index = 0; index < trimmed.length; index++) {
    if (trimmed[index] === '(') depth++;
    else if (trimmed[index] === ')') depth--;
    if (depth === 0 && index < trimmed.length - 1) return trimmed;
  }
  return trimmed.slice(1, -1);
}

/** Evaluates the compiled predicate for one row. */
function evaluate(sqlText: string, row: Row): boolean {
  const expression = stripOuterParens(sqlText);
  const disjunctions = splitTopLevel(expression, ' or ');
  if (disjunctions.length > 1) {
    return disjunctions.some(part => evaluate(part, row) === true);
  }
  const conjunctions = splitTopLevel(expression, ' and ');
  if (conjunctions.length > 1) {
    return conjunctions.every(part => evaluate(part, row) === true);
  }
  const atomic = ATOMIC.exec(expression.trim());
  if (!atomic) throw new Error(`Unsupported SQL predicate atom: ${expression}`);
  const [, target, operation, literal] = atomic;
  const column = target.trim();
  let value: string | null;
  if (column === BLOCKED_AT) value = row.blocked_at;
  else if (column === BLOCKED_REASON) value = row.blocked_reason;
  else throw new Error(`Unsupported SQL predicate column: ${column}`);
  if (operation.toLowerCase() === 'is null') return value === null;
  return value === literal;
}

describe('unblockedAccountSql', () => {
  it('emits outer-parenthesized lowercase SQL with no bind parameters', () => {
    const query = dialect.sqlToQuery(unblockedAccountSql());
    expect(query.sql).toBe(
      '("kilocode_users"."blocked_at" is null and ("kilocode_users"."blocked_reason" is null or "kilocode_users"."blocked_reason" = \'\'))'
    );
    expect(query.params).toEqual([]);
  });

  it('reads blocked columns from an aliased users relation', () => {
    const aliased = alias(kilocode_users, 'account');
    const query = dialect.sqlToQuery(unblockedAccountSql(aliased));
    expect(query.sql).toBe(
      '("account"."blocked_at" is null and ("account"."blocked_reason" is null or "account"."blocked_reason" = \'\'))'
    );
    expect(query.params).toEqual([]);
  });

  it('matches isBlockedAccount for null, empty, and non-empty blocked_reason values', () => {
    const rows: Row[] = [
      { blocked_at: null, blocked_reason: null },
      { blocked_at: null, blocked_reason: '' },
      { blocked_at: null, blocked_reason: 'abuse' },
      { blocked_at: '2026-01-01T00:00:00.000Z', blocked_reason: null },
      { blocked_at: '2026-01-01T00:00:00.000Z', blocked_reason: '' },
      { blocked_at: '2026-01-01T00:00:00.000Z', blocked_reason: 'abuse' },
    ];
    const { sql: predicate } = dialect.sqlToQuery(unblockedAccountSql());
    for (const row of rows) {
      expect(evaluate(predicate, row)).toBe(!isBlockedAccount(row));
    }
    expect(evaluate(predicate, { blocked_at: null, blocked_reason: '' })).toBe(true);
  });
});
