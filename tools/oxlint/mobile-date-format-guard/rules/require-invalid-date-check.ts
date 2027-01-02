import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

type Node = ESTree.Node;
type Expression = ESTree.Expression;

const DATE_HELPERS = new Set(['formatDate', 'formatClockTime', 'formatDeviceClock']);
const DATE_FORMAT_METHODS = new Set(['format', 'formatToParts']);

type GuardEffect = {
  readonly validWhenTrue: boolean;
  readonly validWhenFalse: boolean;
};

const NO_EFFECT: GuardEffect = { validWhenTrue: false, validWhenFalse: false };
const INVALID_CHECK: GuardEffect = { validWhenTrue: false, validWhenFalse: true };
const VALID_CHECK: GuardEffect = { validWhenTrue: true, validWhenFalse: false };

type GuardTarget = {
  readonly name: string;
  readonly variable: Variable | null;
};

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

function memberPropertyName(member: ESTree.MemberExpression): string | null {
  if (!member.computed) {
    return member.property.type === 'Identifier' ? member.property.name : null;
  }
  return member.property.type === 'Literal' && typeof member.property.value === 'string'
    ? member.property.value
    : null;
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

function variableDeclarator(variable: Variable): ESTree.VariableDeclarator | null {
  for (const definition of variable.defs) {
    if (definition.type === 'Variable' && definition.node.type === 'VariableDeclarator') {
      return definition.node;
    }
  }
  return null;
}

function typeIsStringish(type: ESTree.TSType, seen = new Set<ESTree.TSType>()): boolean {
  if (seen.has(type)) return false;
  seen.add(type);
  switch (type.type) {
    case 'TSStringKeyword':
      return true;
    case 'TSLiteralType':
      return type.literal.type === 'Literal' && typeof type.literal.value === 'string';
    case 'TSTypeReference': {
      const name = type.typeName.type === 'Identifier' ? type.typeName.name : null;
      return name === 'String';
    }
    case 'TSUnionType':
      return type.types.some(member => typeIsStringish(member, seen));
    case 'TSIntersectionType':
      return type.types.some(member => typeIsStringish(member, seen));
    case 'TSParenthesizedType':
      return typeIsStringish(type.typeAnnotation, seen);
    default:
      return false;
  }
}

function variableTypeIsStringish(variable: Variable): boolean {
  return variable.identifiers.some(
    identifier =>
      identifier.typeAnnotation != null && typeIsStringish(identifier.typeAnnotation.typeAnnotation)
  );
}

function isDateConstructorCallee(callee: Expression): boolean {
  const target = unwrap(callee);
  if (target.type === 'Identifier') return target.name === 'Date';
  if (target.type !== 'MemberExpression') return false;
  if (memberPropertyName(target) !== 'Date') return false;
  const object = unwrap(target.object as Expression);
  return object.type === 'Identifier' && object.name === 'globalThis';
}

function isIntlDateTimeFormatCallee(callee: Expression): boolean {
  const target = unwrap(callee);
  if (target.type !== 'MemberExpression') return false;
  if (memberPropertyName(target) !== 'DateTimeFormat') return false;
  const object = unwrap(target.object as Expression);
  if (object.type === 'Identifier') return object.name === 'Intl';
  if (object.type !== 'MemberExpression') return false;
  const root = unwrap(object.object as Expression);
  return (
    root.type === 'Identifier' &&
    root.name === 'globalThis' &&
    memberPropertyName(object) === 'Intl'
  );
}

function isStringValued(
  sourceCode: SourceCode,
  expression: Expression,
  visited = new Set<Variable>()
): boolean {
  const target = unwrap(expression);
  switch (target.type) {
    case 'Literal':
      return typeof target.value === 'string';
    case 'TemplateLiteral':
    case 'TaggedTemplateExpression':
      return true;
    case 'BinaryExpression':
      if (target.operator !== '+') return false;
      return (
        isStringValued(sourceCode, target.left as Expression, visited) ||
        isStringValued(sourceCode, target.right as Expression, visited)
      );
    case 'UnaryExpression':
      return target.operator === 'typeof';
    case 'ConditionalExpression':
      return (
        isStringValued(sourceCode, target.consequent, visited) ||
        isStringValued(sourceCode, target.alternate, visited)
      );
    case 'LogicalExpression':
      return (
        isStringValued(sourceCode, target.left, visited) ||
        isStringValued(sourceCode, target.right, visited)
      );
    case 'SequenceExpression': {
      const last = target.expressions[target.expressions.length - 1];
      return last !== undefined && isStringValued(sourceCode, last, visited);
    }
    case 'CallExpression': {
      const callee = unwrap(target.callee);
      if (callee.type === 'Identifier') return callee.name === 'String';
      if (callee.type !== 'MemberExpression') return false;
      const property = memberPropertyName(callee);
      return (
        property === 'toString' ||
        property === 'toISOString' ||
        property === 'toUTCString' ||
        property === 'toDateString' ||
        property === 'toTimeString' ||
        property === 'toLocaleString' ||
        property === 'toLocaleDateString' ||
        property === 'toLocaleTimeString' ||
        property === 'join' ||
        property === 'trim' ||
        property === 'replace' ||
        property === 'replaceAll' ||
        property === 'slice' ||
        property === 'substring'
      );
    }
    case 'Identifier': {
      const variable = resolveVariable(sourceCode, target as ESTree.IdentifierReference);
      if (variable === null || visited.has(variable)) return false;
      const next = new Set(visited);
      next.add(variable);
      if (variableTypeIsStringish(variable)) return true;
      const declarator = variableDeclarator(variable);
      if (declarator?.init == null) return false;
      return isStringValued(sourceCode, declarator.init, next);
    }
    default:
      return false;
  }
}

function isUnsafeDateExpression(
  sourceCode: SourceCode,
  expression: Expression,
  visited = new Set<Variable>()
): boolean {
  const target = unwrap(expression);
  switch (target.type) {
    case 'Literal':
      return typeof target.value === 'string';
    case 'TemplateLiteral':
    case 'TaggedTemplateExpression':
      return true;
    case 'BinaryExpression':
      return target.operator === '+' && isStringValued(sourceCode, target);
    case 'ConditionalExpression':
      return (
        isUnsafeDateExpression(sourceCode, target.consequent, visited) ||
        isUnsafeDateExpression(sourceCode, target.alternate, visited)
      );
    case 'LogicalExpression':
      return (
        isUnsafeDateExpression(sourceCode, target.left, visited) ||
        isUnsafeDateExpression(sourceCode, target.right, visited)
      );
    case 'SequenceExpression': {
      const last = target.expressions[target.expressions.length - 1];
      return last !== undefined && isUnsafeDateExpression(sourceCode, last, visited);
    }
    case 'CallExpression': {
      const callee = unwrap(target.callee);
      if (callee.type === 'Identifier' && callee.name === 'parseTimestamp') return true;
      return isStringValued(sourceCode, target);
    }
    case 'NewExpression': {
      if (!isDateConstructorCallee(target.callee as Expression)) return false;
      if (target.arguments.length !== 1) return false;
      const argument = target.arguments[0];
      if (argument === undefined || argument.type === 'SpreadElement') return false;
      return isUnsafeDateExpression(sourceCode, argument as Expression, visited);
    }
    case 'Identifier': {
      const variable = resolveVariable(sourceCode, target as ESTree.IdentifierReference);
      if (variable === null || visited.has(variable)) return false;
      const next = new Set(visited);
      next.add(variable);
      if (variableTypeIsStringish(variable)) return true;
      const declarator = variableDeclarator(variable);
      if (declarator?.init == null) return false;
      return isUnsafeDateExpression(sourceCode, declarator.init, next);
    }
    default:
      return false;
  }
}

function guardTarget(sourceCode: SourceCode, expression: Expression): GuardTarget | null {
  const target = unwrap(expression);
  if (target.type !== 'Identifier') return null;
  const variable = resolveVariable(sourceCode, target as ESTree.IdentifierReference);
  return { name: target.name, variable };
}

function isTargetReference(
  sourceCode: SourceCode,
  expression: Expression,
  target: GuardTarget
): boolean {
  const node = unwrap(expression);
  if (node.type !== 'Identifier') return false;
  if (target.variable !== null) {
    const variable = resolveVariable(sourceCode, node as ESTree.IdentifierReference);
    if (variable !== null) return variable === target.variable;
  }
  return node.name === target.name;
}

function isTargetGetTimeCall(
  sourceCode: SourceCode,
  expression: Expression,
  target: GuardTarget
): boolean {
  const node = unwrap(expression);
  if (node.type !== 'CallExpression') return false;
  const callee = unwrap(node.callee);
  if (callee.type !== 'MemberExpression') return false;
  if (memberPropertyName(callee) !== 'getTime') return false;
  return isTargetReference(sourceCode, callee.object as Expression, target);
}

function isNumberDateCheck(
  sourceCode: SourceCode,
  node: ESTree.CallExpression,
  property: 'isNaN' | 'isFinite',
  target: GuardTarget
): boolean {
  const callee = unwrap(node.callee);
  if (callee.type !== 'MemberExpression') return false;
  if (memberPropertyName(callee) !== property) return false;
  const object = unwrap(callee.object as Expression);
  if (object.type !== 'Identifier' || object.name !== 'Number') return false;
  const argument = node.arguments[0];
  if (argument === undefined || argument.type === 'SpreadElement') return false;
  return isTargetGetTimeCall(sourceCode, argument as Expression, target);
}

function swapEffect(effect: GuardEffect): GuardEffect {
  return { validWhenTrue: effect.validWhenFalse, validWhenFalse: effect.validWhenTrue };
}

function guardEffect(
  sourceCode: SourceCode,
  expression: Expression,
  target: GuardTarget,
  visited = new Set<Variable>()
): GuardEffect {
  const node = unwrap(expression);
  if (node.type === 'UnaryExpression' && node.operator === '!') {
    return swapEffect(guardEffect(sourceCode, node.argument, target, visited));
  }
  if (node.type === 'CallExpression') {
    if (isNumberDateCheck(sourceCode, node, 'isNaN', target)) return INVALID_CHECK;
    if (isNumberDateCheck(sourceCode, node, 'isFinite', target)) return VALID_CHECK;
    return NO_EFFECT;
  }
  if (node.type === 'LogicalExpression') {
    const left = guardEffect(sourceCode, node.left, target, visited);
    const right = guardEffect(sourceCode, node.right, target, visited);
    if (node.operator === '&&') {
      return {
        validWhenTrue: left.validWhenTrue || right.validWhenTrue,
        validWhenFalse: left.validWhenFalse && (left.validWhenTrue || right.validWhenFalse),
      };
    }
    if (node.operator === '||') {
      return {
        validWhenTrue: left.validWhenTrue && (left.validWhenFalse || right.validWhenTrue),
        validWhenFalse: left.validWhenFalse || right.validWhenFalse,
      };
    }
    return NO_EFFECT;
  }
  if (node.type === 'Identifier') {
    const variable = resolveVariable(sourceCode, node as ESTree.IdentifierReference);
    if (variable === null || visited.has(variable)) return NO_EFFECT;
    const declarator = variableDeclarator(variable);
    if (declarator?.init == null) return NO_EFFECT;
    const next = new Set(visited);
    next.add(variable);
    return guardEffect(sourceCode, declarator.init, target, next);
  }
  return NO_EFFECT;
}

function statementAlwaysTerminates(node: Node | null | undefined): boolean {
  if (node === null || node === undefined) return false;
  switch (node.type) {
    case 'ReturnStatement':
    case 'ThrowStatement':
      return true;
    case 'BlockStatement':
      return node.body.some(statement => statementAlwaysTerminates(statement));
    case 'IfStatement':
      return (
        node.alternate !== null &&
        node.alternate !== undefined &&
        statementAlwaysTerminates(node.consequent) &&
        statementAlwaysTerminates(node.alternate)
      );
    case 'LabeledStatement':
      return statementAlwaysTerminates(node.body);
    case 'TryStatement':
      if (statementAlwaysTerminates(node.finalizer)) return true;
      return (
        statementAlwaysTerminates(node.block) &&
        (node.handler === null || statementAlwaysTerminates(node.handler.body))
      );
    default:
      return false;
  }
}

function ifStatementDominatesAfter(
  sourceCode: SourceCode,
  statement: ESTree.IfStatement,
  target: GuardTarget
): boolean {
  const effect = guardEffect(sourceCode, statement.test as Expression, target);
  if (effect.validWhenFalse && statementAlwaysTerminates(statement.consequent)) return true;
  if (effect.validWhenTrue && statementAlwaysTerminates(statement.alternate)) return true;
  return false;
}

function isFunctionNode(node: Node): boolean {
  return (
    node.type === 'FunctionDeclaration' ||
    node.type === 'FunctionExpression' ||
    node.type === 'ArrowFunctionExpression'
  );
}

function isGuarded(sourceCode: SourceCode, node: Node, target: GuardTarget): boolean {
  let current: Node = node;
  let parent: Node | null = current.parent ?? null;
  while (parent !== null) {
    if (isFunctionNode(parent)) return false;
    if (parent.type === 'ConditionalExpression') {
      const effect = guardEffect(sourceCode, parent.test as Expression, target);
      if (current === parent.consequent && effect.validWhenTrue) return true;
      if (current === parent.alternate && effect.validWhenFalse) return true;
    } else if (parent.type === 'LogicalExpression') {
      if (current === parent.right) {
        const effect = guardEffect(sourceCode, parent.left, target);
        if (parent.operator === '&&' && effect.validWhenTrue) return true;
        if (parent.operator === '||' && effect.validWhenFalse) return true;
      }
    } else if (parent.type === 'IfStatement') {
      if (current === parent.consequent) {
        const effect = guardEffect(sourceCode, parent.test as Expression, target);
        if (effect.validWhenTrue) return true;
      } else if (current === parent.alternate) {
        const effect = guardEffect(sourceCode, parent.test as Expression, target);
        if (effect.validWhenFalse) return true;
      }
    } else if (parent.type === 'BlockStatement' || parent.type === 'Program') {
      const index = parent.body.indexOf(current as ESTree.Statement);
      if (index > 0) {
        for (let position = index - 1; position >= 0; position -= 1) {
          const statement = parent.body[position];
          if (
            statement?.type === 'IfStatement' &&
            ifStatementDominatesAfter(sourceCode, statement, target)
          ) {
            return true;
          }
        }
      }
    }
    current = parent;
    parent = current.parent ?? null;
  }
  return false;
}

function functionNodeForVariable(variable: Variable): Node | null {
  for (const definition of variable.defs) {
    if (definition.type === 'FunctionName' && isFunctionNode(definition.node)) {
      return definition.node;
    }
  }
  const declarator = variableDeclarator(variable);
  if (declarator?.init == null) return null;
  const init = unwrap(declarator.init as Expression);
  return isFunctionNode(init) ? init : null;
}

function blockReturnExpression(block: ESTree.BlockStatement): Expression | null {
  if (block.body.length !== 1) return null;
  const statement = block.body[0];
  if (statement?.type !== 'ReturnStatement' || statement.argument == null) return null;
  return statement.argument as Expression;
}

function functionReturnExpression(node: Node): Expression | null {
  if (node.type === 'ArrowFunctionExpression') {
    if (node.body.type !== 'BlockStatement') return node.body as Expression;
    return blockReturnExpression(node.body);
  }
  if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression') {
    return blockReturnExpression(node.body);
  }
  return null;
}

