import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

type Node = ESTree.Node;
type Expression = ESTree.Expression;
type FunctionNode =
  | ESTree.FunctionDeclaration
  | ESTree.FunctionExpression
  | ESTree.ArrowFunctionExpression;

const GUARD_CALL_NAME = 'isLatestMutationGeneration';
const RESTORE_METHODS = new Set(['setQueryData', 'setQueriesData']);

function unwrap(expression: Expression): Expression {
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
        current = (current as { expression: Expression }).expression;
        continue;
      default:
        return current;
    }
  }
}

function isNode(value: unknown): value is Node {
  return (
    typeof value === 'object' &&
    value !== null &&
    'type' in value &&
    typeof (value as { type: unknown }).type === 'string'
  );
}

function memberPropertyName(member: ESTree.MemberExpression): string | null {
  if (!member.computed) {
    return member.property.type === 'Identifier' ? member.property.name : null;
  }
  return member.property.type === 'Literal' && typeof member.property.value === 'string'
    ? member.property.value
    : null;
}

function propertyKeyName(property: ESTree.Property): string | null {
  const key = property.key as Node;
  if (key.type === 'Identifier') return key.name;
  if (key.type === 'Literal' && typeof key.value === 'string') return key.value;
  return null;
}

function isFunctionNode(node: Node): node is FunctionNode {
  return (
    node.type === 'FunctionDeclaration' ||
    node.type === 'FunctionExpression' ||
    node.type === 'ArrowFunctionExpression'
  );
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

function resolveFunctionValue(value: Node, sourceCode: SourceCode): FunctionNode | null {
  if (isFunctionNode(value)) return value;
  if (value.type !== 'Identifier') return null;
  const variable = resolveVariable(sourceCode, value as ESTree.IdentifierReference);
  if (variable === null) return null;
  for (const definition of variable.defs) {
    if (definition.type === 'Variable' && definition.node.type === 'VariableDeclarator') {
      const init = definition.node.init;
      if (init !== null && isFunctionNode(init)) return init;
    }
    if (
      definition.type === 'FunctionName' &&
      isNode(definition.node) &&
      isFunctionNode(definition.node)
    ) {
      return definition.node;
    }
  }
  return null;
}

function isMutationOptionsCallee(callee: Expression): boolean {
  const target = unwrap(callee);
  if (target.type === 'Identifier') {
    return target.name === 'useMutation';
  }
  if (target.type === 'MemberExpression') {
    const name = memberPropertyName(target);
    return name === 'useMutation' || name === 'mutationOptions';
  }
  return false;
}

function isCallArgument(call: ESTree.CallExpression, node: Node): boolean {
  return call.arguments.some(argument => argument === node);
}

function isObjectPassedAsMutationOptions(
  object: ESTree.ObjectExpression,
  sourceCode: SourceCode,
  seen: Set<Node>
): boolean {
  if (seen.has(object)) return false;
  seen.add(object);
  const parent = object.parent;
  if (parent === null || parent === undefined) return false;
  if (parent.type === 'CallExpression' && isCallArgument(parent, object)) {
    if (isMutationOptionsCallee(parent.callee)) return true;
  }
  if (
    parent.type === 'VariableDeclarator' &&
    parent.init === object &&
    parent.id.type === 'Identifier'
  ) {
    const variable = resolveVariable(
      sourceCode,
      parent.id as unknown as ESTree.IdentifierReference
    );
    if (variable === null) return false;
    for (const reference of variable.references) {
      if (reference.init) continue;
      let current = reference.identifier as ESTree.Node;
      for (;;) {
        const wrapper = current.parent;
        if (wrapper?.type === 'ChainExpression' || wrapper?.type === 'ParenthesizedExpression') {
          current = wrapper;
          continue;
        }
        break;
      }
      const referenceParent = current.parent;
      if (
        referenceParent?.type === 'CallExpression' &&
        isCallArgument(referenceParent, current) &&
        isMutationOptionsCallee(referenceParent.callee)
      ) {
        return true;
      }
    }
  }
  return false;
}

function handlerContextParamName(handler: FunctionNode): string {
  const third = handler.params[2];
  if (third !== undefined && third.type === 'Identifier') return third.name;
  return 'context';
}

function isPreviousAccess(
  expression: Expression,
  contextName: string,
  tainted: ReadonlySet<string>
): boolean {
  const target = unwrap(expression);
  if (target.type === 'Identifier') {
    return tainted.has(target.name);
  }
  if (target.type === 'MemberExpression') {
    if (memberPropertyName(target) !== 'previous') return false;
    const object = unwrap(target.object as Expression);
    return object.type === 'Identifier' && object.name === contextName;
  }
  if (target.type === 'LogicalExpression' && target.operator === '??') {
    return (
      isPreviousAccess(target.left, contextName, tainted) ||
      isPreviousAccess(target.right, contextName, tainted)
    );
  }
  if (target.type === 'AwaitExpression') {
    return isPreviousAccess(target.argument, contextName, tainted);
  }
  return false;
}

function collectPatternNames(pattern: Node, names: Set<string>): void {
  if (pattern.type === 'Identifier') {
    names.add(pattern.name);
    return;
  }
  if (pattern.type === 'RestElement') {
    collectPatternNames(pattern.argument, names);
    return;
  }
  if (pattern.type === 'AssignmentPattern') {
    collectPatternNames(pattern.left, names);
    return;
  }
  if (pattern.type === 'ArrayPattern') {
    for (const element of pattern.elements) {
      if (element !== null && isNode(element)) collectPatternNames(element, names);
    }
    return;
  }
  if (pattern.type === 'ObjectPattern') {
    for (const property of pattern.properties) {
      if (property.type === 'RestElement') {
        collectPatternNames(property.argument, names);
      } else if (property.type === 'Property') {
        collectPatternNames(property.value as Node, names);
      }
    }
  }
}

function collectTaintedBindings(root: Node, contextName: string): Set<string> {
  const tainted = new Set<string>();
  const addTaintedPattern = (pattern: Node): void => {
    collectPatternNames(pattern, tainted);
  };
  const taintPreviousPattern = (pattern: Node): void => {
    if (pattern.type === 'Identifier' || pattern.type === 'ArrayPattern') {
      collectPatternNames(pattern, tainted);
      return;
    }
    if (pattern.type === 'RestElement' || pattern.type === 'AssignmentPattern') {
      collectPatternNames(pattern, tainted);
      return;
    }
    if (pattern.type === 'ObjectPattern') {
      for (const property of pattern.properties) {
        if (property.type !== 'Property') continue;
        const key =
          property.key.type === 'Identifier'
            ? property.key.name
            : property.key.type === 'Literal' && typeof property.key.value === 'string'
              ? property.key.value
              : null;
        if (key === 'previous') {
          addTaintedPattern(property.value as Node);
        }
      }
    }
  };
  const taintPreviousLoopTarget = (target: Node): void => {
    if (target.type === 'VariableDeclaration') {
      for (const declaration of target.declarations) {
        taintPreviousPattern(declaration.id);
      }
      return;
    }
    taintPreviousPattern(target);
  };
  const visit = (node: Node): void => {
    if (isFunctionNode(node)) return;
    const record = node as unknown as Record<string, unknown>;
    if (node.type === 'VariableDeclarator') {
      const declarator = node as unknown as {
        id: Node;
        init: Expression | null;
      };
      if (declarator.init !== null) {
        const init = unwrap(declarator.init);
        if (isPreviousAccess(init, contextName, tainted)) {
          taintPreviousPattern(declarator.id);
        } else if (init.type === 'Identifier' && init.name === contextName) {
          taintPreviousPattern(declarator.id);
        }
      }
    } else if (node.type === 'ForOfStatement' || node.type === 'ForInStatement') {
      const loop = node as unknown as { left: Node; right: Expression };
      const right = unwrap(loop.right);
      if (
        isPreviousAccess(right, contextName, tainted) ||
        (right.type === 'Identifier' && right.name === contextName)
      ) {
        taintPreviousLoopTarget(loop.left);
      }
    }
    for (const [key, value] of Object.entries(record)) {
      if (
        key === 'parent' ||
        key === 'loc' ||
        key === 'range' ||
        key === 'start' ||
        key === 'end' ||
        key === 'type' ||
        key === 'typeAnnotation' ||
        key === 'typeArguments' ||
        key === 'typeParameters' ||
        key === 'returnType'
      ) {
        continue;
      }
      if (Array.isArray(value)) {
        for (const item of value) {
          if (isNode(item)) visit(item);
        }
      } else if (isNode(value)) {
        visit(value);
      }
    }
  };
  visit(root);
  return tainted;
}

function expressionReferencesPrevious(
  expression: Expression,
  contextName: string,
  tainted: ReadonlySet<string>
): boolean {
  const target = unwrap(expression);
  if (isPreviousAccess(target, contextName, tainted)) return true;
  if (target.type === 'CallExpression') {
    for (const argument of target.arguments) {
      if (argument !== undefined && isNode(argument) && argument.type !== 'SpreadElement') {
        if (expressionReferencesPrevious(argument as Expression, contextName, tainted)) {
          return true;
        }
      }
    }
    if (expressionReferencesPrevious(target.callee, contextName, tainted)) return true;
    return false;
  }
  const record = target as unknown as Record<string, unknown>;
  for (const [key, value] of Object.entries(record)) {
    if (
      key === 'parent' ||
      key === 'loc' ||
      key === 'range' ||
      key === 'start' ||
      key === 'end' ||
      key === 'type' ||
      key === 'typeAnnotation' ||
      key === 'typeArguments' ||
      key === 'typeParameters' ||
      key === 'returnType'
    ) {
      continue;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        if (
          isNode(item) &&
          expressionReferencesPrevious(item as Expression, contextName, tainted)
        ) {
          return true;
        }
      }
    } else if (isNode(value)) {
      if (expressionReferencesPrevious(value as Expression, contextName, tainted)) {
        return true;
      }
    }
  }
  return false;
}

