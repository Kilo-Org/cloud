import { defineRule } from '@oxlint/plugins';
import type { ESTree } from '@oxlint/plugins';

type StatusKey = string;

type Exclusion = {
  readonly statusKey: StatusKey;
  readonly code: 408 | 429;
};

type Comparison = {
  readonly key: StatusKey;
  readonly value: number;
  readonly operator: string;
};

const FLIPPED_OPERATORS: Readonly<Record<string, string>> = {
  '<': '>',
  '<=': '>=',
  '>': '<',
  '>=': '<=',
  '===': '===',
  '==': '==',
  '!==': '!==',
  '!=': '!=',
};

function unwrap(expression: ESTree.Expression): ESTree.Expression {
  let current = expression;
  for (;;) {
    switch (current.type) {
      case 'ParenthesizedExpression':
      case 'ChainExpression':
        current = current.expression;
        continue;
      case 'TSAsExpression':
      case 'TSTypeAssertion':
      case 'TSNonNullExpression':
      case 'TSSatisfiesExpression':
        current = (current as { expression: ESTree.Expression }).expression;
        continue;
      default:
        return current;
    }
  }
}

function memberPropertyName(member: ESTree.MemberExpression): string | null {
  if (!member.computed) {
    return member.property.type === 'Identifier' ? member.property.name : null;
  }
  return member.property.type === 'Literal' && typeof member.property.value === 'string'
    ? member.property.value
    : null;
}

/** Produces a structural key for simple status expressions, ignoring parentheses and assertions. */
function expressionKey(expression: ESTree.Expression): StatusKey | null {
  const target = unwrap(expression);
  switch (target.type) {
    case 'Identifier':
      return `id:${target.name}`;
    case 'ThisExpression':
      return 'this';
    case 'MemberExpression': {
      const property = memberPropertyName(target);
      if (property === null) return null;
      const objectKey = expressionKey(target.object as ESTree.Expression);
      return objectKey === null ? null : `${objectKey}.${property}`;
    }
    default:
      return null;
  }
}

function numberLiteral(expression: ESTree.Expression): number | null {
  const target = unwrap(expression);
  return target.type === 'Literal' && typeof target.value === 'number' ? target.value : null;
}

/**
 * Normalizes a comparison to `status <operator> literal`, flipping the operator when the
 * numeric literal is on the left. Returns null unless exactly one side is a simple status
 * expression and the other is a number literal.
 */
function comparisonOf(expression: ESTree.Expression): Comparison | null {
  const target = unwrap(expression);
  if (target.type !== 'BinaryExpression') return null;
  const operator = target.operator as string;
  if (!(operator in FLIPPED_OPERATORS)) return null;
  const left = target.left as ESTree.Expression;
  const right = target.right as ESTree.Expression;
  const leftNumber = numberLiteral(left);
  const rightNumber = numberLiteral(right);
  if ((leftNumber === null) === (rightNumber === null)) return null;
  const key = expressionKey(leftNumber !== null ? right : left);
  if (key === null) return null;
  if (leftNumber !== null) {
    return { key, value: leftNumber, operator: FLIPPED_OPERATORS[operator] ?? operator };
  }
  return { key, value: rightNumber as number, operator };
}

function equalityCode(expression: ESTree.Expression): { key: StatusKey; value: number } | null {
  const comparison = comparisonOf(expression);
  if (comparison === null) return null;
  if (comparison.operator !== '===' && comparison.operator !== '==') return null;
  return { key: comparison.key, value: comparison.value };
}

function flattenOperator(
  expression: ESTree.Expression,
  operator: '&&' | '||',
  operands: ESTree.Expression[]
): void {
  const target = unwrap(expression);
  if (target.type === 'LogicalExpression' && target.operator === operator) {
    flattenOperator(target.left as ESTree.Expression, operator, operands);
    flattenOperator(target.right as ESTree.Expression, operator, operands);
    return;
  }
  operands.push(expression);
}