function isDateTimeFormatterObject(
  sourceCode: SourceCode,
  expression: Expression,
  visited = new Set<Variable>()
): boolean {
  const target = unwrap(expression);
  if (target.type === 'CallExpression') {
    const callee = unwrap(target.callee);
    if (callee.type === 'Identifier') {
      if (callee.name === 'dateTimeFormat') return true;
      const variable = resolveVariable(sourceCode, callee as ESTree.IdentifierReference);
      if (variable === null || visited.has(variable)) return false;
      const next = new Set(visited);
      next.add(variable);
      const functionNode = functionNodeForVariable(variable);
      if (functionNode === null) return false;
      const returned = functionReturnExpression(functionNode);
      if (returned === null) return false;
      return isDateTimeFormatterObject(sourceCode, returned, next);
    }
    return isIntlDateTimeFormatCallee(callee);
  }
  if (target.type === 'NewExpression') {
    return isIntlDateTimeFormatCallee(target.callee as Expression);
  }
  if (target.type === 'Identifier') {
    const variable = resolveVariable(sourceCode, target as ESTree.IdentifierReference);
    if (variable === null || visited.has(variable)) return false;
    const declarator = variableDeclarator(variable);
    if (declarator?.init == null) return false;
    const next = new Set(visited);
    next.add(variable);
    return isDateTimeFormatterObject(sourceCode, declarator.init, next);
  }
  return false;
}