function isGuardCall(expression: Expression): boolean {
  const target = unwrap(expression);
  if (target.type !== 'CallExpression') return false;
  const callee = unwrap(target.callee);
  if (callee.type === 'Identifier') return callee.name === GUARD_CALL_NAME;
  if (callee.type === 'MemberExpression') {
    return memberPropertyName(callee) === GUARD_CALL_NAME;
  }
  return false;
}

function expressionGuaranteesGuard(expression: Expression): boolean {
  const target = unwrap(expression);
  if (isGuardCall(target)) return true;
  if (target.type === 'LogicalExpression') {
    if (target.operator === '&&') {
      return expressionGuaranteesGuard(target.left) || expressionGuaranteesGuard(target.right);
    }
    if (target.operator === '||' || target.operator === '??') {
      return expressionGuaranteesGuard(target.left) && expressionGuaranteesGuard(target.right);
    }
  }
  return false;
}

function expressionFalsyGuaranteesGuard(expression: Expression): boolean {
  const target = unwrap(expression);
  if (target.type === 'UnaryExpression' && target.operator === '!') {
    return expressionGuaranteesGuard(target.argument);
  }
  if (target.type === 'LogicalExpression') {
    if (target.operator === '||' || target.operator === '??') {
      return (
        expressionFalsyGuaranteesGuard(target.left) || expressionFalsyGuaranteesGuard(target.right)
      );
    }
    if (target.operator === '&&') {
      return (
        expressionFalsyGuaranteesGuard(target.left) && expressionFalsyGuaranteesGuard(target.right)
      );
    }
  }
  return false;
}

