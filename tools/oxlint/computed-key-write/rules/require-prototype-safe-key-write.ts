import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

const SAFE_KEY_PREDICATES = new Set([
  'isSafeKey',
  'isSafeRecordKey',
  'isSafeObjectKey',
  'isSafePropertyKey',
  'isPrototypeSafeKey',
]);

const PROTOTYPE_KEY_PREDICATES = new Set(['isPrototypeKey', 'isUnsafeKey', 'hasPrototypeKey']);

type Safety = {
  /** True when the key is guaranteed not to be `__proto__` if the condition is true. */
  readonly whenTrue: boolean;
  /** True when the key is guaranteed not to be `__proto__` if the condition is false. */
  readonly whenFalse: boolean;
};

const UNKNOWN_SAFETY: Safety = { whenTrue: false, whenFalse: false };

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

function nodeStart(node: ESTree.Node): number | null {
  const start = (node as { readonly start?: number }).start;
  return typeof start === 'number' ? start : null;
}

function nodeEnd(node: ESTree.Node): number | null {
  const end = (node as { readonly end?: number }).end;
  return typeof end === 'number' ? end : null;
}

function isLoopNode(node: ESTree.Node): boolean {
  return (
    node.type === 'ForStatement' ||
    node.type === 'ForInStatement' ||
    node.type === 'ForOfStatement' ||
    node.type === 'WhileStatement' ||
    node.type === 'DoWhileStatement'
  );
}

