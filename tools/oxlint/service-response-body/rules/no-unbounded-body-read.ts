import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

const UNBOUNDED_BODY_READ_METHODS = new Set([
  'json',
  'text',
  'arrayBuffer',
  'blob',
  'formData',
  'bytes',
]);

const USER_DEFINITION_TYPES = new Set([
  'Variable',
  'Parameter',
  'FunctionName',
  'ClassName',
  'ImportBinding',
  'CatchClause',
]);

type AssignmentExpressions = ReadonlyMap<Variable, readonly ESTree.Expression[]>;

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

function isTransparentParent(node: ESTree.Node): boolean {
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

function isCallCallee(node: ESTree.MemberExpression): boolean {
  let current: ESTree.Node = node;
  while (isTransparentParent(current.parent)) {
    current = current.parent;
  }
  const parent = current.parent;
  return parent.type === 'CallExpression' && parent.callee === current;
}

function resolveVariable(
  sourceCode: SourceCode,
  identifier: ESTree.IdentifierReference
): Variable | null {
  let scope: Scope | null = sourceCode.getScope(identifier);
  while (scope !== null) {
    const variable = scope.set.get(identifier.name);
    if (variable !== undefined) return variable;
    scope = scope.upper;
  }
  return null;
}

function hasUserDefinition(variable: Variable): boolean {
  return variable.defs.some(definition =>
    USER_DEFINITION_TYPES.has((definition as { type: string }).type)
  );
}

function isGlobalIdentifier(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  name: string
): boolean {
  const target = unwrap(expression);
  if (target.type !== 'Identifier' || target.name !== name) return false;
  const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
  return variable === null || !hasUserDefinition(variable);
}

function calleeIsGlobalFetch(sourceCode: SourceCode, expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  switch (target.type) {
    case 'Identifier':
      return isGlobalIdentifier(sourceCode, target, 'fetch');
    case 'MemberExpression': {
      if (memberPropertyName(target) !== 'fetch') return false;
      const object = unwrap(target.object as ESTree.Expression);
      return isGlobalIdentifier(sourceCode, object, 'globalThis');
    }
    case 'LogicalExpression':
      return (
        calleeIsGlobalFetch(sourceCode, target.left) ||
        calleeIsGlobalFetch(sourceCode, target.right)
      );
    case 'ConditionalExpression':
      return (
        calleeIsGlobalFetch(sourceCode, target.consequent) ||
        calleeIsGlobalFetch(sourceCode, target.alternate)
      );
    case 'SequenceExpression': {
      const last = target.expressions[target.expressions.length - 1];
      return last !== undefined && calleeIsGlobalFetch(sourceCode, last);
    }
    default:
      return false;
  }
}

function variableSources(
  variable: Variable,
  assignments: AssignmentExpressions
): ESTree.Expression[] {
  const sources: ESTree.Expression[] = [];
  for (const definition of variable.defs) {
    if (
      definition.type === 'Variable' &&
      definition.node.type === 'VariableDeclarator' &&
      definition.node.init !== null
    ) {
      sources.push(definition.node.init);
    }
  }
  const assigned = assignments.get(variable);
  if (assigned !== undefined) sources.push(...assigned);
  return sources;
}

function isUpstreamResponse(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  assignments: AssignmentExpressions,
  seen: Set<Variable>
): boolean {
  const target = unwrap(expression);
  switch (target.type) {
    case 'AwaitExpression':
      return isUpstreamResponse(sourceCode, target.argument, assignments, seen);
    case 'AssignmentExpression':
      return target.operator === '='
        ? isUpstreamResponse(sourceCode, target.right, assignments, seen)
        : false;
    case 'CallExpression': {
      if (calleeIsGlobalFetch(sourceCode, target.callee)) return true;
      const callee = unwrap(target.callee);
      return (
        callee.type === 'MemberExpression' &&
        memberPropertyName(callee) === 'clone' &&
        isUpstreamResponse(sourceCode, callee.object as ESTree.Expression, assignments, seen)
      );
    }
    case 'LogicalExpression':
      return (
        isUpstreamResponse(sourceCode, target.left, assignments, seen) ||
        isUpstreamResponse(sourceCode, target.right, assignments, seen)
      );
    case 'ConditionalExpression':
      return (
        isUpstreamResponse(sourceCode, target.consequent, assignments, seen) ||
        isUpstreamResponse(sourceCode, target.alternate, assignments, seen)
      );
    case 'SequenceExpression': {
      const last = target.expressions[target.expressions.length - 1];
      return last !== undefined && isUpstreamResponse(sourceCode, last, assignments, seen);
    }
    case 'Identifier': {
      if (target.name === 'undefined') return false;
      const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
      if (variable === null || seen.has(variable)) return false;
      const sources = variableSources(variable, assignments);
      if (sources.length === 0) return false;
      const nextSeen = new Set(seen);
      nextSeen.add(variable);
      return sources.some(source => isUpstreamResponse(sourceCode, source, assignments, nextSeen));
    }
    default:
      return false;
  }
}

/**
 * Forbid whole-body reads (`json`, `text`, `arrayBuffer`, `blob`, `formData`,
 * `bytes`) on upstream `fetch()` responses and their clones; use a bounded
 * stream reader such as `readBoundedJsonBody(response.body, maxBytes)` instead
 * so an arbitrary upstream body cannot buffer unbounded bytes.
 */
export const noUnboundedBodyReadRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Forbid unbounded whole-body reads on upstream fetch responses; read through a bounded stream helper instead.',
    },
    messages: {
      noUnboundedBodyRead:
        'Reading an upstream response with .{{method}}() buffers an unbounded body; use a bounded stream helper such as readBoundedJsonBody, readBoundedBytes, or readBoundedStream instead.',
    },
  },
  createOnce(context) {
    const assignments = new Map<Variable, ESTree.Expression[]>();
    const pending: { node: ESTree.MemberExpression; method: string }[] = [];
    return {
      Program() {
        assignments.clear();
        pending.length = 0;
      },
      'Program:exit'() {
        for (const { node, method } of pending) {
          const upstream = isUpstreamResponse(
            context.sourceCode,
            node.object as ESTree.Expression,
            assignments,
            new Set()
          );
          if (!upstream) continue;
          context.report({
            node,
            messageId: 'noUnboundedBodyRead',
            data: { method },
          });
        }
        pending.length = 0;
      },
      AssignmentExpression(node) {
        if (node.operator !== '=' || node.left.type !== 'Identifier') return;
        const variable = resolveVariable(context.sourceCode, node.left);
        if (variable === null) return;
        const existing = assignments.get(variable);
        if (existing === undefined) {
          assignments.set(variable, [node.right]);
        } else {
          existing.push(node.right);
        }
      },
      MemberExpression(node) {
        if (!isCallCallee(node)) return;
        const method = memberPropertyName(node);
        if (method === null || !UNBOUNDED_BODY_READ_METHODS.has(method)) return;
        pending.push({ node, method });
      },
    };
  },
});
