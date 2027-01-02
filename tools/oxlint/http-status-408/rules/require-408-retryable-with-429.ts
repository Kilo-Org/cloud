import { defineRule } from '@oxlint/plugins';
import type { ESTree, SourceCode } from '@oxlint/plugins';

type ComparisonKind = 'upperBound' | 'exclude429' | 'exclude408';

type RetryComparisonKind =
  | 'retryUpperBound'
  | 'include429'
  | 'include408'
  | 'exclude429'
  | 'exclude408';

type StatusComparison = {
  readonly operandKey: string;
  readonly kind: ComparisonKind;
};

type RetryComparison = {
  readonly operandKey: string;
  readonly kind: RetryComparisonKind;
};

type OperandFlags = Record<ComparisonKind, boolean>;

type RetryOperandFlags = Record<RetryComparisonKind, boolean>;

const STATUS_OPERAND_NAMES = new Set(['status', 'statuscode', 'httpstatus']);
const UPPER_BOUND_OPERATORS = new Set(['<', '<=', '>', '>=']);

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
        current = (current as { readonly expression: ESTree.Expression }).expression;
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
  if (member.property.type === 'Literal' && typeof member.property.value === 'string') {
    return member.property.value;
  }
  if (
    member.property.type === 'TemplateLiteral' &&
    member.property.expressions.length === 0 &&
    member.property.quasis.length === 1
  ) {
    const quasi = member.property.quasis[0];
    if (quasi === undefined) return null;
    return quasi.value.cooked ?? quasi.value.raw;
  }
  return null;
}

function isStatusPropertyName(name: string): boolean {
  const lower = name.toLowerCase();
  return STATUS_OPERAND_NAMES.has(lower) || lower.endsWith('status');
}

function isStatusOperand(expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  if (target.type === 'Identifier') return isStatusPropertyName(target.name);
  if (target.type === 'MemberExpression') {
    const property = memberPropertyName(target);
    return property !== null && isStatusPropertyName(property);
  }
  return false;
}

function statusOperandKey(sourceCode: SourceCode, expression: ESTree.Expression): string | null {
  if (!isStatusOperand(expression)) return null;
  const target = unwrap(expression);
  if (target.type === 'MemberExpression') {
    const property = memberPropertyName(target);
    if (property === null) return null;
    const object = unwrap(target.object as ESTree.Expression);
    return `${sourceCode.getText(object)}.${property}`;
  }
  return sourceCode.getText(target);
}

function numberLiteralValue(expression: ESTree.Expression): number | null {
  const target = unwrap(expression);
  return target.type === 'Literal' && typeof target.value === 'number' ? target.value : null;
}

function statusKeyForLiteral(
  sourceCode: SourceCode,
  left: ESTree.Expression,
  right: ESTree.Expression,
  literal: number
): string | null {
  if (numberLiteralValue(right) === literal) {
    return statusOperandKey(sourceCode, left);
  }
  if (numberLiteralValue(left) === literal) {
    return statusOperandKey(sourceCode, right);
  }
  return null;
}

function upperBoundStatusKey(
  sourceCode: SourceCode,
  binary: ESTree.BinaryExpression
): string | null {
  const left = unwrap(binary.left as ESTree.Expression);
  const right = unwrap(binary.right as ESTree.Expression);
  if (binary.operator === '<' && numberLiteralValue(right) === 500) {
    return statusOperandKey(sourceCode, left);
  }
  if (binary.operator === '<=' && numberLiteralValue(right) === 499) {
    return statusOperandKey(sourceCode, left);
  }
  if (binary.operator === '>' && numberLiteralValue(left) === 500) {
    return statusOperandKey(sourceCode, right);
  }
  if (binary.operator === '>=' && numberLiteralValue(left) === 499) {
    return statusOperandKey(sourceCode, right);
  }
  return null;
}

