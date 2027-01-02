const ATOMIC = /^(.+?) (is null|=\s*'(.*)'|=\s*(true|false))$/i;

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

/** Evaluates a compiled SQL predicate against a row. */
export function evaluateSqlPredicate(
  sqlText: string,
  columns: Readonly<Record<string, string | boolean | null>>
): boolean {
  const expression = stripOuterParens(sqlText);
  const disjunctions = splitTopLevel(expression, ' or ');
  if (disjunctions.length > 1) {
    return disjunctions.some(part => evaluateSqlPredicate(part, columns) === true);
  }
  const conjunctions = splitTopLevel(expression, ' and ');
  if (conjunctions.length > 1) {
    return conjunctions.every(part => evaluateSqlPredicate(part, columns) === true);
  }
  const atomic = ATOMIC.exec(expression.trim());
  if (!atomic) throw new Error(`Unsupported SQL predicate atom: ${expression}`);
  const [, target, operation, quoted, boolean] = atomic;
  const column = target.trim();
  if (!Object.hasOwn(columns, column)) {
    throw new Error(`Unsupported SQL predicate column: ${column}`);
  }
  const value = columns[column] ?? null;
  if (operation.toLowerCase() === 'is null') return value === null;
  if (quoted !== undefined) return value === quoted;
  return value === (boolean?.toLowerCase() === 'true');
}