function formatterDateArgument(
  sourceCode: SourceCode,
  node: ESTree.CallExpression
): Expression | null | undefined {
  const callee = unwrap(node.callee);
  if (callee.type === 'Identifier') {
    if (!DATE_HELPERS.has(callee.name)) return undefined;
    const argument = node.arguments[0];
    return argument === undefined || argument.type === 'SpreadElement' ? null : argument;
  }
  if (callee.type !== 'MemberExpression') return undefined;
  const property = memberPropertyName(callee);
  if (property === null || !DATE_FORMAT_METHODS.has(property)) return undefined;
  if (!isDateTimeFormatterObject(sourceCode, callee.object as Expression)) return undefined;
  const argument = node.arguments[0];
  return argument === undefined || argument.type === 'SpreadElement' ? null : argument;
}

/**
 * Require mobile date formatting helpers and Intl date formatters to receive a
 * date proven not to be Invalid Date, rejecting parseTimestamp(), raw strings,
 * string-constructed Dates, and unguarded local values derived from them.
 */
export const requireInvalidDateCheckRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require an Invalid Date guard before formatting parseTimestamp(), raw date strings, string-constructed Dates, or derived values with mobile date formatters; Intl.DateTimeFormat throws RangeError for an Invalid Date.',
    },
    messages: {
      requireInvalidDateCheck:
        'Guard this date for Invalid Date before formatting: check Number.isNaN(date.getTime()) or !Number.isFinite(date.getTime()) and return or throw, or format only the valid branch. Intl.DateTimeFormat throws RangeError for an Invalid Date.',
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        const argument = formatterDateArgument(context.sourceCode, node);
        if (argument === null || argument === undefined) return;
        if (!isUnsafeDateExpression(context.sourceCode, argument)) return;
        const target = guardTarget(context.sourceCode, argument);
        if (target !== null && isGuarded(context.sourceCode, node, target)) return;
        context.report({ node, messageId: 'requireInvalidDateCheck' });
      },
    };
  },
});