function staticKeyName(property: ESTree.Expression): string | null {
  const target = unwrap(property);
  if (target.type === 'Literal') {
    if (typeof target.value === 'string') return target.value;
    if (typeof target.value === 'number') return String(target.value);
    return null;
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

function isNullPrototypeObjectLiteral(node: ESTree.ObjectExpression): boolean {
  return node.properties.some(property => {
    if (property.type !== 'Property' || property.computed) return false;
    const key = property.key;
    const isProtoName =
      (key.type === 'Identifier' && key.name === '__proto__') ||
      (key.type === 'Literal' && key.value === '__proto__');
    if (!isProtoName) return false;
    const value = property.value;
    return value.type === 'Literal' && value.value === null;
  });
}

function isPlainRecordInitializer(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  seen: Set<Variable> = new Set()
): boolean {
  const target = unwrap(expression);
  if (target.type === 'ObjectExpression') {
    return !isNullPrototypeObjectLiteral(target);
  }
  if (target.type !== 'Identifier') return false;

  const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
  if (variable === null || variable.defs.length === 0 || seen.has(variable)) return false;
  seen.add(variable);

  for (const definition of variable.defs) {
    if (definition.type !== 'Variable' || definition.node.type !== 'VariableDeclarator') {
      return false;
    }
    const init = definition.node.init;
    if (init === null) return false;
    if (!isPlainRecordInitializer(sourceCode, init, seen)) return false;
  }
  return true;
}

function isProvablyPlainRecordTarget(
  sourceCode: SourceCode,
  expression: ESTree.Expression
): boolean {
  return isPlainRecordInitializer(sourceCode, expression);
}

function resolveKeyBinding(sourceCode: SourceCode, expression: ESTree.Expression): Variable | null {
  const target = unwrap(expression);
  if (target.type !== 'Identifier') return null;
  return resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
}

function isKeyReference(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  key: Variable
): boolean {
  const target = unwrap(expression);
  if (target.type !== 'Identifier') return false;
  return resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference) === key;
}

function isTrustedPredicateVariable(variable: Variable): boolean {
  return variable.defs.every(definition => {
    if (definition.type !== 'FunctionName') return false;
    const node = definition.node as unknown as { readonly body?: unknown };
    return node.body === null || node.body === undefined;
  });
}

function evaluateKeyTest(sourceCode: SourceCode, test: ESTree.Expression, key: Variable): Safety {
  const target = unwrap(test);

  if (target.type === 'UnaryExpression' && target.operator === '!') {
    const inner = evaluateKeyTest(sourceCode, target.argument, key);
    return { whenTrue: inner.whenFalse, whenFalse: inner.whenTrue };
  }

  if (target.type === 'LogicalExpression') {
    const left = evaluateKeyTest(sourceCode, target.left, key);
    const right = evaluateKeyTest(sourceCode, target.right, key);
    if (target.operator === '&&') {
      return {
        whenTrue: left.whenTrue || right.whenTrue,
        whenFalse: left.whenFalse && right.whenFalse,
      };
    }
    if (target.operator === '||') {
      return {
        whenTrue: left.whenTrue && right.whenTrue,
        whenFalse: left.whenFalse || right.whenFalse,
      };
    }
    return UNKNOWN_SAFETY;
  }

  if (target.type === 'BinaryExpression') {
    const operator = target.operator;
    if (operator !== '===' && operator !== '!==' && operator !== '==' && operator !== '!=') {
      return UNKNOWN_SAFETY;
    }
    const leftKey = isKeyReference(sourceCode, target.left, key);
    const rightKey = isKeyReference(sourceCode, target.right, key);
    let literal: ESTree.Expression | null = null;
    if (leftKey) literal = target.right;
    else if (rightKey) literal = target.left;
    if (literal === null) return UNKNOWN_SAFETY;
    const literalValue = unwrap(literal);
    if (literalValue.type !== 'Literal' || literalValue.value !== '__proto__') {
      return UNKNOWN_SAFETY;
    }
    const isEqual = operator === '===' || operator === '==';
    return isEqual ? { whenTrue: false, whenFalse: true } : { whenTrue: true, whenFalse: false };
  }

  if (target.type === 'CallExpression') {
    const callee = unwrap(target.callee);
    if (callee.type !== 'Identifier') return UNKNOWN_SAFETY;
    const name = callee.name;
    if (!SAFE_KEY_PREDICATES.has(name) && !PROTOTYPE_KEY_PREDICATES.has(name)) {
      return UNKNOWN_SAFETY;
    }
    const calleeVariable = resolveVariable(
      sourceCode,
      callee as unknown as ESTree.IdentifierReference
    );
    if (calleeVariable !== null && !isTrustedPredicateVariable(calleeVariable)) {
      return UNKNOWN_SAFETY;
    }
    const argument = target.arguments[0];
    if (
      argument === undefined ||
      argument.type === 'SpreadElement' ||
      !isKeyReference(sourceCode, argument, key)
    ) {
      return UNKNOWN_SAFETY;
    }
    if (SAFE_KEY_PREDICATES.has(name)) {
      return { whenTrue: true, whenFalse: false };
    }
    return { whenTrue: false, whenFalse: true };
  }

  return UNKNOWN_SAFETY;
}

function alwaysExits(statement: ESTree.Node): boolean {
  switch (statement.type) {
    case 'ReturnStatement':
    case 'ThrowStatement':
    case 'ContinueStatement':
    case 'BreakStatement':
      return true;
    case 'BlockStatement':
      return statement.body.some(alwaysExits);
    case 'IfStatement':
      return (
        statement.alternate !== null &&
        statement.alternate !== undefined &&
        alwaysExits(statement.consequent) &&
        alwaysExits(statement.alternate)
      );
    default:
      return false;
  }
}

function statementLeavesKeySafeAfter(
  sourceCode: SourceCode,
  statement: ESTree.Node,
  key: Variable
): boolean {
  if (statement.type !== 'IfStatement') return false;
  const safety = evaluateKeyTest(sourceCode, statement.test, key);
  if (alwaysExits(statement.consequent) && safety.whenFalse) return true;
  if (
    statement.alternate !== null &&
    statement.alternate !== undefined &&
    alwaysExits(statement.alternate) &&
    safety.whenTrue
  ) {
    return true;
  }
  return false;
}

function isFunctionNode(node: ESTree.Node): boolean {
  return (
    node.type === 'FunctionDeclaration' ||
    node.type === 'FunctionExpression' ||
    node.type === 'ArrowFunctionExpression'
  );
}

function keyBindingIsStableBetween(
  key: Variable,
  guardNode: ESTree.Node,
  writeNode: ESTree.Node
): boolean {
  const guardStart = nodeStart(guardNode);
  const writeStart = nodeStart(writeNode);
  if (guardStart === null || writeStart === null) return false;

  // A guard outside a loop only holds for the first iteration. Extend the
  // scan window through the end of any enclosing loop that starts after the
  // guard, since a reassignment later in the loop can affect the next write.
  let scanEnd = writeStart;
  let ancestor = writeNode.parent;
  while (ancestor !== null && ancestor !== undefined) {
    const ancestorStart = nodeStart(ancestor);
    if (ancestorStart === null) return false;
    if (ancestorStart < guardStart) break;
    if (isLoopNode(ancestor)) {
      const loopEnd = nodeEnd(ancestor);
      if (loopEnd === null) return false;
      if (loopEnd > scanEnd) scanEnd = loopEnd;
    }
    ancestor = ancestor.parent;
  }

  return !key.references.some(reference => {
    if (!reference.isWrite() || reference.init) return false;
    const referenceStart = nodeStart(reference.identifier as ESTree.Node);
    if (referenceStart === null) return true;
    return referenceStart >= guardStart && referenceStart < scanEnd;
  });
}

function hasSafeGuard(
  sourceCode: SourceCode,
  member: ESTree.MemberExpression,
  key: Variable
): boolean {
  let current: ESTree.Node = member;
  for (;;) {
    const parent = current.parent;
    if (parent === null || parent === undefined) return false;
    if (isFunctionNode(parent)) return false;

    if (parent.type === 'BlockStatement' || parent.type === 'Program') {
      const body = parent.body;
      const index = body.indexOf(current as ESTree.Statement);
      if (index !== -1) {
        for (let position = 0; position < index; position += 1) {
          const statement = body[position];
          if (
            statement !== undefined &&
            statementLeavesKeySafeAfter(sourceCode, statement, key) &&
            keyBindingIsStableBetween(key, statement, member)
          ) {
            return true;
          }
        }
      }
    } else if (parent.type === 'IfStatement') {
      const safety = evaluateKeyTest(sourceCode, parent.test, key);
      if (
        parent.consequent === current &&
        safety.whenTrue &&
        keyBindingIsStableBetween(key, parent.test, member)
      ) {
        return true;
      }
      if (
        parent.alternate === current &&
        safety.whenFalse &&
        keyBindingIsStableBetween(key, parent.test, member)
      ) {
        return true;
      }
    } else if (parent.type === 'ConditionalExpression') {
      const safety = evaluateKeyTest(sourceCode, parent.test, key);
      if (
        parent.consequent === current &&
        safety.whenTrue &&
        keyBindingIsStableBetween(key, parent.test, member)
      ) {
        return true;
      }
      if (
        parent.alternate === current &&
        safety.whenFalse &&
        keyBindingIsStableBetween(key, parent.test, member)
      ) {
        return true;
      }
    } else if (
      parent.type === 'LogicalExpression' &&
      parent.operator === '&&' &&
      parent.right === current
    ) {
      if (
        evaluateKeyTest(sourceCode, parent.left, key).whenTrue &&
        keyBindingIsStableBetween(key, parent.left, member)
      ) {
        return true;
      }
    }

    current = parent;
  }
}

function isUnsafeComputedWrite(sourceCode: SourceCode, member: ESTree.MemberExpression): boolean {
  if (!member.computed) return false;
  if (!isProvablyPlainRecordTarget(sourceCode, member.object)) return false;

  const property = member.property;
  if (property.type === 'PrivateIdentifier') return false;
  const staticKey = staticKeyName(property);
  if (staticKey !== null) return staticKey === '__proto__';

  const key = resolveKeyBinding(sourceCode, property);
  if (key === null) return true;
  return !hasSafeGuard(sourceCode, member, key);
}

function visitAssignmentTarget(
  node: ESTree.Node,
  checkMember: (member: ESTree.MemberExpression) => void
): void {
  const target =
    node.type === 'ParenthesizedExpression' ||
    node.type === 'ChainExpression' ||
    node.type === 'TSAsExpression' ||
    node.type === 'TSTypeAssertion' ||
    node.type === 'TSNonNullExpression' ||
    node.type === 'TSSatisfiesExpression'
      ? (unwrap(node as unknown as ESTree.Expression) as unknown as ESTree.Node)
      : node;

  switch (target.type) {
    case 'MemberExpression':
      checkMember(target);
      return;
    case 'ArrayPattern':
      for (const element of target.elements) {
        if (element !== null) {
          visitAssignmentTarget(element as unknown as ESTree.Node, checkMember);
        }
      }
      return;
    case 'ObjectPattern':
      for (const property of target.properties) {
        if (property.type === 'RestElement') {
          visitAssignmentTarget(property.argument as unknown as ESTree.Node, checkMember);
        } else if (property.type === 'Property') {
          visitAssignmentTarget(
            (property as ESTree.ObjectProperty).value as unknown as ESTree.Node,
            checkMember
          );
        }
      }
      return;
    case 'AssignmentPattern':
      visitAssignmentTarget(target.left as unknown as ESTree.Node, checkMember);
      return;
    case 'RestElement':
      visitAssignmentTarget(target.argument as unknown as ESTree.Node, checkMember);
      return;
    default:
      return;
  }
}

/**
 * Disallow unguarded computed-key writes on provably plain object records.
 * Assigning through `record[key]` routes a `__proto__` key to the prototype
 * setter instead of creating an own data property, which mutates the target's
 * prototype. Static safe keys, guarded writes, and non-plain targets are
 * accepted.
 */
export const requirePrototypeSafeKeyWriteRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require computed-key writes on plain object records to guard against a `__proto__` key (or use Object.defineProperty) so the write cannot mutate the target prototype.',
    },
    messages: {
      requirePrototypeSafeKeyWrite:
        'Computed write through `{{key}}` on a plain object record can mutate the target prototype when the key is `__proto__`. Guard with an explicit `__proto__` check and use Object.defineProperty, or use a null-prototype record.',
    },
  },
  createOnce(context) {
    const checkMember = (member: ESTree.MemberExpression) => {
      if (!isUnsafeComputedWrite(context.sourceCode, member)) return;
      const property = member.property;
      context.report({
        node: property as ESTree.Node,
        messageId: 'requirePrototypeSafeKeyWrite',
        data: { key: context.sourceCode.getText(property) },
      });
    };

    return {
      AssignmentExpression(node) {
        visitAssignmentTarget(node.left as unknown as ESTree.Node, checkMember);
      },
      UpdateExpression(node) {
        const argument = unwrap(node.argument);
        if (argument.type === 'MemberExpression') checkMember(argument);
      },
      ForInStatement(node) {
        visitAssignmentTarget(node.left as unknown as ESTree.Node, checkMember);
      },
      ForOfStatement(node) {
        visitAssignmentTarget(node.left as unknown as ESTree.Node, checkMember);
      },
    };
  },
});