function negatedExclusions(argument: ESTree.Expression): Exclusion[] {
  const target = unwrap(argument);
  const single = equalityCode(target);
  if (single !== null) {
    if (single.value === 408 || single.value === 429) {
      return [{ statusKey: single.key, code: single.value }];
    }
    return [];
  }
  if (target.type === 'LogicalExpression' && target.operator === '||') {
    const parts: ESTree.Expression[] = [];
    flattenOperator(target, '||', parts);
    const exclusions: Exclusion[] = [];
    let key: StatusKey | null = null;
    for (const part of parts) {
      const equality = equalityCode(part);
      if (equality === null) return [];
      if (key === null) key = equality.key;
      else if (key !== equality.key) return [];
      if (equality.value === 408 || equality.value === 429) {
        exclusions.push({ statusKey: equality.key, code: equality.value });
      }
    }
    return exclusions;
  }
  return [];
}

function exclusionsOf(expression: ESTree.Expression): Exclusion[] {
  const target = unwrap(expression);
  if (target.type === 'UnaryExpression' && target.operator === '!') {
    return negatedExclusions(target.argument as ESTree.Expression);
  }
  const comparison = comparisonOf(target);
  if (comparison === null) return [];
  if (comparison.operator !== '!==' && comparison.operator !== '!=') return [];
  if (comparison.value !== 408 && comparison.value !== 429) return [];
  return [{ statusKey: comparison.key, code: comparison.value }];
}

function boundedStatusKey(expression: ESTree.Expression): StatusKey | null {
  const comparison = comparisonOf(expression);
  if (comparison === null) return null;
  if (comparison.operator === '<' && comparison.value <= 500) return comparison.key;
  if (comparison.operator === '<=' && comparison.value <= 499) return comparison.key;
  return null;
}

function isTopLevelAndChain(node: ESTree.Node): boolean {
  let current = node;
  for (;;) {
    const parent = current.parent;
    if (parent === undefined || parent === null) return true;
    switch (parent.type) {
      case 'ParenthesizedExpression':
      case 'TSAsExpression':
      case 'TSTypeAssertion':
      case 'TSNonNullExpression':
      case 'TSSatisfiesExpression':
        current = parent;
        continue;
      case 'LogicalExpression':
        return parent.operator !== '&&';
      default:
        return true;
    }
  }
}

/**
 * Require conjunctions that bound an HTTP status expression below 500 and exclude 429 to
 * also exclude 408 Request Timeout, so transient upstream timeouts are treated as
 * retryable alongside rate limits.
 */
export const require408With429ExclusionRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require HTTP status classifiers that bound a status below 500 and exclude 429 to also exclude 408 Request Timeout.',
    },
    messages: {
      require408With429Exclusion:
        'This 4xx classifier excludes 429 but not 408; also exclude 408 Request Timeout (for example `status !== 408` or `!(status === 408 || status === 429)`) so transient timeouts are retryable.',
    },
  },
  createOnce(context) {
    return {
      LogicalExpression(node) {
        if (node.operator !== '&&') return;
        if (!isTopLevelAndChain(node)) return;
        const operands: ESTree.Expression[] = [];
        flattenOperator(node as unknown as ESTree.Expression, '&&', operands);
        const bounded = new Set<StatusKey>();
        const excluded429 = new Set<StatusKey>();
        const excluded408 = new Set<StatusKey>();
        for (const operand of operands) {
          const boundKey = boundedStatusKey(operand);
          if (boundKey !== null) bounded.add(boundKey);
          for (const exclusion of exclusionsOf(operand)) {
            if (exclusion.code === 429) excluded429.add(exclusion.statusKey);
            else excluded408.add(exclusion.statusKey);
          }
        }
        for (const key of bounded) {
          if (excluded429.has(key) && !excluded408.has(key)) {
            context.report({ node, messageId: 'require408With429Exclusion' });
            return;
          }
        }
      },
    };
  },
});
