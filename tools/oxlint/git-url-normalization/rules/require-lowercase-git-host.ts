import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

const KNOWN_GIT_HOSTS = new Set(['github.com', 'gitlab.com', 'www.github.com', 'bitbucket.org']);
const COMPARISON_OPERATORS = new Set(['===', '!==', '==', '!=']);
const LOWERCASE_METHODS = new Set(['toLowerCase', 'toLocaleLowerCase']);

type VisitorKeys = Readonly<Record<string, readonly string[]>>;
type FunctionNode =
  | ESTree.FunctionDeclaration
  | ESTree.FunctionExpression
  | ESTree.ArrowFunctionExpression;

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
  return member.property.type === 'Literal' && typeof member.property.value === 'string'
    ? member.property.value
    : null;
}

function staticStringValue(expression: ESTree.Expression): string | null {
  const target = unwrap(expression);
  if (target.type === 'Literal') {
    return typeof target.value === 'string' ? target.value : null;
  }
  if (
    target.type === 'TemplateLiteral' &&
    target.expressions.length === 0 &&
    target.quasis.length === 1
  ) {
    const cooked = target.quasis[0]?.value.cooked;
    return typeof cooked === 'string' ? cooked : null;
  }
  return null;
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

function resolvedStaticStringValue(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  seen: Set<Variable>
): string | null {
  const direct = staticStringValue(expression);
  if (direct !== null) return direct;
  const target = unwrap(expression);
  if (target.type !== 'Identifier') return null;
  const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
  if (variable === null || seen.has(variable) || variable.defs.length === 0) return null;
  seen.add(variable);
  try {
    let resolved: string | null = null;
    for (const definition of variable.defs) {
      if (
        definition.type !== 'Variable' ||
        definition.node.type !== 'VariableDeclarator' ||
        definition.node.init === null
      ) {
        return null;
      }
      const value = resolvedStaticStringValue(sourceCode, definition.node.init, new Set(seen));
      if (value === null) return null;
      if (resolved !== null && resolved !== value) return null;
      resolved = value;
    }
    return resolved;
  } finally {
    seen.delete(variable);
  }
}

function isFunctionNode(node: ESTree.Node): node is FunctionNode {
  return (
    node.type === 'FunctionDeclaration' ||
    node.type === 'FunctionExpression' ||
    node.type === 'ArrowFunctionExpression'
  );
}

function isNode(value: unknown): value is ESTree.Node {
  return (
    typeof value === 'object' &&
    value !== null &&
    'type' in value &&
    typeof (value as { readonly type: unknown }).type === 'string'
  );
}

function collectReturnExpressions(
  node: ESTree.Node,
  visitorKeys: VisitorKeys,
  returns: ESTree.Expression[]
): void {
  if (isFunctionNode(node)) return;
  if (node.type === 'ReturnStatement') {
    if (node.argument !== null) returns.push(node.argument);
    return;
  }
  const keys = visitorKeys[node.type] ?? [];
  const record = node as unknown as Record<string, unknown>;
  for (const key of keys) {
    const child = record[key];
    if (Array.isArray(child)) {
      for (const item of child) {
        if (isNode(item)) collectReturnExpressions(item, visitorKeys, returns);
      }
    } else if (isNode(child)) {
      collectReturnExpressions(child, visitorKeys, returns);
    }
  }
}

function variableFunctionNode(variable: Variable): FunctionNode | null {
  const functions: FunctionNode[] = [];
  for (const definition of variable.defs) {
    if (definition.type === 'FunctionName' && isFunctionNode(definition.node)) {
      functions.push(definition.node);
    } else if (
      definition.type === 'Variable' &&
      definition.node.type === 'VariableDeclarator' &&
      definition.node.init !== null &&
      isFunctionNode(definition.node.init)
    ) {
      functions.push(definition.node.init);
    } else {
      return null;
    }
  }
  return functions.length === 1 ? (functions[0] ?? null) : null;
}

function returnsNormalizedHost(
  sourceCode: SourceCode,
  fn: FunctionNode,
  seen: Set<Variable>
): boolean {
  if (fn.body.type !== 'BlockStatement') {
    return isNormalizedHostExpression(sourceCode, fn.body, seen);
  }
  const returns: ESTree.Expression[] = [];
  collectReturnExpressions(fn.body, sourceCode.visitorKeys, returns);
  return (
    returns.length > 0 &&
    returns.every(expression => isNormalizedHostExpression(sourceCode, expression, seen))
  );
}

function isUrlExpression(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  seen: Set<Variable>
): boolean {
  const target = unwrap(expression);
  if (
    target.type === 'NewExpression' &&
    target.callee.type === 'Identifier' &&
    target.callee.name === 'URL'
  ) {
    return true;
  }
  if (target.type !== 'Identifier') return false;
  const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
  if (variable === null || seen.has(variable)) return false;
  seen.add(variable);
  try {
    if (variable.defs.length === 0) return false;
    return variable.defs.every(
      definition =>
        definition.type === 'Variable' &&
        definition.node.type === 'VariableDeclarator' &&
        definition.node.init !== null &&
        isUrlExpression(sourceCode, definition.node.init, new Set(seen))
    );
  } finally {
    seen.delete(variable);
  }
}

function isNormalizedHostExpression(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  seen: Set<Variable>
): boolean {
  const target = unwrap(expression);
  const staticValue = staticStringValue(target);
  if (staticValue !== null) return staticValue === staticValue.toLowerCase();
  if (target.type === 'Literal') return true;
  if (target.type === 'TemplateLiteral') return false;
  switch (target.type) {
    case 'CallExpression': {
      const callee = unwrap(target.callee);
      if (callee.type === 'MemberExpression') {
        const method = memberPropertyName(callee);
        if (method !== null && LOWERCASE_METHODS.has(method)) return true;
        return false;
      }
      if (callee.type !== 'Identifier') return false;
      const variable = resolveVariable(sourceCode, callee as unknown as ESTree.IdentifierReference);
      if (variable === null || seen.has(variable)) return false;
      const fn = variableFunctionNode(variable);
      if (fn === null) return false;
      seen.add(variable);
      try {
        return returnsNormalizedHost(sourceCode, fn, new Set(seen));
      } finally {
        seen.delete(variable);
      }
    }
    case 'MemberExpression': {
      const property = memberPropertyName(target);
      if (property === 'hostname') return true;
      if (
        property === 'host' &&
        isUrlExpression(sourceCode, target.object as ESTree.Expression, new Set())
      ) {
        return true;
      }
      return false;
    }
    case 'Identifier': {
      const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
      if (variable === null || seen.has(variable)) return false;
      seen.add(variable);
      try {
        if (variable.defs.length === 0) return false;
        let foundInitializer = false;
        for (const definition of variable.defs) {
          if (
            definition.type !== 'Variable' ||
            definition.node.type !== 'VariableDeclarator' ||
            definition.node.init === null
          ) {
            return false;
          }
          foundInitializer = true;
          if (!isNormalizedHostExpression(sourceCode, definition.node.init, new Set(seen))) {
            return false;
          }
        }
        return foundInitializer;
      } finally {
        seen.delete(variable);
      }
    }
    case 'LogicalExpression':
      return (
        isNormalizedHostExpression(sourceCode, target.left, new Set(seen)) &&
        isNormalizedHostExpression(sourceCode, target.right, new Set(seen))
      );
    case 'ConditionalExpression':
      return (
        isNormalizedHostExpression(sourceCode, target.consequent, new Set(seen)) &&
        isNormalizedHostExpression(sourceCode, target.alternate, new Set(seen))
      );
    case 'AwaitExpression':
      return isNormalizedHostExpression(sourceCode, target.argument, new Set(seen));
    case 'SequenceExpression': {
      const last = target.expressions[target.expressions.length - 1];
      return last !== undefined && isNormalizedHostExpression(sourceCode, last, new Set(seen));
    }
    default:
      return false;
  }
}

/**
 * Require expressions compared against known git host literals to be
 * case-normalized (lowercased or parsed as a URL hostname) so mixed-case hosts
 * match the same platform as their lowercase forms.
 */
export const requireLowercaseGitHostRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require hosts compared against known git host literals to be lowercased or URL-normalized.',
    },
    messages: {
      requireLowercaseGitHost:
        'Lowercase the host (for example with .toLowerCase()) before comparing it with a git host literal so mixed-case hosts are recognized.',
    },
  },
  createOnce(context) {
    return {
      BinaryExpression(node: ESTree.BinaryExpression) {
        if (!COMPARISON_OPERATORS.has(node.operator)) return;
        const left = unwrap(node.left);
        const right = unwrap(node.right);
        const leftValue = resolvedStaticStringValue(context.sourceCode, left, new Set());
        const rightValue = resolvedStaticStringValue(context.sourceCode, right, new Set());
        const leftIsHost = leftValue !== null && KNOWN_GIT_HOSTS.has(leftValue.toLowerCase());
        const rightIsHost = rightValue !== null && KNOWN_GIT_HOSTS.has(rightValue.toLowerCase());
        if (leftIsHost && rightIsHost) {
          if (leftValue !== null && leftValue !== leftValue.toLowerCase()) {
            context.report({ node: left, messageId: 'requireLowercaseGitHost' });
          }
          if (rightValue !== null && rightValue !== rightValue.toLowerCase()) {
            context.report({ node: right, messageId: 'requireLowercaseGitHost' });
          }
          return;
        }
        if (leftIsHost === rightIsHost) return;
        const hostLiteral = leftIsHost ? left : right;
        const hostLiteralValue = leftIsHost ? leftValue : rightValue;
        if (hostLiteralValue === null) return;
        if (hostLiteralValue !== hostLiteralValue.toLowerCase()) {
          context.report({ node: hostLiteral, messageId: 'requireLowercaseGitHost' });
          return;
        }
        const hostExpression = leftIsHost ? right : left;
        if (isNormalizedHostExpression(context.sourceCode, hostExpression, new Set())) return;
        context.report({ node: hostExpression, messageId: 'requireLowercaseGitHost' });
      },
    };
  },
});
