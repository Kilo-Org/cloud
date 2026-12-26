import { defineRule } from '@oxlint/plugins';
import type { ESTree, SourceCode } from '@oxlint/plugins';

type ComparisonKind = 'upper-bound' | 'exclude' | 'equal';

type Comparison = {
  readonly kind: ComparisonKind;
  readonly subject: string;
  readonly value: number;
  readonly binary: ESTree.BinaryExpression;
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
        current = (current as { readonly expression: ESTree.Expression }).expression;
        continue;
      default:
        return current;
    }
  }
}

function isTransparentWrapper(node: ESTree.Node): boolean {
  switch (node.type) {
    case 'ParenthesizedExpression':
    case 'ChainExpression':
    case 'TSAsExpression':
    case 'TSTypeAssertion':
    case 'TSNonNullExpression':
    case 'TSSatisfiesExpression':
      return true;
    default:
      return false;
  }
}

function numericLiteral(expression: ESTree.Expression): number | null {
  const target = unwrap(expression);
  if (target.type !== 'Literal' || typeof target.value !== 'number') return null;
  return Number.isInteger(target.value) ? target.value : null;
}

function subjectText(sourceCode: SourceCode, expression: ESTree.Expression): string {
  return sourceCode.getText(unwrap(expression));
}

function parseComparison(sourceCode: SourceCode, expression: ESTree.Expression): Comparison | null {
  const target = unwrap(expression);
  if (target.type !== 'BinaryExpression') return null;
  const { operator } = target;
  const left = target.left as ESTree.Expression;
  const right = target.right as ESTree.Expression;

  if (operator === '!==' || operator === '!=' || operator === '===' || operator === '==') {
    const kind: ComparisonKind = operator === '!==' || operator === '!=' ? 'exclude' : 'equal';
    const rightNumber = numericLiteral(right);
    if (rightNumber !== null) {
      return { kind, subject: subjectText(sourceCode, left), value: rightNumber, binary: target };
    }
    const leftNumber = numericLiteral(left);
    if (leftNumber !== null) {
      return { kind, subject: subjectText(sourceCode, right), value: leftNumber, binary: target };
    }
    return null;
  }

  if (operator === '<' || operator === '<=' || operator === '>' || operator === '>=') {
    const rightNumber = numericLiteral(right);
    if (rightNumber !== null) {
      const isUpperBound =
        (operator === '<' && rightNumber === 500) || (operator === '<=' && rightNumber === 499);
      return isUpperBound
        ? {
            kind: 'upper-bound',
            subject: subjectText(sourceCode, left),
            value: rightNumber,
            binary: target,
          }
        : null;
    }
    const leftNumber = numericLiteral(left);
    if (leftNumber !== null) {
      const isUpperBound =
        (operator === '>' && leftNumber === 500) || (operator === '>=' && leftNumber === 499);
      return isUpperBound
        ? {
            kind: 'upper-bound',
            subject: subjectText(sourceCode, right),
            value: leftNumber,
            binary: target,
          }
        : null;
    }
  }

  return null;
}

function collectChainOperands(expression: ESTree.Expression, operands: ESTree.Expression[]): void {
  const target = unwrap(expression);
  if (target.type === 'LogicalExpression' && target.operator === '&&') {
    collectChainOperands(target.left as ESTree.Expression, operands);
    collectChainOperands(target.right as ESTree.Expression, operands);
    return;
  }
  operands.push(expression);
}

function isNestedAndChain(node: ESTree.Node): boolean {
  let current: ESTree.Node = node;
  for (;;) {
    const parent = current.parent;
    if (parent === undefined || parent === null) return false;
    if (isTransparentWrapper(parent)) {
      current = parent;
      continue;
    }
    return parent.type === 'LogicalExpression' && parent.operator === '&&';
  }
}

function isEquality408ForSubject(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  subject: string
): boolean {
  const comparison = parseComparison(sourceCode, expression);
  return (
    comparison !== null &&
    comparison.kind === 'equal' &&
    comparison.value === 408 &&
    comparison.subject === subject
  );
}

