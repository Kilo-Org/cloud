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
  readonly nameLiterals: Set<string>;
  readonly opaqueNodes: ESTree.Node[];
};

type EvaluationScenario = {
  readonly errorValue: boolean;
  readonly domValue: boolean;
  readonly nameValue: string;
  readonly values: ReadonlyMap<ESTree.Node, boolean>;
};

type EvaluatedValue = boolean | string | undefined;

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
  if (target.type === 'Literal') {
    if (typeof target.value === 'string' || typeof target.value === 'boolean') return;
    atoms.opaqueNodes.push(target);
    return;
  }
  if (target.type === 'TemplateLiteral') {
    if (stringLiteralValue(target as unknown as ESTree.Expression) !== null) return;
    atoms.opaqueNodes.push(target);
    return;
  }
  if (target.type === 'ConditionalExpression') {
    collectTargetAtoms(sourceCode, target.test as ESTree.Expression, targetKey, atoms);
    collectTargetAtoms(sourceCode, target.consequent as ESTree.Expression, targetKey, atoms);
    collectTargetAtoms(sourceCode, target.alternate as ESTree.Expression, targetKey, atoms);
    return;
  }
  if (target.type === 'MemberExpression') {
    const access = getNameAccess(sourceCode, target as unknown as ESTree.Expression);
    if (access !== null && access.targetKey === targetKey) return;
    atoms.opaqueNodes.push(target);
    return;
  }
  const check = getInstanceofCheck(sourceCode, target);
  if (check !== null) {
    if (check.targetKey === targetKey) return;
    atoms.opaqueNodes.push(target);
    return;
  }
  const comparison = getNameComparison(sourceCode, target);
  if (comparison !== null && comparison.targetKey === targetKey) {
    atoms.nameLiterals.add(comparison.errorName);
    return;
  }
  if (target.type === 'BinaryExpression' && EQUALITY_OPERATORS.has(target.operator)) {
    const left = unwrap(target.left as ESTree.Expression);
    const right = unwrap(target.right as ESTree.Expression);
    if (left.type === 'ConditionalExpression' || right.type === 'ConditionalExpression') {
      collectTargetAtoms(sourceCode, left, targetKey, atoms);
      collectTargetAtoms(sourceCode, right, targetKey, atoms);
      return;
    }
  }
  atoms.opaqueNodes.push(target);
}

function toBoolean(value: EvaluatedValue): boolean {
  return typeof value === 'string' ? value.length > 0 : Boolean(value);
}

function evaluateValue(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  targetKey: string,
  scenario: EvaluationScenario
): EvaluatedValue {
  const target = unwrap(expression);
  if (target.type === 'LogicalExpression') {
    if (target.operator !== '&&' && target.operator !== '||') {
      return scenario.values.get(target);
    }
    const left = toBoolean(
      evaluateValue(sourceCode, target.left as ESTree.Expression, targetKey, scenario)
    );
    if (target.operator === '&&' && !left) return false;
    if (target.operator === '||' && left) return true;
    return toBoolean(
      evaluateValue(sourceCode, target.right as ESTree.Expression, targetKey, scenario)
    );
  }
  if (target.type === 'UnaryExpression' && target.operator === '!') {
    return !toBoolean(
      evaluateValue(sourceCode, target.argument as ESTree.Expression, targetKey, scenario)
    );
  }
  if (target.type === 'Literal') {
    if (typeof target.value === 'string' || typeof target.value === 'boolean') {
      return target.value;
    }
    return scenario.values.get(target);
  }
  if (target.type === 'TemplateLiteral') {
    const value = stringLiteralValue(target as unknown as ESTree.Expression);
    if (value !== null) return value;
    return scenario.values.get(target);
  }
  if (target.type === 'ConditionalExpression') {
    const test = toBoolean(
      evaluateValue(sourceCode, target.test as ESTree.Expression, targetKey, scenario)
    );
    return evaluateValue(
      sourceCode,
      (test ? target.consequent : target.alternate) as ESTree.Expression,
      targetKey,
      scenario
    );
  }
  if (target.type === 'MemberExpression') {
    const access = getNameAccess(sourceCode, target as unknown as ESTree.Expression);
    if (access !== null && access.targetKey === targetKey) return scenario.nameValue;
    return scenario.values.get(target);
  }
  if (target.type === 'BinaryExpression') {
    const check = getInstanceofCheck(sourceCode, target as unknown as ESTree.Expression);
    if (check !== null) {
      if (check.targetKey !== targetKey) return scenario.values.get(target);
      return check.constructorName === 'Error' ? scenario.errorValue : scenario.domValue;
    }
    if (EQUALITY_OPERATORS.has(target.operator)) {
      if (scenario.values.has(target)) return scenario.values.get(target);
      const left = evaluateValue(sourceCode, target.left as ESTree.Expression, targetKey, scenario);
      const right = evaluateValue(
        sourceCode,
        target.right as ESTree.Expression,
        targetKey,
        scenario
      );
      if (
        (typeof left === 'string' && typeof right === 'string') ||
        (typeof left === 'boolean' && typeof right === 'boolean')
      ) {
        const equal = left === right;
        return target.operator === '===' || target.operator === '==' ? equal : !equal;
      }
      return scenario.values.get(target) ?? false;
    }
    return scenario.values.get(target);
  }
  return scenario.values.get(target);
}

