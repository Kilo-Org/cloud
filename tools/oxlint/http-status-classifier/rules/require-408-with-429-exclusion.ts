import { defineRule } from '@oxlint/plugins';
import type { ESTree, SourceCode } from '@oxlint/plugins';

type SubjectClassification = {
  has4xxRangeBound: boolean;
  has429Exclusion: boolean;
  has408Exclusion: boolean;
  exclusion429Node: ESTree.Node | null;
};

type ComparisonKind =
  | { readonly type: 'range-bound'; readonly subject: ESTree.Expression }
  | {
      readonly type: 'exclusion';
      readonly status: number;
      readonly subject: ESTree.Expression;
      readonly node: ESTree.Node;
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

function numericLiteral(expression: ESTree.Expression): number | null {
  const target = unwrap(expression);
  return target.type === 'Literal' && typeof target.value === 'number' ? target.value : null;
}

function isSubjectExpression(expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  return target.type !== 'Literal';
}

function is4xxUpperBound(operator: string, value: number): boolean {
  return (operator === '<' && value === 500) || (operator === '<=' && value === 499);
}

function is4xxLowerBound(operator: string, value: number): boolean {
  return (operator === '>=' && value === 400) || (operator === '>' && value === 399);
}

function swapOperator(operator: string): string {
  switch (operator) {
    case '<':
      return '>';
    case '<=':
      return '>=';
    case '>':
      return '<';
    case '>=':
      return '<=';
    default:
      return operator;
  }
}

function classifyBinary(expression: ESTree.BinaryExpression): ComparisonKind | null {
  const operator = expression.operator;
  const left = unwrap(expression.left as ESTree.Expression);
  const right = unwrap(expression.right as ESTree.Expression);

  if (operator === '!==' || operator === '!=') {
    const rightValue = numericLiteral(right);
    if (
      rightValue !== null &&
      (rightValue === 408 || rightValue === 429) &&
      isSubjectExpression(left)
    ) {
      return { type: 'exclusion', status: rightValue, subject: left, node: expression };
    }
    const leftValue = numericLiteral(left);
    if (
      leftValue !== null &&
      (leftValue === 408 || leftValue === 429) &&
      isSubjectExpression(right)
    ) {
      return { type: 'exclusion', status: leftValue, subject: right, node: expression };
    }
    return null;
  }

  if (operator === '<' || operator === '<=' || operator === '>' || operator === '>=') {
    const rightValue = numericLiteral(right);
    if (rightValue !== null && isSubjectExpression(left)) {
      if (is4xxUpperBound(operator, rightValue) || is4xxLowerBound(operator, rightValue)) {
        return { type: 'range-bound', subject: left };
      }
    }
    const leftValue = numericLiteral(left);
    if (leftValue !== null && isSubjectExpression(right)) {
      const normalized = swapOperator(operator);
      if (is4xxUpperBound(normalized, leftValue) || is4xxLowerBound(normalized, leftValue)) {
        return { type: 'range-bound', subject: right };
      }
    }
  }
  return null;
}

function flattenConjunction(expression: ESTree.Expression, out: ESTree.Expression[]): void {
  const target = unwrap(expression);
  if (target.type === 'LogicalExpression' && target.operator === '&&') {
    flattenConjunction(target.left, out);
    flattenConjunction(target.right, out);
    return;
  }
  out.push(target);
}

function subjectKey(sourceCode: SourceCode, subject: ESTree.Expression): string {
  return sourceCode.getText(unwrap(subject));
}

export const require408With429ExclusionRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require &&-conjunction HTTP 4xx classifiers that exclude 429 to also exclude 408.',
    },
    messages: {
      require408With429Exclusion:
        'This 4xx HTTP status classifier excludes 429 but not 408; add a 408 exclusion so timeouts stay transient.',
    },
  },
  createOnce(context) {
    return {
      LogicalExpression(node) {
        if (node.operator !== '&&') return;
        let parent = node.parent;
        while (parent?.type === 'ParenthesizedExpression') {
          parent = parent.parent;
        }
        if (parent?.type === 'LogicalExpression' && parent.operator === '&&') {
          return;
        }
        const parts: ESTree.Expression[] = [];
        flattenConjunction(node, parts);
        const bySubject = new Map<string, SubjectClassification>();
        for (const part of parts) {
          if (part.type !== 'BinaryExpression') continue;
          const comparison = classifyBinary(part);
          if (comparison === null) continue;
          const key = subjectKey(context.sourceCode, comparison.subject);
          const entry = bySubject.get(key) ?? {
            has4xxRangeBound: false,
            has429Exclusion: false,
            has408Exclusion: false,
            exclusion429Node: null,
          };
          if (comparison.type === 'range-bound') {
            entry.has4xxRangeBound = true;
          } else if (comparison.status === 429) {
            entry.has429Exclusion = true;
            entry.exclusion429Node = comparison.node;
          } else if (comparison.status === 408) {
            entry.has408Exclusion = true;
          }
          bySubject.set(key, entry);
        }
        for (const entry of bySubject.values()) {
          const anchor = entry.exclusion429Node;
          if (
            entry.has4xxRangeBound &&
            entry.has429Exclusion &&
            !entry.has408Exclusion &&
            anchor !== null
          ) {
            context.report({ node: anchor, messageId: 'require408With429Exclusion' });
          }
        }
      },
    };
  },
});
