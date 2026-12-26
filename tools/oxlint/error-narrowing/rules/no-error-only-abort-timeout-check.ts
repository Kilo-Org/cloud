import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

const ABORT_TIMEOUT_ERROR_NAMES = new Set(['TimeoutError', 'AbortError']);
const EQUALITY_OPERATORS = new Set(['===', '!==', '==', '!=']);
const USER_DEFINITION_TYPES = new Set([
  'Variable',
  'Parameter',
  'FunctionName',
  'ClassName',
  'ImportBinding',
  'CatchClause',
]);
const MAX_TRUTH_TABLE_ATOMS = 12;

type ConstructorName = 'Error' | 'DOMException';

type InstanceofCheck = {
  readonly constructorName: ConstructorName;
  readonly targetKey: string;
  readonly node: ESTree.BinaryExpression;
};

type NameAccess = {
  readonly targetKey: string;
};

type NameComparison = {
  readonly targetKey: string;
  readonly errorName: string;
};

type TargetAtoms = {
  errorNode: ESTree.BinaryExpression | null;
  readonly nameNodes: ESTree.Node[];
  readonly opaqueNodes: ESTree.Node[];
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
    const cooked = quasi.value.cooked;
    return typeof cooked === 'string' ? cooked : null;
  }
  return null;
}