function statementAlwaysTerminates(statement: Node): boolean {
  if (statement.type === 'ReturnStatement' || statement.type === 'ThrowStatement') {
    return true;
  }
  if (statement.type === 'BlockStatement') {
    return statement.body.some(statementAlwaysTerminates);
  }
  if (statement.type === 'IfStatement' && statement.alternate !== null) {
    return (
      statementAlwaysTerminates(statement.consequent) &&
      statementAlwaysTerminates(statement.alternate)
    );
  }
  return false;
}

function isEarlyReturnGuard(statement: Node): boolean {
  if (statement.type !== 'IfStatement') return false;
  if (statement.alternate !== null) return false;
  return (
    statementAlwaysTerminates(statement.consequent) &&
    expressionFalsyGuaranteesGuard(statement.test)
  );
}

function hasDominatingGuard(restore: Node, handler: FunctionNode): boolean {
  let child: Node = restore;
  let current: Node | null = restore.parent ?? null;
  while (current !== null && current !== handler) {
    if (current.type === 'BlockStatement') {
      const index = current.body.indexOf(child as never);
      if (index > 0) {
        for (let position = 0; position < index; position += 1) {
          const statement = current.body[position];
          if (statement !== undefined && isEarlyReturnGuard(statement)) return true;
        }
      }
    } else if (current.type === 'IfStatement') {
      if (child === current.consequent && expressionGuaranteesGuard(current.test)) {
        return true;
      }
      if (child === current.alternate && expressionFalsyGuaranteesGuard(current.test)) {
        return true;
      }
    } else if (current.type === 'LogicalExpression') {
      if (
        child === current.right &&
        current.operator === '&&' &&
        expressionGuaranteesGuard(current.left)
      ) {
        return true;
      }
    } else if (current.type === 'ConditionalExpression') {
      if (child === current.consequent && expressionGuaranteesGuard(current.test)) {
        return true;
      }
      if (child === current.alternate && expressionFalsyGuaranteesGuard(current.test)) {
        return true;
      }
    }
    child = current;
    current = current.parent ?? null;
  }
  return false;
}

