import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

const EQUALITY_OPERATORS = new Set(['===', '!==', '==', '!=']);
const DIRECT_MEMBERSHIP_METHODS = new Set(['includes', 'has', 'indexOf', 'findIndex']);
const CALLBACK_MEMBERSHIP_METHODS = new Set(['find', 'some']);
const USER_DEFINITION_TYPES = new Set([
  'Variable',
  'Parameter',
  'FunctionName',
  'ClassName',
  'ImportBinding',
  'CatchClause',
]);
const MAX_TRUTH_TABLE_ATOMS = 10;

type ConstructorName = 'Error' | 'DOMException';

type InstanceofCheck = {
  readonly constructorName: ConstructorName;
  readonly targetKey: string;
  readonly node: ESTree.BinaryExpression;
};

type ConditionRequirement = {
  readonly expression: ESTree.Expression;
  readonly expected: boolean;
};

type EvaluationScenario = {
  readonly targetKey: string;
  readonly errorValue: boolean;
  readonly domValue: boolean;
  readonly values: ReadonlyMap<ESTree.Node, boolean>;
  readonly forcedTrue: ReadonlySet<ESTree.Node>;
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

function getFunctionParams(node: ESTree.Node): readonly ESTree.Node[] | null {
  switch (node.type) {
    case 'ArrowFunctionExpression':
    case 'FunctionDeclaration':
    case 'FunctionExpression': {
      const functionNode = node as { params?: readonly ESTree.Node[] };
      return functionNode.params ?? null;
    }
    default:
      return null;
  }
}

function isStatementLike(node: ESTree.Node): boolean {
  return (
    node.type.endsWith('Statement') ||
    node.type === 'VariableDeclaration' ||
    node.type === 'Program'
  );
}

function getCalleeProperty(call: ESTree.CallExpression): string | null {
  const callee = unwrap(call.callee as ESTree.Expression);
  if (callee.type !== 'MemberExpression') return null;
  return memberPropertyName(callee);
}

function findDirectMembershipCall(nameNode: ESTree.MemberExpression): ESTree.CallExpression | null {
  let current: ESTree.Node = nameNode;
  let parent = current.parent;
  while (parent !== undefined) {
    if (isTransparentWrapper(parent, current)) {
      current = parent;
      parent = parent.parent;
      continue;
    }
    if (parent.type === 'CallExpression') {
      const call = parent as ESTree.CallExpression;
      const property = getCalleeProperty(call);
      if (
        property !== null &&
        DIRECT_MEMBERSHIP_METHODS.has(property) &&
        call.arguments.some(argument => argument === current)
      ) {
        return call;
      }
    }
    if (getFunctionParams(parent) !== null || isStatementLike(parent)) return null;
    current = parent;
    parent = parent.parent;
  }
  return null;
}

function findCallbackMembershipCall(
  nameNode: ESTree.MemberExpression
): ESTree.CallExpression | null {
  let current: ESTree.Node = nameNode;
  let parent = current.parent;
  let callbackParam: string | null = null;
  while (parent !== undefined) {
    if (isTransparentWrapper(parent, current)) {
      current = parent;
      parent = parent.parent;
      continue;
    }
    if (callbackParam === null && parent.type === 'BinaryExpression') {
      const binary = parent as ESTree.BinaryExpression;
      if (EQUALITY_OPERATORS.has(binary.operator)) {
        const other =
          binary.left === current ? binary.right : binary.right === current ? binary.left : null;
        if (other !== null) {
          const otherTarget = unwrap(other as ESTree.Expression);
          if (otherTarget.type === 'Identifier') callbackParam = otherTarget.name;
        }
      }
    }
    const params = getFunctionParams(parent);
    if (params !== null) {
      if (
        callbackParam !== null &&
        params.some(param => param.type === 'Identifier' && param.name === callbackParam)
      ) {
        let functionNode: ESTree.Node = parent;
        let functionParent = functionNode.parent;
        while (functionParent !== undefined && isTransparentWrapper(functionParent, functionNode)) {
          functionNode = functionParent;
          functionParent = functionNode.parent;
        }
        if (functionParent?.type === 'CallExpression') {
          const call = functionParent as ESTree.CallExpression;
          const property = getCalleeProperty(call);
          if (
            property !== null &&
            CALLBACK_MEMBERSHIP_METHODS.has(property) &&
            call.arguments.some(argument => argument === functionNode)
          ) {
            return call;
          }
        }
      }
      return null;
    }
    if (parent.type === 'Program') return null;
    current = parent;
    parent = parent.parent;
  }
  return null;
}

function findMembershipCall(nameNode: ESTree.MemberExpression): ESTree.CallExpression | null {
  return findDirectMembershipCall(nameNode) ?? findCallbackMembershipCall(nameNode);
}

function statementAlwaysExits(statement: ESTree.Node): boolean {
  switch (statement.type) {
    case 'ReturnStatement':
    case 'ThrowStatement':
    case 'BreakStatement':
    case 'ContinueStatement':
      return true;
    case 'BlockStatement': {
      const block = statement as ESTree.BlockStatement;
      const last = block.body[block.body.length - 1];
      return last !== undefined && statementAlwaysExits(last);
    }
    case 'IfStatement': {
      const ifStatement = statement as ESTree.IfStatement;
      if (ifStatement.alternate === null || ifStatement.alternate === undefined) return false;
      return (
        statementAlwaysExits(ifStatement.consequent) && statementAlwaysExits(ifStatement.alternate)
      );
    }
    default:
      return false;
  }
}

function collectPrecedingEarlyExitConditions(
  statements: readonly ESTree.Node[],
  index: number,
  conditions: ConditionRequirement[]
): void {
  for (let statementIndex = 0; statementIndex < index; statementIndex += 1) {
    const statement = statements[statementIndex];
    if (statement === undefined || statement.type !== 'IfStatement') continue;
    const ifStatement = statement as ESTree.IfStatement;
    const consequentExits = statementAlwaysExits(ifStatement.consequent);
    const alternateExits =
      ifStatement.alternate !== null &&
      ifStatement.alternate !== undefined &&
      statementAlwaysExits(ifStatement.alternate);
    if (consequentExits && !alternateExits) {
      conditions.push({
        expression: ifStatement.test as ESTree.Expression,
        expected: false,
      });
    } else if (alternateExits && !consequentExits) {
      conditions.push({
        expression: ifStatement.test as ESTree.Expression,
        expected: true,
      });
    }
  }
}

function collectBlockConditions(
  block: ESTree.BlockStatement,
  current: ESTree.Node,
  conditions: ConditionRequirement[]
): void {
  const index = block.body.indexOf(current as ESTree.Statement);
  if (index < 0) return;
  collectPrecedingEarlyExitConditions(block.body, index, conditions);
}

function collectInnerConditions(
  memberNode: ESTree.MemberExpression,
  membershipNode: ESTree.CallExpression,
  conditions: ConditionRequirement[]
): void {
  let current: ESTree.Node = memberNode;
  let parent = current.parent;
  while (parent !== undefined && current !== membershipNode) {
    if (isTransparentWrapper(parent, current)) {
      current = parent;
      parent = parent.parent;
      continue;
    }
    if (parent.type === 'LogicalExpression') {
      const logical = parent as ESTree.LogicalExpression;
      if (logical.operator === '&&' && logical.right === current) {
        conditions.push({
          expression: logical.left as ESTree.Expression,
          expected: true,
        });
      } else if (logical.operator === '||' && logical.right === current) {
        conditions.push({
          expression: logical.left as ESTree.Expression,
          expected: false,
        });
      }
      current = parent;
      parent = parent.parent;
      continue;
    }
    if (parent.type === 'ConditionalExpression') {
      const conditional = parent as ESTree.ConditionalExpression;
      if (conditional.consequent === current) {
        conditions.push({
          expression: conditional.test as ESTree.Expression,
          expected: true,
        });
      } else if (conditional.alternate === current) {
        conditions.push({
          expression: conditional.test as ESTree.Expression,
          expected: false,
        });
      }
      current = parent;
      parent = parent.parent;
      continue;
    }
    if (parent.type === 'IfStatement') {
      const ifStatement = parent as ESTree.IfStatement;
      if (ifStatement.consequent === current) {
        conditions.push({
          expression: ifStatement.test as ESTree.Expression,
          expected: true,
        });
      } else if (ifStatement.alternate === current) {
        conditions.push({
          expression: ifStatement.test as ESTree.Expression,
          expected: false,
        });
      }
      current = parent;
      parent = parent.parent;
      continue;
    }
    if (parent.type === 'BlockStatement') {
      collectBlockConditions(parent as ESTree.BlockStatement, current, conditions);
    }
    current = parent;
    parent = parent.parent;
  }
}

function evaluateValue(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  scenario: EvaluationScenario
): boolean {
  const target = unwrap(expression);
  if (scenario.forcedTrue.has(target)) return true;
  switch (target.type) {
    case 'LogicalExpression': {
      const logical = target as ESTree.LogicalExpression;
      if (logical.operator === '&&' || logical.operator === '||') {
        const left = evaluateValue(sourceCode, logical.left as ESTree.Expression, scenario);
        if (logical.operator === '&&' && !left) return false;
        if (logical.operator === '||' && left) return true;
        return evaluateValue(sourceCode, logical.right as ESTree.Expression, scenario);
      }
      return scenario.values.get(target) ?? false;
    }
    case 'UnaryExpression': {
      const unary = target as ESTree.UnaryExpression;
      if (unary.operator === '!') {
        return !evaluateValue(sourceCode, unary.argument as ESTree.Expression, scenario);
      }
      return scenario.values.get(target) ?? false;
    }
    case 'ConditionalExpression': {
      const conditional = target as ESTree.ConditionalExpression;
      const test = evaluateValue(sourceCode, conditional.test as ESTree.Expression, scenario);
      return evaluateValue(
        sourceCode,
        (test ? conditional.consequent : conditional.alternate) as ESTree.Expression,
        scenario
      );
    }
    case 'BinaryExpression': {
      const check = getInstanceofCheck(sourceCode, target as unknown as ESTree.Expression);
      if (check !== null && check.targetKey === scenario.targetKey) {
        return check.constructorName === 'Error' ? scenario.errorValue : scenario.domValue;
      }
      return scenario.values.get(target) ?? false;
    }
    case 'Literal':
      if (typeof target.value === 'boolean') return target.value;
      if (typeof target.value === 'string') return target.value.length > 0;
      if (typeof target.value === 'number') return target.value !== 0;
      return scenario.values.get(target) ?? false;
    default:
      return scenario.values.get(target) ?? false;
  }
}

function collectOpaqueAtoms(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  targetKey: string,
  forcedTrue: ReadonlySet<ESTree.Node>,
  atoms: Map<ESTree.Node, number>
): void {
  const target = unwrap(expression);
  if (forcedTrue.has(target)) return;
  switch (target.type) {
    case 'LogicalExpression': {
      const logical = target as ESTree.LogicalExpression;
      if (logical.operator === '&&' || logical.operator === '||') {
        collectOpaqueAtoms(
          sourceCode,
          logical.left as ESTree.Expression,
          targetKey,
          forcedTrue,
          atoms
        );
        collectOpaqueAtoms(
          sourceCode,
          logical.right as ESTree.Expression,
          targetKey,
          forcedTrue,
          atoms
        );
        return;
      }
      atoms.set(target, atoms.size);
      return;
    }
    case 'UnaryExpression': {
      const unary = target as ESTree.UnaryExpression;
      if (unary.operator === '!') {
        collectOpaqueAtoms(
          sourceCode,
          unary.argument as ESTree.Expression,
          targetKey,
          forcedTrue,
          atoms
        );
        return;
      }
      atoms.set(target, atoms.size);
      return;
    }
    case 'ConditionalExpression': {
      const conditional = target as ESTree.ConditionalExpression;
      collectOpaqueAtoms(
        sourceCode,
        conditional.test as ESTree.Expression,
        targetKey,
        forcedTrue,
        atoms
      );
      collectOpaqueAtoms(
        sourceCode,
        conditional.consequent as ESTree.Expression,
        targetKey,
        forcedTrue,
        atoms
      );
      collectOpaqueAtoms(
        sourceCode,
        conditional.alternate as ESTree.Expression,
        targetKey,
        forcedTrue,
        atoms
      );
      return;
    }
    case 'BinaryExpression': {
      const check = getInstanceofCheck(sourceCode, target as unknown as ESTree.Expression);
      if (check !== null && check.targetKey === targetKey) return;
      atoms.set(target, atoms.size);
      return;
    }
    case 'Literal':
      if (
        typeof target.value === 'boolean' ||
        typeof target.value === 'string' ||
        typeof target.value === 'number' ||
        target.value === null ||
        typeof target.value === 'bigint'
      ) {
        return;
      }
      atoms.set(target, atoms.size);
      return;
    default:
      atoms.set(target, atoms.size);
  }
}

function findErrorInstanceofNode(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  targetKey: string
): ESTree.BinaryExpression | null {
  const target = unwrap(expression);
  switch (target.type) {
    case 'LogicalExpression': {
      const logical = target as ESTree.LogicalExpression;
      if (logical.operator === '&&' || logical.operator === '||') {
        return (
          findErrorInstanceofNode(sourceCode, logical.left as ESTree.Expression, targetKey) ??
          findErrorInstanceofNode(sourceCode, logical.right as ESTree.Expression, targetKey)
        );
      }
      return null;
    }
    case 'UnaryExpression': {
      const unary = target as ESTree.UnaryExpression;
      return unary.operator === '!'
        ? findErrorInstanceofNode(sourceCode, unary.argument as ESTree.Expression, targetKey)
        : null;
    }
    case 'ConditionalExpression': {
      const conditional = target as ESTree.ConditionalExpression;
      return (
        findErrorInstanceofNode(sourceCode, conditional.test as ESTree.Expression, targetKey) ??
        findErrorInstanceofNode(
          sourceCode,
          conditional.consequent as ESTree.Expression,
          targetKey
        ) ??
        findErrorInstanceofNode(sourceCode, conditional.alternate as ESTree.Expression, targetKey)
      );
    }
    case 'BinaryExpression': {
      const check = getInstanceofCheck(sourceCode, target as unknown as ESTree.Expression);
      if (check !== null && check.targetKey === targetKey && check.constructorName === 'Error') {
        return check.node;
      }
      return null;
    }
    default:
      return null;
  }
}

function conditionIsErrorOnly(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  expected: boolean,
  targetKey: string,
  forcedTrue: ReadonlySet<ESTree.Node>
): ESTree.BinaryExpression | null {
  const errorCheck = findErrorInstanceofNode(sourceCode, expression, targetKey);
  if (errorCheck === null) return null;
  const atoms = new Map<ESTree.Node, number>();
  collectOpaqueAtoms(sourceCode, expression, targetKey, forcedTrue, atoms);
  if (atoms.size > MAX_TRUTH_TABLE_ATOMS) return null;
  const atomNodes = [...atoms.keys()];
  const totalAssignments = 1 << atomNodes.length;
  for (let mask = 0; mask < totalAssignments; mask += 1) {
    const values = new Map<ESTree.Node, boolean>();
    atomNodes.forEach((node, atomIndex) => {
      values.set(node, (mask & (1 << atomIndex)) !== 0);
    });
    const errorResult = evaluateValue(sourceCode, expression, {
      targetKey,
      errorValue: true,
      domValue: false,
      values,
      forcedTrue,
    });
    if (errorResult !== expected) continue;
    const domResult = evaluateValue(sourceCode, expression, {
      targetKey,
      errorValue: false,
      domValue: true,
      values,
      forcedTrue,
    });
    if (domResult !== expected) return errorCheck;
  }
  return null;
}

function findErrorOnlyGuard(
  sourceCode: SourceCode,
  memberNode: ESTree.MemberExpression,
  membershipNode: ESTree.CallExpression,
  targetKey: string
): ESTree.BinaryExpression | null {
  const innerConditions: ConditionRequirement[] = [];
  collectInnerConditions(memberNode, membershipNode, innerConditions);
  for (const condition of innerConditions) {
    const errorCheck = conditionIsErrorOnly(
      sourceCode,
      condition.expression,
      condition.expected,
      targetKey,
      new Set()
    );
    if (errorCheck !== null) return errorCheck;
  }

  const outerConditions: ConditionRequirement[] = [];
  const forcedTrue = new Set<ESTree.Node>([membershipNode]);
  const checkedExpressions = new Set<ESTree.Node>();
  let current: ESTree.Node = membershipNode;
  let parent = current.parent;
  while (parent !== undefined) {
    if (isTransparentWrapper(parent, current)) {
      current = parent;
      parent = current.parent;
      continue;
    }
    const isBooleanLogical =
      parent.type === 'LogicalExpression' &&
      ((parent as ESTree.LogicalExpression).operator === '&&' ||
        (parent as ESTree.LogicalExpression).operator === '||');
    const isNegation =
      parent.type === 'UnaryExpression' && (parent as ESTree.UnaryExpression).operator === '!';
    if (isBooleanLogical || isNegation) {
      let top: ESTree.Node = parent;
      let topParent = top.parent;
      while (topParent !== undefined) {
        const parentIsBooleanLogical =
          topParent.type === 'LogicalExpression' &&
          ((topParent as ESTree.LogicalExpression).operator === '&&' ||
            (topParent as ESTree.LogicalExpression).operator === '||');
        const parentIsNegation =
          topParent.type === 'UnaryExpression' &&
          (topParent as ESTree.UnaryExpression).operator === '!';
        if (parentIsBooleanLogical || parentIsNegation || isTransparentWrapper(topParent, top)) {
          top = topParent;
          topParent = top.parent;
          continue;
        }
        break;
      }
      if (!checkedExpressions.has(top)) {
        checkedExpressions.add(top);
        const errorCheck = conditionIsErrorOnly(
          sourceCode,
          top as ESTree.Expression,
          true,
          targetKey,
          forcedTrue
        );
        if (errorCheck !== null) return errorCheck;
      }
      current = top;
      parent = top.parent;
      continue;
    }
    if (parent.type === 'ConditionalExpression') {
      const conditional = parent as ESTree.ConditionalExpression;
      if (conditional.test === current) {
        if (!checkedExpressions.has(conditional.test)) {
          checkedExpressions.add(conditional.test);
          const errorCheck = conditionIsErrorOnly(
            sourceCode,
            conditional.test as ESTree.Expression,
            true,
            targetKey,
            forcedTrue
          );
          if (errorCheck !== null) return errorCheck;
        }
      } else if (conditional.consequent === current) {
        outerConditions.push({
          expression: conditional.test as ESTree.Expression,
          expected: true,
        });
      } else if (conditional.alternate === current) {
        outerConditions.push({
          expression: conditional.test as ESTree.Expression,
          expected: false,
        });
      }
      current = parent;
      parent = current.parent;
      continue;
    }
    if (parent.type === 'IfStatement') {
      const ifStatement = parent as ESTree.IfStatement;
      if (ifStatement.test === current) {
        if (!checkedExpressions.has(ifStatement.test)) {
          checkedExpressions.add(ifStatement.test);
          const errorCheck = conditionIsErrorOnly(
            sourceCode,
            ifStatement.test as ESTree.Expression,
            true,
            targetKey,
            forcedTrue
          );
          if (errorCheck !== null) return errorCheck;
        }
      } else if (ifStatement.consequent === current) {
        outerConditions.push({
          expression: ifStatement.test as ESTree.Expression,
          expected: true,
        });
      } else if (ifStatement.alternate === current) {
        outerConditions.push({
          expression: ifStatement.test as ESTree.Expression,
          expected: false,
        });
      }
      current = parent;
      parent = current.parent;
      continue;
    }
    if (parent.type === 'BlockStatement') {
      collectBlockConditions(parent as ESTree.BlockStatement, current, outerConditions);
      current = parent;
      parent = current.parent;
      continue;
    }
    if (getFunctionParams(parent) !== null || parent.type === 'Program') break;
    current = parent;
    parent = current.parent;
  }

  for (const condition of outerConditions) {
    const errorCheck = conditionIsErrorOnly(
      sourceCode,
      condition.expression,
      condition.expected,
      targetKey,
      new Set()
    );
    if (errorCheck !== null) return errorCheck;
  }
  return null;
}

/**
 * Forbid consulting a `.name` allowlist behind an Error-only `instanceof`
 * guard. A DOMException is not an Error in every runtime, so an Error-only
 * guard rejects allowlisted AbortError and TimeoutError DOMExceptions before
 * the allowlist lookup runs.
 */
export const noErrorOnlyAllowlistedErrorClassRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Forbid Error-only instanceof guards around allowlisted .name membership checks; accept DOMException as well.',
    },
    messages: {
      noErrorOnlyAllowlistedErrorClass:
        'Accept both DOMException and Error before consulting a .name allowlist; an Error-only guard misses DOMException names such as AbortError and TimeoutError.',
    },
  },
  createOnce(context) {
    const reportedNodes = new Set<ESTree.Node>();
    return {
      MemberExpression(node) {
        if (memberPropertyName(node) !== 'name') return;
        const object = unwrap(node.object as ESTree.Expression);
        const targetKey = context.sourceCode.getText(object);
        const membershipNode = findMembershipCall(node);
        if (membershipNode === null) return;
        const errorCheck = findErrorOnlyGuard(context.sourceCode, node, membershipNode, targetKey);
        if (errorCheck === null || reportedNodes.has(errorCheck)) return;
        reportedNodes.add(errorCheck);
        context.report({
          node: errorCheck,
          messageId: 'noErrorOnlyAllowlistedErrorClass',
        });
      },
    };
  },
});