function matchComparison(
  sourceCode: SourceCode,
  expression: ESTree.Expression
): StatusComparison | null {
  const target = unwrap(expression);
  if (target.type === 'BinaryExpression') {
    if (UPPER_BOUND_OPERATORS.has(target.operator)) {
      const operandKey = upperBoundStatusKey(sourceCode, target);
      return operandKey === null ? null : { operandKey, kind: 'upperBound' };
    }
    if (target.operator === '!==' || target.operator === '!=') {
      const left = target.left as ESTree.Expression;
      const right = target.right as ESTree.Expression;
      const excluded429 = statusKeyForLiteral(sourceCode, left, right, 429);
      if (excluded429 !== null) return { operandKey: excluded429, kind: 'exclude429' };
      const excluded408 = statusKeyForLiteral(sourceCode, left, right, 408);
      if (excluded408 !== null) return { operandKey: excluded408, kind: 'exclude408' };
    }
    return null;
  }
  if (target.type === 'UnaryExpression' && target.operator === '!') {
    const argument = unwrap(target.argument as ESTree.Expression);
    if (
      argument.type !== 'BinaryExpression' ||
      (argument.operator !== '===' && argument.operator !== '==')
    ) {
      return null;
    }
    const left = argument.left as ESTree.Expression;
    const right = argument.right as ESTree.Expression;
    const negated429 = statusKeyForLiteral(sourceCode, left, right, 429);
    if (negated429 !== null) return { operandKey: negated429, kind: 'exclude429' };
    const negated408 = statusKeyForLiteral(sourceCode, left, right, 408);
    if (negated408 !== null) return { operandKey: negated408, kind: 'exclude408' };
  }
  return null;
}

function retryUpperBoundStatusKey(
  sourceCode: SourceCode,
  binary: ESTree.BinaryExpression
): string | null {
  const left = unwrap(binary.left as ESTree.Expression);
  const right = unwrap(binary.right as ESTree.Expression);
  if (binary.operator === '>=' && numberLiteralValue(right) === 500) {
    return statusOperandKey(sourceCode, left);
  }
  if (binary.operator === '>' && numberLiteralValue(right) === 499) {
    return statusOperandKey(sourceCode, left);
  }
  if (binary.operator === '<=' && numberLiteralValue(left) === 500) {
    return statusOperandKey(sourceCode, right);
  }
  if (binary.operator === '<' && numberLiteralValue(left) === 499) {
    return statusOperandKey(sourceCode, right);
  }
  return null;
}

function matchRetryComparison(
  sourceCode: SourceCode,
  expression: ESTree.Expression
): RetryComparison | null {
  const target = unwrap(expression);
  if (target.type === 'UnaryExpression' && target.operator === '!') {
    const argument = unwrap(target.argument as ESTree.Expression);
    if (argument.type !== 'BinaryExpression') return null;
    const left = argument.left as ESTree.Expression;
    const right = argument.right as ESTree.Expression;
    if (argument.operator === '===' || argument.operator === '==') {
      const excluded429 = statusKeyForLiteral(sourceCode, left, right, 429);
      if (excluded429 !== null) return { operandKey: excluded429, kind: 'exclude429' };
      const excluded408 = statusKeyForLiteral(sourceCode, left, right, 408);
      if (excluded408 !== null) return { operandKey: excluded408, kind: 'exclude408' };
      return null;
    }
    if (argument.operator === '!==' || argument.operator === '!=') {
      const included429 = statusKeyForLiteral(sourceCode, left, right, 429);
      if (included429 !== null) return { operandKey: included429, kind: 'include429' };
      const included408 = statusKeyForLiteral(sourceCode, left, right, 408);
      if (included408 !== null) return { operandKey: included408, kind: 'include408' };
    }
    return null;
  }
  if (target.type !== 'BinaryExpression') return null;
  if (target.operator === '===' || target.operator === '==') {
    const left = target.left as ESTree.Expression;
    const right = target.right as ESTree.Expression;
    const included429 = statusKeyForLiteral(sourceCode, left, right, 429);
    if (included429 !== null) return { operandKey: included429, kind: 'include429' };
    const included408 = statusKeyForLiteral(sourceCode, left, right, 408);
    if (included408 !== null) return { operandKey: included408, kind: 'include408' };
    return null;
  }
  if (target.operator === '!==' || target.operator === '!=') {
    const left = target.left as ESTree.Expression;
    const right = target.right as ESTree.Expression;
    const excluded429 = statusKeyForLiteral(sourceCode, left, right, 429);
    if (excluded429 !== null) return { operandKey: excluded429, kind: 'exclude429' };
    const excluded408 = statusKeyForLiteral(sourceCode, left, right, 408);
    if (excluded408 !== null) return { operandKey: excluded408, kind: 'exclude408' };
    return null;
  }
  if (
    target.operator === '>=' ||
    target.operator === '>' ||
    target.operator === '<=' ||
    target.operator === '<'
  ) {
    const operandKey = retryUpperBoundStatusKey(sourceCode, target);
    return operandKey === null ? null : { operandKey, kind: 'retryUpperBound' };
  }
  return null;
}

function isTransparentWrapper(parent: ESTree.Node, child: ESTree.Node): boolean {
  switch (parent.type) {
    case 'ParenthesizedExpression':
    case 'ChainExpression':
    case 'TSAsExpression':
    case 'TSTypeAssertion':
    case 'TSNonNullExpression':
    case 'TSSatisfiesExpression':
      return (parent as { readonly expression?: ESTree.Node }).expression === child;
    default:
      return false;
  }
}

