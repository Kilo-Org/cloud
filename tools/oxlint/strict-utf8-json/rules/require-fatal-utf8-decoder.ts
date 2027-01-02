import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

const UTF8_ENCODING_LABELS = new Set([
  'utf-8',
  'utf8',
  'unicode-1-1-utf-8',
  'unicode11utf8',
  'unicode20utf8',
]);

type DecoderStatus = 'nonfatal' | 'safe' | 'other';
type TaintedJsonSource = 'text-decoder' | 'buffer' | null;

const BUFFER_FACTORY_METHODS = new Set([
  'from',
  'concat',
  'alloc',
  'allocUnsafe',
  'allocUnsafeSlow',
]);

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

function propertyKeyName(property: ESTree.Property): string | null {
  const key = property.key as ESTree.Node;
  if (property.computed) {
    if (key.type === 'Literal' && typeof key.value === 'string') return key.value;
    if (key.type === 'Identifier') return key.name;
    return null;
  }
  if (key.type === 'Identifier') return key.name;
  if (key.type === 'Literal' && typeof key.value === 'string') return key.value;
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

function hasAnalyzableLocalDefinition(variable: Variable): boolean {
  return variable.defs.some(
    definition => definition.type === 'Variable' && definition.node.type === 'VariableDeclarator'
  );
}

function variableValues(variable: Variable): ESTree.Expression[] {
  const values: ESTree.Expression[] = [];
  for (const definition of variable.defs) {
    if (
      definition.type === 'Variable' &&
      definition.node.type === 'VariableDeclarator' &&
      definition.node.init !== null
    ) {
      values.push(definition.node.init);
    }
  }
  for (const reference of variable.references) {
    if (!reference.isWrite() || reference.init) continue;
    const identifier = reference.identifier as ESTree.Node;
    const parent = identifier.parent;
    if (
      parent?.type === 'AssignmentExpression' &&
      (parent.operator === '=' ||
        parent.operator === '??=' ||
        parent.operator === '||=' ||
        parent.operator === '&&=') &&
      parent.left === identifier
    ) {
      values.push(parent.right);
    }
  }
  return values;
}

function isTrueLiteral(expression: ESTree.Expression | ESTree.Pattern): boolean {
  const target = unwrap(expression as ESTree.Expression);
  return target.type === 'Literal' && target.value === true;
}

function isUtf8Label(label: string): boolean {
  return UTF8_ENCODING_LABELS.has(label.trim().toLowerCase());
}

/** Whether the decoder encoding is UTF-8; null when it cannot be determined statically. */
function encodingIsUtf8(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  seen: Set<Variable>
): boolean | null {
  const target = unwrap(expression);
  if (target.type === 'Literal') {
    return typeof target.value === 'string' ? isUtf8Label(target.value) : null;
  }
  if (target.type === 'UnaryExpression' && target.operator === 'void') return true;
  if (target.type === 'Identifier') {
    if (target.name === 'undefined') return true;
    const variable = resolveVariable(sourceCode, target);
    if (variable === null || !hasAnalyzableLocalDefinition(variable)) return null;
    if (seen.has(variable)) return null;
    seen.add(variable);
    const initializers = variableValues(variable);
    if (initializers.length === 0) return null;
    const results = initializers.map(initializer =>
      encodingIsUtf8(sourceCode, initializer, new Set(seen))
    );
    if (results.every(result => result === true)) return true;
    if (results.every(result => result === false)) return false;
    return null;
  }
  return null;
}

/** Whether an options literal or binding sets `fatal: true`; absent or unknown options are false. */
function objectHasFatalTrue(
  sourceCode: SourceCode,
  object: ESTree.ObjectExpression,
  seen: Set<Variable>
): boolean {
  let fatal = false;
  for (const property of object.properties) {
    if (property.type === 'SpreadElement') {
      fatal = optionsHaveFatalTrue(sourceCode, property.argument, seen);
      continue;
    }
    if (property.type !== 'Property') continue;
    if (propertyKeyName(property) !== 'fatal') continue;
    fatal = isTrueLiteral(property.value);
  }
  return fatal;
}

function optionsHaveFatalTrue(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  seen: Set<Variable>
): boolean {
  const target = unwrap(expression);
  if (target.type === 'ObjectExpression') {
    return objectHasFatalTrue(sourceCode, target, new Set(seen));
  }
  if (target.type === 'Identifier') {
    const variable = resolveVariable(sourceCode, target);
    if (variable === null || !hasAnalyzableLocalDefinition(variable)) return false;
    if (seen.has(variable)) return false;
    seen.add(variable);
    const initializers = variableValues(variable);
    return (
      initializers.length > 0 &&
      initializers.every(initializer =>
        optionsHaveFatalTrue(sourceCode, initializer, new Set(seen))
      )
    );
  }
  return false;
}

function isTextDecoderObject(expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  if (target.type === 'Identifier') return target.name === 'TextDecoder';
  if (target.type !== 'MemberExpression') return false;
  if (memberPropertyName(target) !== 'TextDecoder') return false;
  const object = unwrap(target.object as ESTree.Expression);
  return object.type === 'Identifier' && object.name === 'globalThis';
}

function newTextDecoderStatus(
  sourceCode: SourceCode,
  node: ESTree.NewExpression,
  seen: Set<Variable>
): DecoderStatus {
  if (!isTextDecoderObject(node.callee)) return 'other';
  const encodingArgument = node.arguments[0];
  if (encodingArgument !== undefined && encodingArgument.type === 'SpreadElement') {
    return 'other';
  }
  const encodingIsUtf8Result =
    encodingArgument === undefined ? true : encodingIsUtf8(sourceCode, encodingArgument, new Set());
  if (encodingIsUtf8Result !== true) return 'other';
  const optionsArgument = node.arguments[1];
  if (optionsArgument !== undefined && optionsArgument.type === 'SpreadElement') {
    return 'nonfatal';
  }
  const fatal =
    optionsArgument === undefined
      ? false
      : optionsHaveFatalTrue(sourceCode, optionsArgument, new Set());
  return fatal ? 'safe' : 'nonfatal';
}

function decoderStatus(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  seen: Set<Variable>
): DecoderStatus {
  const target = unwrap(expression);
  if (target.type === 'NewExpression') {
    return newTextDecoderStatus(sourceCode, target, seen);
  }
  if (target.type === 'AssignmentExpression') {
    if (target.operator === '=') {
      return decoderStatus(sourceCode, target.right, seen);
    }
    if (target.operator === '&&=') {
      return decoderStatus(sourceCode, target.right, seen);
    }
    if (target.operator === '??=' || target.operator === '||=') {
      const leftStatus = decoderStatus(sourceCode, target.left as ESTree.Expression, seen);
      const rightStatus = decoderStatus(sourceCode, target.right, seen);
      if (leftStatus === 'nonfatal' || rightStatus === 'nonfatal') return 'nonfatal';
      if (leftStatus === 'safe' && rightStatus === 'safe') return 'safe';
      return 'other';
    }
    return 'other';
  }
  if (target.type === 'Identifier') {
    const variable = resolveVariable(sourceCode, target);
    if (variable === null || !hasAnalyzableLocalDefinition(variable)) return 'other';
    if (seen.has(variable)) return 'other';
    seen.add(variable);
    const initializers = variableValues(variable);
    if (initializers.length === 0) return 'other';
    const statuses = initializers.map(initializer =>
      decoderStatus(sourceCode, initializer, new Set(seen))
    );
    if (statuses.some(status => status === 'nonfatal')) return 'nonfatal';
    return statuses.every(status => status === 'safe') ? 'safe' : 'other';
  }
  return 'other';
}

function isTaintedDecodeCall(
  sourceCode: SourceCode,
  node: ESTree.CallExpression,
  seen: Set<Variable>
): boolean {
  const callee = unwrap(node.callee);
  if (callee.type !== 'MemberExpression') return false;
  if (memberPropertyName(callee) !== 'decode') return false;
  return decoderStatus(sourceCode, callee.object as ESTree.Expression, seen) === 'nonfatal';
}

function isBufferObject(expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  if (target.type === 'Identifier') return target.name === 'Buffer';
  if (target.type !== 'MemberExpression') return false;
  if (memberPropertyName(target) !== 'Buffer') return false;
  const object = unwrap(target.object as ESTree.Expression);
  return object.type === 'Identifier' && object.name === 'globalThis';
}

function isBufferFactoryCall(expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  if (target.type !== 'CallExpression') return false;
  const callee = unwrap(target.callee);
  if (callee.type !== 'MemberExpression') return false;
  const method = memberPropertyName(callee);
  if (method === null || !BUFFER_FACTORY_METHODS.has(method)) return false;
  return isBufferObject(callee.object as ESTree.Expression);
}

function isBufferExpression(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  seen: Set<Variable>
): boolean {
  const target = unwrap(expression);
  switch (target.type) {
    case 'CallExpression': {
      if (isBufferFactoryCall(target)) return true;
      const callee = unwrap(target.callee);
      if (callee.type !== 'MemberExpression') return false;
      const method = memberPropertyName(callee);
      if (method !== 'subarray' && method !== 'slice') return false;
      return isBufferExpression(sourceCode, callee.object as ESTree.Expression, seen);
    }
    case 'Identifier': {
      const variable = resolveVariable(sourceCode, target);
      if (variable === null || !hasAnalyzableLocalDefinition(variable)) return false;
      if (seen.has(variable)) return false;
      seen.add(variable);
      const values = variableValues(variable);
      return (
        values.length > 0 &&
        values.every(value => isBufferExpression(sourceCode, value, new Set(seen)))
      );
    }
    case 'ConditionalExpression':
      return (
        isBufferExpression(sourceCode, target.consequent, new Set(seen)) &&
        isBufferExpression(sourceCode, target.alternate, new Set(seen))
      );
    case 'LogicalExpression':
      return (
        isBufferExpression(sourceCode, target.left, new Set(seen)) &&
        isBufferExpression(sourceCode, target.right, new Set(seen))
      );
    case 'SequenceExpression': {
      const last = target.expressions[target.expressions.length - 1];
      return last !== undefined && isBufferExpression(sourceCode, last, new Set(seen));
    }
    case 'AwaitExpression':
      return isBufferExpression(sourceCode, target.argument, new Set(seen));
    default:
      return false;
  }
}

function isExplicitUtf8Label(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  seen: Set<Variable>
): boolean {
  const target = unwrap(expression);
  if (target.type === 'Literal') {
    return typeof target.value === 'string' && isUtf8Label(target.value);
  }
  if (target.type === 'UnaryExpression' && target.operator === 'void') return false;
  if (target.type === 'Identifier') {
    if (target.name === 'undefined') return false;
    const variable = resolveVariable(sourceCode, target);
    if (variable === null || !hasAnalyzableLocalDefinition(variable)) return false;
    if (seen.has(variable)) return false;
    seen.add(variable);
    const values = variableValues(variable);
    return (
      values.length > 0 &&
      values.every(value => isExplicitUtf8Label(sourceCode, value, new Set(seen)))
    );
  }
  return false;
}

function isUndefinedEncoding(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  seen: Set<Variable>
): boolean {
  const target = unwrap(expression);
  if (target.type === 'Identifier') {
    if (target.name === 'undefined') return true;
    const variable = resolveVariable(sourceCode, target);
    if (variable === null || !hasAnalyzableLocalDefinition(variable)) return false;
    if (seen.has(variable)) return false;
    seen.add(variable);
    const values = variableValues(variable);
    return (
      values.length > 0 &&
      values.every(value => isUndefinedEncoding(sourceCode, value, new Set(seen)))
    );
  }
  return target.type === 'UnaryExpression' && target.operator === 'void';
}

function isTaintedBufferToStringCall(
  sourceCode: SourceCode,
  node: ESTree.CallExpression,
  seen: Set<Variable>
): boolean {
  const callee = unwrap(node.callee);
  if (callee.type !== 'MemberExpression') return false;
  if (memberPropertyName(callee) !== 'toString') return false;
  const encodingArgument = node.arguments[0];
  if (encodingArgument === undefined) {
    return isBufferExpression(sourceCode, callee.object as ESTree.Expression, seen);
  }
  if (encodingArgument.type === 'SpreadElement') return false;
  if (isExplicitUtf8Label(sourceCode, encodingArgument, new Set())) return true;
  if (isUndefinedEncoding(sourceCode, encodingArgument, new Set())) {
    return isBufferExpression(sourceCode, callee.object as ESTree.Expression, seen);
  }
  return false;
}

function taintedJsonSource(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  seen: Set<Variable>
): TaintedJsonSource {
  const target = unwrap(expression);
  switch (target.type) {
    case 'Identifier': {
      const variable = resolveVariable(sourceCode, target);
      if (variable === null || !hasAnalyzableLocalDefinition(variable)) return null;
      if (seen.has(variable)) return null;
      seen.add(variable);
      for (const value of variableValues(variable)) {
        const source = taintedJsonSource(sourceCode, value, new Set(seen));
        if (source !== null) return source;
      }
      return null;
    }
    case 'CallExpression':
      if (isTaintedDecodeCall(sourceCode, target, seen)) return 'text-decoder';
      if (isTaintedBufferToStringCall(sourceCode, target, seen)) return 'buffer';
      return null;
    case 'ConditionalExpression':
      return (
        taintedJsonSource(sourceCode, target.consequent, new Set(seen)) ??
        taintedJsonSource(sourceCode, target.alternate, new Set(seen))
      );
    case 'LogicalExpression':
      return (
        taintedJsonSource(sourceCode, target.left, new Set(seen)) ??
        taintedJsonSource(sourceCode, target.right, new Set(seen))
      );
    case 'SequenceExpression': {
      const last = target.expressions[target.expressions.length - 1];
      return last === undefined ? null : taintedJsonSource(sourceCode, last, new Set(seen));
    }
    case 'AwaitExpression':
      return taintedJsonSource(sourceCode, target.argument, new Set(seen));
    default:
      return null;
  }
}

function isJsonObject(expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  if (target.type === 'Identifier') return target.name === 'JSON';
  if (target.type !== 'MemberExpression') return false;
  if (memberPropertyName(target) !== 'JSON') return false;
  const object = unwrap(target.object as ESTree.Expression);
  return object.type === 'Identifier' && object.name === 'globalThis';
}

function isJsonParseCallee(callee: ESTree.Expression): boolean {
  const target = unwrap(callee);
  return (
    target.type === 'MemberExpression' &&
    memberPropertyName(target) === 'parse' &&
    isJsonObject(target.object as ESTree.Expression)
  );
}

/**
 * Require UTF-8 TextDecoder instances and Buffer UTF-8 decoding whose output flows
 * into JSON.parse() to reject malformed UTF-8 instead of silently replacing invalid
 * bytes with U+FFFD.
 */
export const requireFatalUtf8DecoderRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require UTF-8 TextDecoder instances that flow into JSON.parse() to specify { fatal: true }, and reject Buffer UTF-8 toString() decoding before JSON.parse(), so invalid UTF-8 bytes are rejected instead of replaced with U+FFFD.',
    },
    messages: {
      requireFatalUtf8Decoder:
        'Decode UTF-8 bytes with new TextDecoder(..., { fatal: true }) before JSON.parse(); non-fatal decoding replaces invalid UTF-8 bytes with U+FFFD instead of rejecting malformed input.',
      requireFatalBufferUtf8Decoder:
        'Decode UTF-8 bytes with new TextDecoder(..., { fatal: true }).decode(...) or validate Buffer input before Buffer.prototype.toString() and JSON.parse(); Buffer.prototype.toString() replaces invalid UTF-8 bytes with U+FFFD instead of rejecting malformed input.',
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        if (!isJsonParseCallee(node.callee)) return;
        const input = node.arguments[0];
        if (input === undefined || input.type === 'SpreadElement') return;
        const source = taintedJsonSource(context.sourceCode, input, new Set());
        if (source === null) return;
        const messageId =
          source === 'buffer' ? 'requireFatalBufferUtf8Decoder' : 'requireFatalUtf8Decoder';
        context.report({ node, messageId });
      },
    };
  },
});
