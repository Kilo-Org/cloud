import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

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

function isIdentifierNamed(expression: ESTree.Expression, name: string): boolean {
  const target = unwrap(expression);
  return target.type === 'Identifier' && target.name === name;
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

function variableHasStringAnnotation(variable: Variable): boolean {
  for (const identifier of variable.identifiers) {
    const annotation = identifier.typeAnnotation?.typeAnnotation;
    if (annotation == null) continue;
    if (
      annotation.type === 'TSStringKeyword' ||
      annotation.type === 'TSUnknownKeyword' ||
      annotation.type === 'TSAnyKeyword'
    ) {
      return true;
    }
  }
  return false;
}

function variableHasNumericAnnotation(variable: Variable): boolean {
  for (const identifier of variable.identifiers) {
    const annotation = identifier.typeAnnotation?.typeAnnotation;
    if (annotation == null) continue;
    if (annotation.type === 'TSNumberKeyword' || annotation.type === 'TSBigIntKeyword') {
      return true;
    }
  }
  return false;
}

function isStringValue(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  visited = new Set<Variable>()
): boolean {
  const target = unwrap(expression);
  if (target.type === 'Literal') {
    return typeof target.value === 'string';
  }
  if (target.type === 'TemplateLiteral') {
    return true;
  }
  if (target.type === 'BinaryExpression') {
    if (target.operator !== '+') return false;
    return (
      isStringValue(sourceCode, target.left as ESTree.Expression, new Set(visited)) ||
      isStringValue(sourceCode, target.right as ESTree.Expression, new Set(visited))
    );
  }
  if (target.type === 'Identifier') {
    const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
    if (variable === null || visited.has(variable)) return false;
    if (variableHasNumericAnnotation(variable)) return false;
    if (variableHasStringAnnotation(variable)) return true;
    visited.add(variable);
    const init = variableDeclarator(variable)?.init;
    return init != null && isStringValue(sourceCode, init, visited);
  }
  return false;
}

function isDateObject(expression: ESTree.Expression): boolean {
  return isIdentifierNamed(expression, 'Date');
}

function isUnsafeDateExpression(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  visited = new Set<Variable>()
): boolean {
  const target = unwrap(expression);
  if (target.type === 'CallExpression') {
    return isIdentifierNamed(target.callee as ESTree.Expression, 'parseTimestamp');
  }
  if (target.type === 'NewExpression') {
    if (!isDateObject(target.callee as ESTree.Expression)) return false;
    if (target.arguments.length !== 1) return false;
    const argument = target.arguments[0];
    if (argument === undefined || argument.type === 'SpreadElement') return false;
    return isStringValue(sourceCode, argument as ESTree.Expression);
  }
  if (target.type === 'ConditionalExpression') {
    return (
      isUnsafeDateExpression(sourceCode, target.consequent, new Set(visited)) ||
      isUnsafeDateExpression(sourceCode, target.alternate, new Set(visited))
    );
  }
  if (target.type === 'LogicalExpression') {
    if (target.operator === '&&') {
      return isUnsafeDateExpression(sourceCode, target.right, new Set(visited));
    }
    return (
      isUnsafeDateExpression(sourceCode, target.left, new Set(visited)) ||
      isUnsafeDateExpression(sourceCode, target.right, new Set(visited))
    );
  }
  if (target.type === 'Identifier') {
    const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
    if (variable === null || visited.has(variable)) return false;
    visited.add(variable);
    const init = variableDeclarator(variable)?.init;
    return init != null && isUnsafeDateExpression(sourceCode, init, visited);
  }
  return false;
}

function isDateTimeFormatterConstructor(callee: ESTree.Expression): boolean {
  const target = unwrap(callee);
  if (isIdentifierNamed(target, 'dateTimeFormat')) return true;
  if (target.type !== 'MemberExpression') return false;
  if (memberPropertyName(target) !== 'DateTimeFormat') return false;
  const object = unwrap(target.object as ESTree.Expression);
  return object.type === 'Identifier' && object.name === 'Intl';
}

function isDateTimeFormatterExpression(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  visited = new Set<Variable>()
): boolean {
  const target = unwrap(expression);
  if (target.type === 'CallExpression') {
    return isDateTimeFormatterConstructor(target.callee as ESTree.Expression);
  }
  if (target.type === 'NewExpression') {
    return isDateTimeFormatterConstructor(target.callee as ESTree.Expression);
  }
  if (target.type === 'Identifier') {
    const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
    if (variable === null || visited.has(variable)) return false;
    visited.add(variable);
    const init = variableDeclarator(variable)?.init;
    return init != null && isDateTimeFormatterExpression(sourceCode, init, visited);
  }
  return false;
}

type FormattingCall = {
  readonly argument: ESTree.Expression;
  readonly reportNode: ESTree.Node;
};

function formattingDateArgument(
  sourceCode: SourceCode,
  call: ESTree.CallExpression
): FormattingCall | null {
  const callee = unwrap(call.callee);
  if (callee.type === 'Identifier') {
    if (callee.name !== 'formatDate' && callee.name !== 'formatClockTime') return null;
    const argument = call.arguments[0];
    if (argument === undefined || argument.type === 'SpreadElement') return null;
    return { argument: argument as ESTree.Expression, reportNode: argument };
  }
  if (callee.type !== 'MemberExpression') return null;
  const property = memberPropertyName(callee);
  if (property !== 'format' && property !== 'formatToParts') return null;
  if (!isDateTimeFormatterExpression(sourceCode, callee.object as ESTree.Expression)) return null;
  const argument = call.arguments[0];
  if (argument === undefined || argument.type === 'SpreadElement') return null;
  return { argument: argument as ESTree.Expression, reportNode: argument };
}

function dateExpressionMatches(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  target: ESTree.Expression
): boolean {
  const candidate = unwrap(expression);
  const expected = unwrap(target);
  if (candidate.type === 'Identifier' && expected.type === 'Identifier') {
    const candidateVariable = resolveVariable(
      sourceCode,
      candidate as unknown as ESTree.IdentifierReference
    );
    const expectedVariable = resolveVariable(
      sourceCode,
      expected as unknown as ESTree.IdentifierReference
    );
    if (candidateVariable !== null && candidateVariable === expectedVariable) return true;
    if (
      candidateVariable === null &&
      expectedVariable === null &&
      candidate.name === expected.name
    ) {
      return true;
    }
  }
  return sourceCode.getText(candidate) === sourceCode.getText(expected);
}

function isGetTimeCall(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  target: ESTree.Expression
): boolean {
  const candidate = unwrap(expression);
  if (candidate.type !== 'CallExpression') return false;
  const callee = unwrap(candidate.callee);
  if (callee.type !== 'MemberExpression') return false;
  if (memberPropertyName(callee) !== 'getTime') return false;
  return dateExpressionMatches(sourceCode, callee.object as ESTree.Expression, target);
}

function isFinitenessCall(expression: ESTree.CallExpression): 'valid' | 'invalid' | null {
  const callee = unwrap(expression.callee);
  if (callee.type === 'Identifier') {
    if (callee.name === 'isNaN') return 'invalid';
    if (callee.name === 'isFinite') return 'valid';
    return null;
  }
  if (callee.type !== 'MemberExpression') return null;
  const property = memberPropertyName(callee);
  if (property !== 'isNaN' && property !== 'isFinite') return null;
  if (!isIdentifierNamed(callee.object as ESTree.Expression, 'Number')) return null;
  return property === 'isNaN' ? 'invalid' : 'valid';
}

type GuardKind = 'valid' | 'invalid' | null;
type GuardVisit = Set<Variable>;

function guardKind(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  date: ESTree.Expression,
  visited: GuardVisit = new Set()
): GuardKind {
  const target = unwrap(expression);
  if (target.type === 'UnaryExpression' && target.operator === '!') {
    const kind = guardKind(sourceCode, target.argument, date, visited);
    if (kind === 'valid') return 'invalid';
    if (kind === 'invalid') return 'valid';
    return null;
  }
  if (target.type === 'CallExpression') {
    const kind = isFinitenessCall(target);
    if (kind === null) return null;
    const argument = target.arguments[0];
    if (argument === undefined || argument.type === 'SpreadElement') return null;
    return isGetTimeCall(sourceCode, argument as ESTree.Expression, date) ? kind : null;
  }
  if (target.type === 'Identifier') {
    const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
    if (variable === null || visited.has(variable)) return null;
    const declarator = variableDeclarator(variable);
    if (declarator?.init == null) return null;
    visited.add(variable);
    return guardKind(sourceCode, declarator.init, date, visited);
  }
  if (target.type === 'LogicalExpression') {
    const left = guardKind(sourceCode, target.left as ESTree.Expression, date, visited);
    const right = guardKind(sourceCode, target.right as ESTree.Expression, date, visited);
    if (target.operator === '&&') {
      if (left === 'valid' || right === 'valid') return 'valid';
      if (left === 'invalid' || right === 'invalid') return 'invalid';
      return null;
    }
    if (target.operator === '||') {
      if (left === 'valid' && right === 'valid') return 'valid';
      if (left === 'invalid' || right === 'invalid') return 'invalid';
      return null;
    }
  }
  return null;
}

function statementAlwaysExits(statement: ESTree.Node): boolean {
  switch (statement.type) {
    case 'ReturnStatement':
    case 'ThrowStatement':
    case 'BreakStatement':
    case 'ContinueStatement':
      return true;
    case 'BlockStatement':
      return statement.body.some(statementAlwaysExits);
    case 'IfStatement':
      return (
        statement.alternate != null &&
        statementAlwaysExits(statement.consequent) &&
        statementAlwaysExits(statement.alternate)
      );
    default:
      return false;
  }
}

function precededByEarlyExitGuard(
  sourceCode: SourceCode,
  block: ESTree.Node,
  child: ESTree.Node,
  date: ESTree.Expression
): boolean {
  if (block.type !== 'BlockStatement' && block.type !== 'Program') return false;
  const body: readonly ESTree.Node[] = block.body;
  const index = body.indexOf(child);
  if (index <= 0) return false;
  for (let i = index - 1; i >= 0; i -= 1) {
    const statement = body[i];
    if (statement === undefined || statement.type !== 'IfStatement') continue;
    const kind = guardKind(sourceCode, statement.test as ESTree.Expression, date);
    if (kind === 'invalid' && statementAlwaysExits(statement.consequent)) return true;
    if (
      kind === 'valid' &&
      statement.alternate != null &&
      statementAlwaysExits(statement.alternate)
    ) {
      return true;
    }
  }
  return false;
}

function isDominatedByGuard(
  sourceCode: SourceCode,
  node: ESTree.Node,
  date: ESTree.Expression
): boolean {
  let child: ESTree.Node = node;
  let current: ESTree.Node | null = node.parent;
  while (current != null) {
    if (current.type === 'TryStatement') {
      if (current.handler !== null && current.block === child) return true;
    } else if (current.type === 'IfStatement') {
      if (
        child === current.consequent &&
        guardKind(sourceCode, current.test as ESTree.Expression, date) === 'valid'
      ) {
        return true;
      }
      if (
        child === current.alternate &&
        guardKind(sourceCode, current.test as ESTree.Expression, date) === 'invalid'
      ) {
        return true;
      }
    } else if (current.type === 'ConditionalExpression') {
      if (
        child === current.consequent &&
        guardKind(sourceCode, current.test as ESTree.Expression, date) === 'valid'
      ) {
        return true;
      }
      if (
        child === current.alternate &&
        guardKind(sourceCode, current.test as ESTree.Expression, date) === 'invalid'
      ) {
        return true;
      }
    } else if (current.type === 'LogicalExpression' && child === current.right) {
      const leftKind = guardKind(sourceCode, current.left as ESTree.Expression, date);
      if (current.operator === '&&' && leftKind === 'valid') return true;
      if (current.operator === '||' && leftKind === 'invalid') return true;
    } else if (current.type === 'BlockStatement' || current.type === 'Program') {
      if (precededByEarlyExitGuard(sourceCode, current, child, date)) return true;
    }
    if (
      current.type === 'FunctionDeclaration' ||
      current.type === 'FunctionExpression' ||
      current.type === 'ArrowFunctionExpression'
    ) {
      return false;
    }
    child = current;
    current = current.parent;
  }
  return false;
}

/**
 * Require parsed and string-constructed Dates to be checked for validity
 * before passing them to Intl date formatters, which throw RangeError on an
 * Invalid Date.
 */
export const requireValidDateGuardRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow formatting parseTimestamp() results or string-constructed Dates with Intl date formatters without a pairwise NaN/finiteness guard or enclosing try/catch.',
    },
    messages: {
      requireValidDateGuard:
        'Guard this Date with Number.isNaN(date.getTime()), Number.isFinite(date.getTime()), or an enclosing try/catch before Intl date formatting; an invalid Date throws RangeError.',
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        const call = formattingDateArgument(context.sourceCode, node);
        if (call === null) return;
        if (!isUnsafeDateExpression(context.sourceCode, call.argument)) return;
        if (isDominatedByGuard(context.sourceCode, node, call.argument)) return;
        context.report({ node: call.reportNode, messageId: 'requireValidDateGuard' });
      },
    };
  },
});