function stringLiteralValue(expression: ESTree.Expression): string | null {
  const target = unwrap(expression);
  if (target.type === 'Literal' && typeof target.value === 'string') {
    return target.value;
  }
  if (
    target.type === 'TemplateLiteral' &&
    target.expressions.length === 0 &&
    target.quasis.length === 1
  ) {
    const quasi = target.quasis[0];
    if (quasi === undefined) return null;
    const cooked = quasi.value.cooked;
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

function isGlobalConstructor(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  name: ConstructorName
): boolean {
  const target = unwrap(expression);
  if (isGlobalIdentifier(sourceCode, target, name)) return true;
  if (target.type !== 'MemberExpression') return false;
  if (memberPropertyName(target) !== name) return false;
  return isGlobalIdentifier(sourceCode, target.object as ESTree.Expression, 'globalThis');
}

function getInstanceofCheck(
  sourceCode: SourceCode,
  expression: ESTree.Expression
): InstanceofCheck | null {
  const target = unwrap(expression);
  if (target.type !== 'BinaryExpression' || target.operator !== 'instanceof') return null;
  const right = target.right as ESTree.Expression;
  let constructorName: ConstructorName | null = null;
  if (isGlobalConstructor(sourceCode, right, 'Error')) {
    constructorName = 'Error';
  } else if (isGlobalConstructor(sourceCode, right, 'DOMException')) {
    constructorName = 'DOMException';
  }
  if (constructorName === null) return null;
  const left = unwrap(target.left as ESTree.Expression);
  return {
    constructorName,
    targetKey: sourceCode.getText(left),
    node: target,
  };
}

function getNameAccess(sourceCode: SourceCode, expression: ESTree.Expression): NameAccess | null {
  const target = unwrap(expression);
  if (target.type !== 'MemberExpression') return null;
  if (memberPropertyName(target) !== 'name') return null;
  const object = unwrap(target.object as ESTree.Expression);
  return { targetKey: sourceCode.getText(object) };
}

function getNameComparison(
  sourceCode: SourceCode,
  expression: ESTree.Expression
): NameComparison | null {
  const target = unwrap(expression);
  if (target.type !== 'BinaryExpression' || !EQUALITY_OPERATORS.has(target.operator)) return null;
  const leftAccess = getNameAccess(sourceCode, target.left as ESTree.Expression);
  if (leftAccess !== null) {
    const value = stringLiteralValue(target.right as ESTree.Expression);
    if (value !== null && ABORT_TIMEOUT_ERROR_NAMES.has(value)) {
      return { targetKey: leftAccess.targetKey, errorName: value };
    }
  }
  const rightAccess = getNameAccess(sourceCode, target.right as ESTree.Expression);
  if (rightAccess !== null) {
    const value = stringLiteralValue(target.left as ESTree.Expression);
    if (value !== null && ABORT_TIMEOUT_ERROR_NAMES.has(value)) {
      return { targetKey: rightAccess.targetKey, errorName: value };
    }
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
      return (parent as { expression?: ESTree.Node }).expression === child;
    default:
      return false;
  }
}

function expressionContainsDOMExceptionCheck(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  targetKey: string
): boolean {
  const target = unwrap(expression);
  if (target.type === 'LogicalExpression') {
    if (target.operator !== '&&' && target.operator !== '||') return false;
    return (
      expressionContainsDOMExceptionCheck(
        sourceCode,
        target.left as ESTree.Expression,
        targetKey
      ) ||
      expressionContainsDOMExceptionCheck(sourceCode, target.right as ESTree.Expression, targetKey)
    );
  }
  if (target.type === 'UnaryExpression') {
    return (
      target.operator === '!' &&
      expressionContainsDOMExceptionCheck(
        sourceCode,
        target.argument as ESTree.Expression,
        targetKey
      )
    );
  }
  if (target.type === 'ConditionalExpression') {
    return (
      expressionContainsDOMExceptionCheck(
        sourceCode,
        target.test as ESTree.Expression,
        targetKey
      ) ||
      expressionContainsDOMExceptionCheck(
        sourceCode,
        target.consequent as ESTree.Expression,
        targetKey
      ) ||
      expressionContainsDOMExceptionCheck(
        sourceCode,
        target.alternate as ESTree.Expression,
        targetKey
      )
    );
  }
  if (target.type === 'BinaryExpression') {
    const check = getInstanceofCheck(sourceCode, target);
    if (check !== null) {
      return check.constructorName === 'DOMException' && check.targetKey === targetKey;
    }
    return (
      expressionContainsDOMExceptionCheck(
        sourceCode,
        target.left as ESTree.Expression,
        targetKey
      ) ||
      expressionContainsDOMExceptionCheck(sourceCode, target.right as ESTree.Expression, targetKey)
    );
  }
  return false;
}

function collectErrorTargets(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  targets: Map<string, ESTree.BinaryExpression>,
  throughNegation: boolean
): void {
  const target = unwrap(expression);
  if (target.type === 'LogicalExpression') {
    if (target.operator !== '&&' && target.operator !== '||') return;
    collectErrorTargets(sourceCode, target.left as ESTree.Expression, targets, throughNegation);
    collectErrorTargets(sourceCode, target.right as ESTree.Expression, targets, throughNegation);
    return;
  }
  if (target.type === 'UnaryExpression') {
    if (throughNegation && target.operator === '!') {
      collectErrorTargets(
        sourceCode,
        target.argument as ESTree.Expression,
        targets,
        throughNegation
      );
    }
    return;
  }
  const check = getInstanceofCheck(sourceCode, target);
  if (check !== null && check.constructorName === 'Error' && !targets.has(check.targetKey)) {
    targets.set(check.targetKey, check.node);
  }
}

function collectTargetAtoms(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  targetKey: string,
  atoms: TargetAtoms
): void {
  const target = unwrap(expression);
  if (target.type === 'LogicalExpression') {
    if (target.operator === '&&' || target.operator === '||') {
      collectTargetAtoms(sourceCode, target.left as ESTree.Expression, targetKey, atoms);
      collectTargetAtoms(sourceCode, target.right as ESTree.Expression, targetKey, atoms);
      return;
    }
    atoms.opaqueNodes.push(target);
    return;
  }
  if (target.type === 'UnaryExpression' && target.operator === '!') {
    collectTargetAtoms(sourceCode, target.argument as ESTree.Expression, targetKey, atoms);
    return;
  }
  if (target.type === 'Literal' && typeof target.value === 'boolean') return;
  const check = getInstanceofCheck(sourceCode, target);
  if (check !== null) {
    if (check.constructorName === 'Error' && check.targetKey === targetKey) {
      atoms.errorNode ??= check.node;
    } else {
      atoms.opaqueNodes.push(target);
    }
    return;
  }
  const comparison = getNameComparison(sourceCode, target);
  if (comparison !== null && comparison.targetKey === targetKey) {
    atoms.nameNodes.push(target);
    return;
  }
  atoms.opaqueNodes.push(target);
}

type Assignment = {
  readonly errorValue: boolean;
  readonly values: ReadonlyMap<ESTree.Node, boolean>;
};

function evaluateExpression(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  targetKey: string,
  assignment: Assignment
): boolean {
  const target = unwrap(expression);
  if (target.type === 'LogicalExpression') {
    if (target.operator === '&&') {
      return (
        evaluateExpression(sourceCode, target.left as ESTree.Expression, targetKey, assignment) &&
        evaluateExpression(sourceCode, target.right as ESTree.Expression, targetKey, assignment)
      );
    }
    if (target.operator === '||') {
      return (
        evaluateExpression(sourceCode, target.left as ESTree.Expression, targetKey, assignment) ||
        evaluateExpression(sourceCode, target.right as ESTree.Expression, targetKey, assignment)
      );
    }
    return assignment.values.get(target) ?? false;
  }
  if (target.type === 'UnaryExpression' && target.operator === '!') {
    return !evaluateExpression(
      sourceCode,
      target.argument as ESTree.Expression,
      targetKey,
      assignment
    );
  }
  if (target.type === 'Literal' && typeof target.value === 'boolean') {
    return target.value;
  }
  const check = getInstanceofCheck(sourceCode, target);
  if (check !== null) {
    if (check.constructorName === 'Error' && check.targetKey === targetKey) {
      return assignment.errorValue;
    }
    return assignment.values.get(target) ?? false;
  }
  const comparison = getNameComparison(sourceCode, target);
  if (comparison !== null && comparison.targetKey === targetKey) {
    return assignment.values.get(target) ?? false;
  }
  return assignment.values.get(target) ?? false;
}

function findBlockedNameCheck(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  targetKey: string,
  atoms: TargetAtoms
): boolean {
  for (let index = 0; index < atoms.nameNodes.length; index += 1) {
    const nameNode = atoms.nameNodes[index];
    if (nameNode === undefined) continue;
    const variableNodes: ESTree.Node[] = [];
    for (let other = 0; other < atoms.nameNodes.length; other += 1) {
      if (other === index) continue;
      const otherNode = atoms.nameNodes[other];
      if (otherNode !== undefined) variableNodes.push(otherNode);
    }
    variableNodes.push(...atoms.opaqueNodes);
    if (variableNodes.length > MAX_TRUTH_TABLE_ATOMS) continue;
    const totalAssignments = 1 << variableNodes.length;
    for (let mask = 0; mask < totalAssignments; mask += 1) {
      const values = new Map<ESTree.Node, boolean>();
      variableNodes.forEach((node, atomIndex) => {
        values.set(node, (mask & (1 << atomIndex)) !== 0);
      });
      values.set(nameNode, false);
      const errorFalseNameFalse = evaluateExpression(sourceCode, expression, targetKey, {
        errorValue: false,
        values,
      });
      values.set(nameNode, true);
      const errorFalseNameTrue = evaluateExpression(sourceCode, expression, targetKey, {
        errorValue: false,
        values,
      });
      if (errorFalseNameFalse !== errorFalseNameTrue) continue;
      values.set(nameNode, false);
      const errorTrueNameFalse = evaluateExpression(sourceCode, expression, targetKey, {
        errorValue: true,
        values,
      });
      values.set(nameNode, true);
      const errorTrueNameTrue = evaluateExpression(sourceCode, expression, targetKey, {
        errorValue: true,
        values,
      });
      if (errorTrueNameFalse !== errorTrueNameTrue) return true;
    }
  }
  return false;
}

function hasEnclosingLogicalExpression(node: ESTree.Node): boolean {
  let current = node;
  let parent = node.parent;
  for (;;) {
    if (parent === undefined) return false;
    if (parent.type === 'LogicalExpression') return true;
    if (parent.type === 'UnaryExpression' && (parent as ESTree.UnaryExpression).operator === '!') {
      current = parent;
      parent = parent.parent;
      continue;
    }
    if (isTransparentWrapper(parent, current)) {
      current = parent;
      parent = parent.parent;
      continue;
    }
    return false;
  }
}

function parentComparesConditionalToTarget(node: ESTree.ConditionalExpression): boolean {
  let current: ESTree.Node = node;
  let parent = node.parent;
  while (parent !== undefined && isTransparentWrapper(parent, current)) {
    current = parent;
    parent = parent.parent;
  }
  if (parent === undefined || parent.type !== 'BinaryExpression') return false;
  const binary = parent as ESTree.BinaryExpression;
  if (!EQUALITY_OPERATORS.has(binary.operator)) return false;
  const other =
    binary.left === current
      ? (binary.right as ESTree.Expression)
      : binary.right === current
        ? (binary.left as ESTree.Expression)
        : null;
  if (other === null) return false;
  const value = stringLiteralValue(other);
  return value !== null && ABORT_TIMEOUT_ERROR_NAMES.has(value);
}

/**
 * Forbid checking `.name` for TimeoutError or AbortError behind an Error-only
 * `instanceof` guard. A DOMException is not an Error in every runtime, so the
 * guard must accept DOMException as well or the timeout/abort check misses it.
 */
export const noErrorOnlyAbortTimeoutCheckRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Forbid Error-only instanceof narrowing before TimeoutError or AbortError .name checks; accept DOMException as well.',
    },
    messages: {
      noErrorOnlyAbortTimeoutCheck:
        'Accept both DOMException and Error before checking .name for TimeoutError or AbortError; an Error-only guard misses DOMException instances.',
    },
  },
  createOnce(context) {
    return {
      LogicalExpression(node) {
        if (hasEnclosingLogicalExpression(node)) return;
        const sourceCode = context.sourceCode;
        const expression = node as ESTree.Expression;
        const errorTargets = new Map<string, ESTree.BinaryExpression>();
        collectErrorTargets(sourceCode, expression, errorTargets, true);
        for (const [targetKey, errorNode] of errorTargets) {
          if (expressionContainsDOMExceptionCheck(sourceCode, expression, targetKey)) continue;
          const atoms: TargetAtoms = { errorNode: null, nameNodes: [], opaqueNodes: [] };
          collectTargetAtoms(sourceCode, expression, targetKey, atoms);
          if (atoms.errorNode === null || atoms.nameNodes.length === 0) continue;
          if (findBlockedNameCheck(sourceCode, expression, targetKey, atoms)) {
            context.report({ node: errorNode, messageId: 'noErrorOnlyAbortTimeoutCheck' });
          }
        }
      },
      ConditionalExpression(node) {
        const sourceCode = context.sourceCode;
        const test = node.test as ESTree.Expression;
        const errorTargets = new Map<string, ESTree.BinaryExpression>();
        collectErrorTargets(sourceCode, test, errorTargets, false);
        for (const [targetKey, errorNode] of errorTargets) {
          if (expressionContainsDOMExceptionCheck(sourceCode, node, targetKey)) continue;
          const consequent = node.consequent as ESTree.Expression;
          const nameAccess = getNameAccess(sourceCode, consequent);
          if (nameAccess === null || nameAccess.targetKey !== targetKey) continue;
          if (!parentComparesConditionalToTarget(node)) continue;
          context.report({ node: errorNode, messageId: 'noErrorOnlyAbortTimeoutCheck' });
        }
      },
    };
  },
});
