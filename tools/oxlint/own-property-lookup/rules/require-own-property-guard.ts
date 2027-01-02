import { defineRule } from '@oxlint/plugins';

import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

const NON_DICTIONARY_TYPES = new Set([
  'Array',
  'ReadonlyArray',
  'Map',
  'ReadonlyMap',
  'WeakMap',
  'Set',
  'ReadonlySet',
  'WeakSet',
  'Promise',
  'URLSearchParams',
  'Headers',
  'FormData',
]);

const TRANSPARENT_TYPES = new Set(['Readonly', 'Partial', 'Required', 'NonNullable']);

type TypeAliases = ReadonlyMap<string, ESTree.TSType>;

function unwrap(expression: ESTree.Expression): ESTree.Expression {
  let current = expression;
  for (;;) {
    switch (current.type) {
      case 'ParenthesizedExpression':
      case 'ChainExpression':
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

function collectTypeAliases(program: ESTree.Program): TypeAliases {
  const aliases = new Map<string, ESTree.TSType>();
  for (const statement of program.body) {
    const declaration =
      statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;
    if (declaration?.type === 'TSTypeAliasDeclaration') {
      aliases.set(declaration.id.name, declaration.typeAnnotation);
    }
  }
  return aliases;
}

function unwrapTransparentType(type: ESTree.TSType): ESTree.TSType {
  let current = type;
  while (
    current.type === 'TSParenthesizedType' ||
    (current.type === 'TSTypeOperator' && current.operator === 'readonly')
  ) {
    current = current.typeAnnotation;
  }
  return current;
}

function isDictionaryType(
  type: ESTree.TSType,
  aliases: TypeAliases,
  seenAliases: ReadonlySet<string> = new Set()
): boolean {
  const unwrapped = unwrapTransparentType(type);
  if (unwrapped.type === 'TSUnionType') {
    return unwrapped.types.some(member => isDictionaryType(member, aliases, seenAliases));
  }
  if (unwrapped.type === 'TSIntersectionType') {
    return unwrapped.types.some(member => isDictionaryType(member, aliases, seenAliases));
  }
  if (unwrapped.type === 'TSTypeLiteral') {
    return unwrapped.members.some(member => member.type === 'TSIndexSignature');
  }
  if (unwrapped.type === 'TSMappedType') return true;
  if (unwrapped.type !== 'TSTypeReference') return false;
  if (unwrapped.typeName.type !== 'Identifier') return false;
  const name = unwrapped.typeName.name;
  if (name === 'Record') return true;
  if (TRANSPARENT_TYPES.has(name)) {
    const wrapped = unwrapped.typeArguments?.params[0];
    return wrapped === undefined ? false : isDictionaryType(wrapped, aliases, seenAliases);
  }
  if (NON_DICTIONARY_TYPES.has(name)) return false;
  const alias = aliases.get(name);
  if (alias !== undefined) {
    if (seenAliases.has(name)) return false;
    const nextSeen = new Set(seenAliases);
    nextSeen.add(name);
    return isDictionaryType(alias, aliases, nextSeen);
  }
  return name.endsWith('Map') || name.endsWith('Dictionary');
}

function staticKeyName(key: ESTree.Node, computed: boolean): string | null {
  if (computed) {
    if (
      key.type === 'Literal' &&
      (typeof key.value === 'string' || typeof key.value === 'number')
    ) {
      return String(key.value);
    }
    return null;
  }
  if (key.type === 'Identifier') return key.name;
  if (key.type === 'Literal' && (typeof key.value === 'string' || typeof key.value === 'number')) {
    return String(key.value);
  }
  return null;
}

function bindingPath(pattern: ESTree.Node, target: ESTree.Identifier): readonly string[] | null {
  if (pattern === target) return [];
  if (pattern.type === 'Identifier') return pattern.name === target.name ? [] : null;
  if (pattern.type === 'AssignmentPattern') return bindingPath(pattern.left, target);
  if (pattern.type !== 'ObjectPattern') return null;
  for (const property of pattern.properties) {
    if (property.type !== 'Property') continue;
    const nested = bindingPath(property.value as ESTree.Node, target);
    if (nested === null) continue;
    const name = staticKeyName(property.key, property.computed === true);
    return name === null ? null : [name, ...nested];
  }
  return null;
}

function isDictionaryTypeProperty(
  type: ESTree.TSType,
  propertyName: string,
  rest: readonly string[],
  aliases: TypeAliases,
  seenAliases: ReadonlySet<string>
): boolean {
  const unwrapped = unwrapTransparentType(type);
  if (unwrapped.type === 'TSUnionType' || unwrapped.type === 'TSIntersectionType') {
    return unwrapped.types.some(member =>
      isDictionaryTypeProperty(member, propertyName, rest, aliases, seenAliases)
    );
  }
  if (unwrapped.type === 'TSTypeLiteral') {
    for (const member of unwrapped.members) {
      if (member.type !== 'TSPropertySignature') continue;
      if (staticKeyName(member.key, member.computed === true) !== propertyName) continue;
      const annotation = member.typeAnnotation?.typeAnnotation;
      return (
        annotation !== undefined && isDictionaryTypePath(annotation, rest, aliases, seenAliases)
      );
    }
    for (const member of unwrapped.members) {
      if (member.type !== 'TSIndexSignature') continue;
      const annotation = member.typeAnnotation?.typeAnnotation;
      return (
        annotation !== undefined && isDictionaryTypePath(annotation, rest, aliases, seenAliases)
      );
    }
    return false;
  }
  if (unwrapped.type === 'TSMappedType') {
    const annotation = unwrapped.typeAnnotation;
    return annotation !== undefined && isDictionaryTypePath(annotation, rest, aliases, seenAliases);
  }
  if (unwrapped.type !== 'TSTypeReference') return false;
  if (unwrapped.typeName.type !== 'Identifier') return false;
  const name = unwrapped.typeName.name;
  if (name === 'Record') {
    const value = unwrapped.typeArguments?.params[1];
    return value !== undefined && isDictionaryTypePath(value, rest, aliases, seenAliases);
  }
  if (TRANSPARENT_TYPES.has(name)) {
    const wrapped = unwrapped.typeArguments?.params[0];
    return (
      wrapped !== undefined &&
      isDictionaryTypeProperty(wrapped, propertyName, rest, aliases, seenAliases)
    );
  }
  if (NON_DICTIONARY_TYPES.has(name)) return false;
  const alias = aliases.get(name);
  if (alias === undefined || seenAliases.has(name)) return false;
  const nextSeen = new Set(seenAliases);
  nextSeen.add(name);
  return isDictionaryTypeProperty(alias, propertyName, rest, aliases, nextSeen);
}

function isDictionaryTypePath(
  type: ESTree.TSType,
  path: readonly string[],
  aliases: TypeAliases,
  seenAliases: ReadonlySet<string> = new Set()
): boolean {
  const [propertyName, ...rest] = path;
  if (propertyName === undefined) return isDictionaryType(type, aliases, seenAliases);
  return isDictionaryTypeProperty(type, propertyName, rest, aliases, seenAliases);
}

function isDictionaryExpressionPath(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  path: readonly string[],
  aliases: TypeAliases,
  seenVariables: ReadonlySet<Variable>
): boolean {
  if (path.length === 0) {
    const target = unwrap(expression);
    if (target.type === 'ObjectExpression') return true;
    if (target.type !== 'Identifier') return false;
    const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
    if (variable === null || seenVariables.has(variable)) return false;
    return isDictionaryVariablePath(sourceCode, variable, [], aliases, seenVariables);
  }
  const [propertyName, ...rest] = path;
  if (propertyName === undefined) return false;
  const target = unwrap(expression);
  if (target.type === 'ObjectExpression') {
    for (let index = target.properties.length - 1; index >= 0; index -= 1) {
      const property = target.properties[index];
      if (property?.type !== 'Property') continue;
      if (staticKeyName(property.key, property.computed === true) !== propertyName) continue;
      return isDictionaryExpressionPath(
        sourceCode,
        property.value as ESTree.Expression,
        rest,
        aliases,
        seenVariables
      );
    }
    return false;
  }
  if (target.type !== 'Identifier') return false;
  const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
  if (variable === null || seenVariables.has(variable)) return false;
  return isDictionaryVariablePath(sourceCode, variable, path, aliases, seenVariables);
}

function variableDeclarator(variable: Variable): ESTree.VariableDeclarator | null {
  for (const definition of variable.defs) {
    if (definition.type === 'Variable' && definition.node.type === 'VariableDeclarator') {
      return definition.node;
    }
  }
  return null;
}

function isDictionaryVariablePath(
  sourceCode: SourceCode,
  variable: Variable,
  path: readonly string[],
  aliases: TypeAliases,
  seenVariables: ReadonlySet<Variable>
): boolean {
  const nextSeen = new Set(seenVariables);
  nextSeen.add(variable);
  let hasAnnotation = false;
  for (const identifier of variable.identifiers) {
    if (identifier.typeAnnotation === null || identifier.typeAnnotation === undefined) continue;
    hasAnnotation = true;
    if (isDictionaryTypePath(identifier.typeAnnotation.typeAnnotation, path, aliases)) {
      return true;
    }
  }
  if (hasAnnotation) return false;
  const declarator = variableDeclarator(variable);
  if (declarator === null) return false;
  const patternAnnotation = declarator.id.typeAnnotation?.typeAnnotation;
  for (const identifier of variable.identifiers) {
    const ownPath = bindingPath(declarator.id, identifier);
    if (ownPath === null) continue;
    const combinedPath = [...ownPath, ...path];
    if (patternAnnotation !== undefined) {
      if (isDictionaryTypePath(patternAnnotation, combinedPath, aliases)) return true;
      continue;
    }
    if (declarator.init === null) continue;
    if (isDictionaryExpressionPath(sourceCode, declarator.init, combinedPath, aliases, nextSeen)) {
      return true;
    }
  }
  return false;
}

function isDictionaryVariable(
  sourceCode: SourceCode,
  variable: Variable,
  aliases: TypeAliases,
  seenVariables: ReadonlySet<Variable>
): boolean {
  return isDictionaryVariablePath(sourceCode, variable, [], aliases, seenVariables);
}

function isDictionaryObject(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  aliases: TypeAliases
): boolean {
  return isDictionaryExpressionPath(sourceCode, expression, [], aliases, new Set());
}

function isStaticProperty(expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  if (target.type === 'Literal') {
    return typeof target.value === 'string' || typeof target.value === 'number';
  }
  if (target.type === 'TemplateLiteral') return target.expressions.length === 0;
  if (target.type === 'MemberExpression') {
    const object = unwrap(target.object as ESTree.Expression);
    return object.type === 'Identifier' && object.name === 'Symbol';
  }
  return false;
}

function isWriteOrDeleteTarget(node: ESTree.MemberExpression): boolean {
  let child: ESTree.Node = node;
  let parent = node.parent;
  while (
    parent !== null &&
    (parent.type === 'ChainExpression' || parent.type === 'ParenthesizedExpression')
  ) {
    child = parent;
    parent = parent.parent;
  }
  if (parent === null) return false;
  if (parent.type === 'AssignmentExpression' && parent.left === child) return true;
  if (parent.type === 'UpdateExpression' && parent.argument === child) return true;
  if (
    parent.type === 'UnaryExpression' &&
    parent.operator === 'delete' &&
    parent.argument === child
  ) {
    return true;
  }
  if (
    (parent.type === 'ForOfStatement' || parent.type === 'ForInStatement') &&
    parent.left === child
  ) {
    return true;
  }
  return false;
}

function normalizedText(sourceCode: SourceCode, node: ESTree.Node): string {
  return sourceCode.getText(node).replace(/\s+/gu, '');
}

type OwnCheck = {
  readonly object: ESTree.Node;
  readonly key: ESTree.Node;
};

function ownCheckArguments(call: ESTree.CallExpression): OwnCheck | null {
  const callee = unwrap(call.callee);
  if (callee.type !== 'MemberExpression') return null;
  const method = memberPropertyName(callee);
  if (method === 'hasOwn') {
    const receiver = unwrap(callee.object as ESTree.Expression);
    if (receiver.type !== 'Identifier' || receiver.name !== 'Object') return null;
  } else if (method === 'call') {
    const receiver = unwrap(callee.object as ESTree.Expression);
    if (receiver.type === 'Identifier') {
      if (receiver.name !== 'hasOwnProperty') return null;
    } else if (receiver.type === 'MemberExpression') {
      if (memberPropertyName(receiver) !== 'hasOwnProperty') return null;
    } else {
      return null;
    }
  } else {
    return null;
  }
  const [object, key] = call.arguments;
  if (object === undefined || key === undefined) return null;
  if (object.type === 'SpreadElement' || key.type === 'SpreadElement') return null;
  return { object, key };
}

function guaranteesOwn(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  whenTrue: boolean,
  objectText: string,
  keyText: string
): boolean {
  const target = unwrap(expression);
  if (target.type === 'UnaryExpression' && target.operator === '!') {
    return guaranteesOwn(sourceCode, target.argument, !whenTrue, objectText, keyText);
  }
  if (target.type === 'LogicalExpression') {
    const left = target.left as ESTree.Expression;
    const right = target.right as ESTree.Expression;
    if (target.operator === '&&') {
      return whenTrue
        ? guaranteesOwn(sourceCode, left, true, objectText, keyText) ||
            guaranteesOwn(sourceCode, right, true, objectText, keyText)
        : guaranteesOwn(sourceCode, left, false, objectText, keyText) &&
            guaranteesOwn(sourceCode, right, false, objectText, keyText);
    }
    if (target.operator === '||') {
      return whenTrue
        ? guaranteesOwn(sourceCode, left, true, objectText, keyText) &&
            guaranteesOwn(sourceCode, right, true, objectText, keyText)
        : guaranteesOwn(sourceCode, left, false, objectText, keyText) ||
            guaranteesOwn(sourceCode, right, false, objectText, keyText);
    }
  }
  if (!whenTrue || target.type !== 'CallExpression') return false;
  const check = ownCheckArguments(target);
  if (check === null) return false;
  return (
    normalizedText(sourceCode, check.object) === objectText &&
    normalizedText(sourceCode, check.key) === keyText
  );
}

function statementExits(statement: ESTree.Statement | null | undefined): boolean {
  if (statement === null || statement === undefined) return false;
  if (
    statement.type === 'ReturnStatement' ||
    statement.type === 'ThrowStatement' ||
    statement.type === 'ContinueStatement' ||
    statement.type === 'BreakStatement'
  ) {
    return true;
  }
  if (statement.type === 'BlockStatement') {
    const last = statement.body[statement.body.length - 1];
    return last !== undefined && statementExits(last);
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

function isGuarded(node: ESTree.MemberExpression, sourceCode: SourceCode): boolean {
  const objectText = normalizedText(sourceCode, node.object);
  const property = node.property as ESTree.Node;
  const keyText = normalizedText(sourceCode, property);
  let child: ESTree.Node = node;
  let current = node.parent;
  while (current !== null) {
    if (isFunctionNode(current)) return false;
    if (current.type === 'LogicalExpression' && child === current.right) {
      const left = current.left as ESTree.Expression;
      if (current.operator === '&&' && guaranteesOwn(sourceCode, left, true, objectText, keyText)) {
        return true;
      }
      if (
        current.operator === '||' &&
        guaranteesOwn(sourceCode, left, false, objectText, keyText)
      ) {
        return true;
      }
    } else if (current.type === 'ConditionalExpression') {
      if (
        child === current.consequent &&
        guaranteesOwn(sourceCode, current.test as ESTree.Expression, true, objectText, keyText)
      ) {
        return true;
      }
      if (
        child === current.alternate &&
        guaranteesOwn(sourceCode, current.test as ESTree.Expression, false, objectText, keyText)
      ) {
        return true;
      }
    } else if (current.type === 'IfStatement') {
      if (
        child === current.consequent &&
        guaranteesOwn(sourceCode, current.test, true, objectText, keyText)
      ) {
        return true;
      }
      if (
        current.alternate !== null &&
        child === current.alternate &&
        guaranteesOwn(sourceCode, current.test, false, objectText, keyText)
      ) {
        return true;
      }
    } else if (current.type === 'BlockStatement' || current.type === 'Program') {
      const statements = current.body;
      const index = statements.indexOf(child as ESTree.Statement);
      for (let previousIndex = index - 1; previousIndex >= 0; previousIndex -= 1) {
        const statement = statements[previousIndex];
        if (statement?.type !== 'IfStatement') continue;
        if (
          statementExits(statement.consequent) &&
          guaranteesOwn(sourceCode, statement.test, false, objectText, keyText)
        ) {
          return true;
        }
        if (
          statementExits(statement.alternate) &&
          guaranteesOwn(sourceCode, statement.test, true, objectText, keyText)
        ) {
          return true;
        }
      }
    }
    child = current;
    current = current.parent;
  }
  return false;
}

/**
 * Require dynamic reads from plain-object dictionaries to prove the key is an
 * own property, through Object.hasOwn, hasOwnProperty.call, or an own-property
 * lookup helper, so inherited members do not resolve as dictionary entries.
 */
export const requireOwnPropertyGuardRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require an own-property guard on dynamic reads from plain-object dictionaries so inherited members never resolve as entries.',
    },
    messages: {
      requireOwnPropertyGuard:
        'Guard this dynamic dictionary lookup with Object.hasOwn(), hasOwnProperty.call(), or the own-property lookup() helper.',
    },
  },
  createOnce(context) {
    let aliases: TypeAliases = new Map();

    return {
      Program(node) {
        aliases = collectTypeAliases(node);
      },
      MemberExpression(node) {
        if (!node.computed) return;
        if (isStaticProperty(node.property as ESTree.Expression)) return;
        if (isWriteOrDeleteTarget(node)) return;
        if (!isDictionaryObject(context.sourceCode, node.object as ESTree.Expression, aliases)) {
          return;
        }
        if (isGuarded(node, context.sourceCode)) return;
        context.report({ node, messageId: 'requireOwnPropertyGuard' });
      },
    };
  },
});