function isNestedInOuterConjunction(node: ESTree.LogicalExpression): boolean {
  let current: ESTree.Node = node;
  let parent = node.parent;
  for (;;) {
    if (parent === undefined || parent === null) return false;
    if (parent.type === 'LogicalExpression') {
      return parent.operator === '&&';
    }
    if (!isTransparentWrapper(parent, current)) return false;
    current = parent;
    parent = parent.parent;
  }
}

function isNestedInOuterDisjunction(node: ESTree.LogicalExpression): boolean {
  let current: ESTree.Node = node;
  let parent = node.parent;
  for (;;) {
    if (parent === undefined || parent === null) return false;
    if (parent.type === 'LogicalExpression') {
      return parent.operator === '||';
    }
    if (!isTransparentWrapper(parent, current)) return false;
    current = parent;
    parent = parent.parent;
  }
}

function collectConjuncts(expression: ESTree.Expression, out: ESTree.Expression[]): void {
  const target = unwrap(expression);
  if (target.type === 'LogicalExpression' && target.operator === '&&') {
    collectConjuncts(target.left as ESTree.Expression, out);
    collectConjuncts(target.right as ESTree.Expression, out);
    return;
  }
  out.push(target);
}

function collectDisjuncts(expression: ESTree.Expression, out: ESTree.Expression[]): void {
  const target = unwrap(expression);
  if (target.type === 'LogicalExpression' && target.operator === '||') {
    collectDisjuncts(target.left as ESTree.Expression, out);
    collectDisjuncts(target.right as ESTree.Expression, out);
    return;
  }
  out.push(target);
}

/**
 * Require HTTP status classifiers that treat 4xx responses as permanent while
 * excluding 429 (Too Many Requests) to also exclude 408 (Request Timeout), and
 * require disjunctive retryable classifiers that retry 429 and 5xx responses
 * to also retry 408.
 */
export const require408RetryableWith429Rule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require HTTP status classifiers that exclude 429 from permanent 4xx failures or retry 429 and 5xx failures to also handle 408 (Request Timeout).',
    },
    messages: {
      require408RetryableWith429:
        'HTTP status classifiers that exclude 429 from permanent 4xx failures or retry 429 and 5xx failures must also handle 408 (Request Timeout).',
    },
  },
  createOnce(context) {
    return {
      LogicalExpression(node) {
        if (node.operator === '&&') {
          if (isNestedInOuterConjunction(node)) return;
          const conjuncts: ESTree.Expression[] = [];
          collectConjuncts(node as ESTree.Expression, conjuncts);
          const flagsByOperand = new Map<string, OperandFlags>();
          for (const conjunct of conjuncts) {
            const comparison = matchComparison(context.sourceCode, conjunct);
            if (comparison === null) continue;
            let flags = flagsByOperand.get(comparison.operandKey);
            if (flags === undefined) {
              flags = { upperBound: false, exclude429: false, exclude408: false };
              flagsByOperand.set(comparison.operandKey, flags);
            }
            flags[comparison.kind] = true;
          }
          for (const flags of flagsByOperand.values()) {
            if (flags.upperBound && flags.exclude429 && !flags.exclude408) {
              context.report({ node, messageId: 'require408RetryableWith429' });
              return;
            }
          }
          return;
        }
        if (node.operator !== '||') return;
        if (isNestedInOuterDisjunction(node)) return;
        const disjuncts: ESTree.Expression[] = [];
        collectDisjuncts(node as ESTree.Expression, disjuncts);
        const retryFlagsByOperand = new Map<string, RetryOperandFlags>();
        for (const disjunct of disjuncts) {
          const comparison = matchRetryComparison(context.sourceCode, disjunct);
          if (comparison === null) continue;
          let flags = retryFlagsByOperand.get(comparison.operandKey);
          if (flags === undefined) {
            flags = {
              retryUpperBound: false,
              include429: false,
              include408: false,
              exclude429: false,
              exclude408: false,
            };
            retryFlagsByOperand.set(comparison.operandKey, flags);
          }
          flags[comparison.kind] = true;
        }
        for (const flags of retryFlagsByOperand.values()) {
          const misses408Retry = flags.include429 || flags.exclude408;
          if (flags.retryUpperBound && misses408Retry && !flags.include408 && !flags.exclude429) {
            context.report({ node, messageId: 'require408RetryableWith429' });
            return;
          }
        }
      },
    };
  },
});