function evaluateBooleanScenario(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  targetKey: string,
  errorValue: boolean,
  domValue: boolean,
  nameValue: string,
  values: ReadonlyMap<ESTree.Node, boolean>
): boolean {
  const value = evaluateValue(sourceCode, expression, targetKey, {
    errorValue,
    domValue,
    nameValue,
    values,
  });
  return toBoolean(value);
}

function expressionHasErrorOnlyNameCheck(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  targetKey: string,
  atoms: TargetAtoms
): boolean {
  if (atoms.nameLiterals.size === 0) return false;
  if (atoms.opaqueNodes.length > MAX_TRUTH_TABLE_ATOMS) return false;
  const nameValues = [...atoms.nameLiterals];
  const actualNameCount = nameValues.length;
  let otherName = '';
  while (atoms.nameLiterals.has(otherName)) otherName += '_';
  nameValues.push(otherName);
  const totalAssignments = 1 << atoms.opaqueNodes.length;
  for (let mask = 0; mask < totalAssignments; mask += 1) {
    const values = new Map<ESTree.Node, boolean>();
    atoms.opaqueNodes.forEach((node, atomIndex) => {
      values.set(node, (mask & (1 << atomIndex)) !== 0);
    });
    const domResults = nameValues.map(nameValue =>
      evaluateBooleanScenario(sourceCode, expression, targetKey, false, true, nameValue, values)
    );
    for (const errorDomValue of [false, true]) {
      const errorResults = nameValues.map(nameValue =>
        evaluateBooleanScenario(
          sourceCode,
          expression,
          targetKey,
          true,
          errorDomValue,
          nameValue,
          values
        )
      );
      if (errorResults.every(result => result === errorResults[0])) continue;
      for (let index = 0; index < actualNameCount; index += 1) {
        if (errorResults[index] !== domResults[index]) return true;
      }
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

type ConditionalComparison = {
  readonly comparisonNode: ESTree.BinaryExpression;
  readonly errorName: string;
};

function findConditionalComparison(
  node: ESTree.ConditionalExpression
): ConditionalComparison | null {
  let current: ESTree.Node = node;
  let parent = node.parent;
  while (parent !== undefined && isTransparentWrapper(parent, current)) {
    current = parent;
    parent = parent.parent;
  }
  if (parent === undefined || parent.type !== 'BinaryExpression') return null;
  const binary = parent as ESTree.BinaryExpression;
  if (!EQUALITY_OPERATORS.has(binary.operator)) return null;
  const other =
    binary.left === current
      ? (binary.right as ESTree.Expression)
      : binary.right === current
        ? (binary.left as ESTree.Expression)
        : null;
  if (other === null) return null;
  const value = stringLiteralValue(other);
  if (value === null || !ABORT_TIMEOUT_ERROR_NAMES.has(value)) return null;
  return { comparisonNode: binary, errorName: value };
}

function findEnclosingBooleanExpression(start: ESTree.Expression): ESTree.Expression {
  let current = start;
  for (;;) {
    const parent = current.parent;
    if (parent === undefined) return current;
    if (
      parent.type === 'LogicalExpression' &&
      (parent.operator === '&&' || parent.operator === '||') &&
      ((parent.left as ESTree.Node) === current || (parent.right as ESTree.Node) === current)
    ) {
      current = parent as ESTree.Expression;
      continue;
    }
    if (
      parent.type === 'UnaryExpression' &&
      (parent as ESTree.UnaryExpression).operator === '!' &&
      (parent.argument as ESTree.Node) === current
    ) {
      current = parent as ESTree.Expression;
      continue;
    }
    if (isTransparentWrapper(parent, current)) {
      current = parent as ESTree.Expression;
      continue;
    }
    return current;
  }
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
          const atoms: TargetAtoms = { nameLiterals: new Set(), opaqueNodes: [] };
          collectTargetAtoms(sourceCode, expression, targetKey, atoms);
          if (!expressionHasErrorOnlyNameCheck(sourceCode, expression, targetKey, atoms)) continue;
          context.report({ node: errorNode, messageId: 'noErrorOnlyAbortTimeoutCheck' });
        }
      },
      ConditionalExpression(node) {
        const sourceCode = context.sourceCode;
        const consequent = node.consequent as ESTree.Expression;
        const nameAccess = getNameAccess(sourceCode, consequent);
        if (nameAccess === null) return;
        const comparison = findConditionalComparison(node);
        if (comparison === null) return;
        const targetKey = nameAccess.targetKey;
        const test = node.test as ESTree.Expression;
        const errorTargets = new Map<string, ESTree.BinaryExpression>();
        collectErrorTargets(sourceCode, test, errorTargets, false);
        const errorNode = errorTargets.get(targetKey);
        if (errorNode === undefined) return;
        const enclosing = findEnclosingBooleanExpression(
          comparison.comparisonNode as ESTree.Expression
        );
        const atoms: TargetAtoms = {
          nameLiterals: new Set([comparison.errorName]),
          opaqueNodes: [],
        };
        collectTargetAtoms(sourceCode, enclosing, targetKey, atoms);
        if (!expressionHasErrorOnlyNameCheck(sourceCode, enclosing, targetKey, atoms)) return;
        context.report({ node: errorNode, messageId: 'noErrorOnlyAbortTimeoutCheck' });
      },
    };
  },
});