function collectRestoreCalls(
  root: Node,
  contextName: string,
  tainted: ReadonlySet<string>
): ESTree.CallExpression[] {
  const calls: ESTree.CallExpression[] = [];
  const visit = (node: Node): void => {
    if (isFunctionNode(node)) return;
    if (node.type === 'CallExpression') {
      const callee = unwrap(node.callee);
      if (callee.type === 'MemberExpression') {
        const method = memberPropertyName(callee);
        if (method !== null && RESTORE_METHODS.has(method)) {
          const usesPrevious = node.arguments.some(argument => {
            if (argument === undefined || !isNode(argument) || argument.type === 'SpreadElement') {
              return false;
            }
            return expressionReferencesPrevious(argument as Expression, contextName, tainted);
          });
          if (usesPrevious) calls.push(node);
        }
      }
    }
    const record = node as unknown as Record<string, unknown>;
    for (const [key, value] of Object.entries(record)) {
      if (
        key === 'parent' ||
        key === 'loc' ||
        key === 'range' ||
        key === 'start' ||
        key === 'end' ||
        key === 'type' ||
        key === 'typeAnnotation' ||
        key === 'typeArguments' ||
        key === 'typeParameters' ||
        key === 'returnType'
      ) {
        continue;
      }
      if (Array.isArray(value)) {
        for (const item of value) {
          if (isNode(item)) visit(item);
        }
      } else if (isNode(value)) {
        visit(value);
      }
    }
  };
  visit(root);
  return calls;
}

function isMutationOnErrorProperty(property: ESTree.Property, sourceCode: SourceCode): boolean {
  const parent = property.parent;
  if (parent?.type !== 'ObjectExpression') return false;
  return isObjectPassedAsMutationOptions(parent, sourceCode, new Set());
}

/**
 * Require optimistic rollback handlers to restore cached snapshots only while
 * the mutation generation still owns the cache key.
 */
export const requireGenerationGuardRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require direct optimistic cache snapshot rollbacks in mutation onError handlers to be dominated by an isLatestMutationGeneration guard.',
    },
    messages: {
      requireGenerationGuard:
        'Guard direct snapshot rollbacks in mutation onError handlers with isLatestMutationGeneration() so a stale failure cannot overwrite a newer optimistic write.',
    },
  },
  createOnce(context) {
    return {
      Property(node) {
        const { sourceCode } = context;
        if (node.kind !== 'init') return;
        if (propertyKeyName(node) !== 'onError') return;
        if (!isMutationOnErrorProperty(node, sourceCode)) return;
        const handler = resolveFunctionValue(node.value as Node, sourceCode);
        if (handler === null) return;
        const contextName = handlerContextParamName(handler);
        const body = handler.body as Node;
        const tainted = collectTaintedBindings(body, contextName);
        const restores = collectRestoreCalls(body, contextName, tainted);
        for (const call of restores) {
          if (hasDominatingGuard(call, handler)) continue;
          context.report({ node: call, messageId: 'requireGenerationGuard' });
        }
      },
    };
  },
});
