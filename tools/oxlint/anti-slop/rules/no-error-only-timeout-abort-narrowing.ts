import { defineRule } from '@oxlint/plugins';

import type { ESTree, SourceCode } from '@oxlint/plugins';

const ERROR_NAMES = new Set(['TimeoutError', 'AbortError']);

type VisitorKeys = Readonly<Record<string, readonly string[]>>;

type GuardAnalysis = {
  errorCheck: boolean;
  domExceptionCheck: boolean;
  structuralGuard: boolean;
};

function unwrapExpression(expression: ESTree.Expression): ESTree.Expression {
  let current = expression;
  while (
    current.type === 'ParenthesizedExpression' ||
    current.type === 'TSAsExpression' ||
    current.type === 'TSSatisfiesExpression' ||
    current.type === 'TSNonNullExpression'
  ) {
    current = current.expression;
  }
  return current;
}

function stringLiteralValue(node: ESTree.Node): string | null {
  if (node.type !== 'Literal') return null;
  return typeof node.value === 'string' ? node.value : null;
}

function memberName(member: ESTree.MemberExpression): string | null {
  if (!member.computed && member.property.type === 'Identifier') return member.property.name;
  return member.computed ? stringLiteralValue(member.property) : null;
}

type ErrorNameComparison = {
  readonly subject: ESTree.Expression;
  readonly name: string;
};

function sideOfNameComparison(
  memberSide: ESTree.Expression,
  literalSide: ESTree.Expression
): ErrorNameComparison | null {
  if (memberSide.type !== 'MemberExpression') return null;
  if (memberName(memberSide) !== 'name') return null;
  const name = stringLiteralValue(literalSide);
  if (name === null || !ERROR_NAMES.has(name)) return null;
  return { subject: unwrapExpression(memberSide.object), name };
}

function errorNameComparison(node: ESTree.BinaryExpression): ErrorNameComparison | null {
  if (node.operator !== '===' && node.operator !== '!==') return null;
  const left = unwrapExpression(node.left);
  const right = unwrapExpression(node.right);
  return sideOfNameComparison(left, right) ?? sideOfNameComparison(right, left);
}

function enclosingCondition(node: ESTree.Node): ESTree.Node {
  let current: ESTree.Node = node;
  while (true) {
    const parent: ESTree.Node | null = current.parent;
    if (parent === null) break;
    if (
      parent.type === 'ParenthesizedExpression' ||
      parent.type === 'TSAsExpression' ||
      parent.type === 'TSSatisfiesExpression' ||
      parent.type === 'TSNonNullExpression' ||
      parent.type === 'LogicalExpression'
    ) {
      current = parent;
      continue;
    }
    if (parent.type === 'UnaryExpression' && parent.operator === '!') {
      current = parent;
      continue;
    }
    break;
  }
  return current;
}

function isNode(value: unknown): value is ESTree.Node {
  return (
    typeof value === 'object' && value !== null && 'type' in value && typeof value.type === 'string'
  );
}

function isFunctionNode(node: ESTree.Node): boolean {
  return (
    node.type === 'ArrowFunctionExpression' ||
    node.type === 'FunctionDeclaration' ||
    node.type === 'FunctionExpression'
  );
}

function analyzeCondition(
  condition: ESTree.Node,
  subjectKey: string,
  sourceCode: SourceCode,
  visitorKeys: VisitorKeys
): GuardAnalysis {
  const analysis: GuardAnalysis = {
    errorCheck: false,
    domExceptionCheck: false,
    structuralGuard: false,
  };
  const stack: ESTree.Node[] = [condition];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) continue;
    if (isFunctionNode(current)) continue;

    if (current.type === 'BinaryExpression') {
      if (current.operator === 'instanceof') {
        const left = unwrapExpression(current.left);
        if (sourceCode.getText(left) === subjectKey && current.right.type === 'Identifier') {
          if (current.right.name === 'Error') analysis.errorCheck = true;
          else if (current.right.name === 'DOMException') analysis.domExceptionCheck = true;
        }
      } else if (
        current.operator === 'in' &&
        stringLiteralValue(current.left) === 'name' &&
        sourceCode.getText(unwrapExpression(current.right)) === subjectKey
      ) {
        analysis.structuralGuard = true;
      }
    } else if (
      current.type === 'UnaryExpression' &&
      current.operator === 'typeof' &&
      sourceCode.getText(unwrapExpression(current.argument)) === subjectKey
    ) {
      analysis.structuralGuard = true;
    }

    const record = current as unknown as Readonly<Record<string, unknown>>;
    for (const key of visitorKeys[current.type] ?? []) {
      const value = record[key];
      if (isNode(value)) {
        stack.push(value);
        continue;
      }
      if (!Array.isArray(value)) continue;
      for (const child of value) {
        if (isNode(child)) stack.push(child);
      }
    }
  }
  return analysis;
}

/** Disallow `TimeoutError` and `AbortError` checks narrowed by `instanceof Error` alone. */
export const noErrorOnlyTimeoutAbortNarrowingRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow `TimeoutError` and `AbortError` name checks narrowed only by `instanceof Error`; timeouts and aborts reject with `DOMException`.',
    },
    messages: {
      errorOnlyTimeoutAbortNarrowing:
        '`{{subject}}.name` is checked for `{{name}}` under `instanceof Error` alone, but `AbortSignal.timeout()` and fetch reject with a `DOMException`. Accept both `Error` and `DOMException`, or use a structural guard.',
    },
  },
  createOnce(context) {
    return {
      BinaryExpression(node) {
        const comparison = errorNameComparison(node);
        if (comparison === null) return;
        const subjectKey = context.sourceCode.getText(comparison.subject);
        const condition = enclosingCondition(node);
        const analysis = analyzeCondition(
          condition,
          subjectKey,
          context.sourceCode,
          context.sourceCode.visitorKeys
        );
        if (!analysis.errorCheck || analysis.domExceptionCheck || analysis.structuralGuard) return;
        context.report({
          node,
          messageId: 'errorOnlyTimeoutAbortNarrowing',
          data: { subject: subjectKey, name: comparison.name },
        });
      },
    };
  },
});