function statementAlwaysExits(statement: ESTree.Node): boolean {
  switch (statement.type) {
    case 'ReturnStatement':
    case 'ThrowStatement':
    case 'BreakStatement':
    case 'ContinueStatement':
      return true;
    case 'BlockStatement':
      return statement.body.some(item => statementAlwaysExits(item));
    case 'IfStatement':
      return (
        statement.alternate !== null &&
        statementAlwaysExits(statement.consequent) &&
        statementAlwaysExits(statement.alternate)
      );
    default:
      return false;
  }
}

function containingStatement(node: ESTree.Node): ESTree.Node | null {
  let current = node.parent;
  while (current !== undefined && current !== null) {
    if (current.type.endsWith('Statement') || current.type === 'VariableDeclaration') {
      return current;
    }
    if (current.type === 'Program') return null;
    current = current.parent;
  }
  return null;
}

function hasEnclosingElseIfGuard(
  sourceCode: SourceCode,
  node: ESTree.Node,
  subject: string
): boolean {
  const statement = containingStatement(node);
  if (statement === null || statement.type !== 'IfStatement') return false;
  const parent = statement.parent;
  if (parent === undefined || parent === null || parent.type !== 'IfStatement') return false;
  if (parent.alternate !== statement) return false;
  return isEquality408ForSubject(sourceCode, parent.test as ESTree.Expression, subject);
}

function hasPrecedingEarlyExitGuard(
  sourceCode: SourceCode,
  node: ESTree.Node,
  subject: string
): boolean {
  const statement = containingStatement(node);
  if (statement === null) return false;
  const parent = statement.parent;
  if (parent === undefined || parent === null) return false;

  let siblings: readonly ESTree.Node[];
  if (parent.type === 'BlockStatement' || parent.type === 'Program') {
    siblings = parent.body;
  } else if (parent.type === 'SwitchCase') {
    siblings = parent.consequent;
  } else {
    return false;
  }

  const index = siblings.indexOf(statement);
  for (let indexBefore = index - 1; indexBefore >= 0; indexBefore -= 1) {
    const sibling = siblings[indexBefore];
    if (
      sibling.type === 'IfStatement' &&
      isEquality408ForSubject(sourceCode, sibling.test as ESTree.Expression, subject) &&
      statementAlwaysExits(sibling.consequent)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Reject status classifiers that exclude 429 from a `< 500` / `<= 499` check
 * without also excluding or handling 408 (Request Timeout), so timeouts stay
 * transient instead of being treated as permanent 4xx refusals.
 */
export const require408With429ExclusionRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require HTTP status classifiers that exclude 429 alongside a < 500 or <= 499 bound to also exclude 408 or handle it with an equality guard.',
    },
    messages: {
      require408With429Exclusion:
        'This client-error check excludes 429 but not 408. Exclude 408 too (e.g. status !== 408) or handle status === 408 first so Request Timeout responses remain transient.',
    },
  },
  createOnce(context) {
    return {
      LogicalExpression(node) {
        if (node.operator !== '&&') return;
        if (isNestedAndChain(node)) return;

        const operands: ESTree.Expression[] = [];
        collectChainOperands(node, operands);
        const comparisons = operands
          .map(operand => parseComparison(context.sourceCode, operand))
          .filter((comparison): comparison is Comparison => comparison !== null);

        const subjectsWithUpperBound = new Set(
          comparisons
            .filter(comparison => comparison.kind === 'upper-bound')
            .map(comparison => comparison.subject)
        );
        if (subjectsWithUpperBound.size === 0) return;

        for (const comparison of comparisons) {
          if (comparison.kind !== 'exclude' || comparison.value !== 429) continue;
          const { subject } = comparison;
          if (!subjectsWithUpperBound.has(subject)) continue;

          const excludes408 = comparisons.some(
            candidate =>
              candidate.kind === 'exclude' &&
              candidate.value === 408 &&
              candidate.subject === subject
          );
          if (excludes408) continue;

          if (hasEnclosingElseIfGuard(context.sourceCode, node, subject)) continue;
          if (hasPrecedingEarlyExitGuard(context.sourceCode, node, subject)) continue;

          context.report({ node: comparison.binary, messageId: 'require408With429Exclusion' });
          return;
        }
      },
    };
  },
});
