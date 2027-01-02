import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSync } from 'oxc-parser';
import { isMainModule } from './validate.mjs';

const DEFAULT_ROOT = fileURLToPath(new URL('../', import.meta.url));
const SKIPPED_DIRECTORIES = new Set(['__fixtures__', '__tests__', 'fixtures', 'node_modules']);
const CODE_EXTENSIONS = ['.mjs', '.js', '.ts', '.tsx'];
const RULE = 'credentialed-fetch-redirect';
const WRAPPERS = new Set([
  'ParenthesizedExpression',
  'ChainExpression',
  'TSAsExpression',
  'TSSatisfiesExpression',
  'TSTypeAssertion',
  'TSNonNullExpression',
  'TSInstantiationExpression',
]);
const FUNCTION_TYPES = new Set([
  'FunctionDeclaration',
  'FunctionExpression',
  'ArrowFunctionExpression',
]);
const CREDENTIAL_HEADER_PATTERN = /authorization|cookie|apikey|token|secret/;
const CREDENTIAL_IDENTIFIER_PATTERN = /auth|token|api[-_]?key|apikey|secret|credential/i;

// One entry per legacy occurrence, identified by path and line. Delete the
// matching entry in the same PR as the remediation.
export const baseline = [
  `${RULE} scripts/ci/deploy-batch.mjs:255`,
  `${RULE} scripts/ci/full-verdict.mjs:1096`,
  `${RULE} scripts/ci/inherit-secret-bindings.mjs:133`,
  `${RULE} scripts/ci/preserve-kiloclaw-image.mjs:80`,
  `${RULE} scripts/ci/publish-pnpm-seed.mjs:704`,
  `${RULE} scripts/ci/publish-pnpm-seed.mjs:712`,
  `${RULE} scripts/ci/publish-pnpm-seed.mjs:726`,
  `${RULE} scripts/ci/publish-pnpm-seed.mjs:737`,
  `${RULE} scripts/ci/run-with-flake-telemetry.mjs:356`,
  `${RULE} scripts/ci/verify-kwf-receipt.mjs:106`,
  `${RULE} scripts/ci/verify-kwf-receipt.mjs:115`,
  `${RULE} scripts/ci/verify-kwf-verified-pr.mjs:33`,
  `${RULE} scripts/ci/verify-kwf-verified-pr.mjs:42`,
  `${RULE} scripts/ci/verify-main-tree-reuse.mjs:103`,
  `${RULE} scripts/deploy-bundle.mjs:958`,
  `${RULE} scripts/kilo-app-release-notes.mjs:732`,
  `${RULE} scripts/prod-operator/http-loop.mjs:216`,
  `${RULE} scripts/test-rollout-bucket.mjs:60`,
  `${RULE} scripts/vercel-firewall-rules.mjs:277`,
  `${RULE} scripts/vercel-live-commit.mjs:384`,
];

function unwrap(node) {
  let current = node;
  while (current && WRAPPERS.has(current.type)) {
    current = current.expression;
  }
  return current;
}

function literalString(node) {
  const value = unwrap(node);
  if (!value) return null;
  if (value.type === 'Literal' && typeof value.value === 'string') return value.value;
  if (value.type === 'TemplateLiteral' && value.expressions.length === 0) {
    return value.quasis[0]?.value?.cooked ?? value.quasis[0]?.value?.raw ?? null;
  }
  return null;
}

function isCredentialHeaderName(name) {
  const normalized = name.toLowerCase().replace(/[\s_-]+/g, '');
  return CREDENTIAL_HEADER_PATTERN.test(normalized);
}

function isFunctionNode(node) {
  return Boolean(node && FUNCTION_TYPES.has(node.type));
}

function isLogicalAssignmentOperator(operator) {
  return operator === '||=' || operator === '&&=' || operator === '??=';
}

function isHeadersConstructor(callee) {
  const value = unwrap(callee);
  if (value?.type === 'Identifier') return value.name === 'Headers';
  if (value?.type !== 'MemberExpression') return false;
  const propertyName = value.computed
    ? literalString(value.property)
    : value.property?.type === 'Identifier'
      ? value.property.name
      : null;
  const object = unwrap(value.object);
  return (
    propertyName === 'Headers' && object?.type === 'Identifier' && object.name === 'globalThis'
  );
}

function forEachChild(node, visit) {
  for (const key of Object.keys(node)) {
    if (key === 'type' || key === 'start' || key === 'end') continue;
    const child = node[key];
    if (Array.isArray(child)) {
      for (const item of child) {
        if (item !== null && typeof item === 'object') visit(item);
      }
    } else if (child !== null && typeof child === 'object') {
      visit(child);
    }
  }
}

function collectReturnExpressions(node, returns) {
  if (!node || typeof node !== 'object') return;
  if (isFunctionNode(node)) return;
  if (node.type === 'ReturnStatement') {
    if (node.argument) returns.push(node.argument);
    return;
  }
  forEachChild(node, child => collectReturnExpressions(child, returns));
}

function isAlwaysTruthyExpression(expression) {
  const target = unwrap(expression);
  switch (target?.type) {
    case 'ObjectExpression':
    case 'ArrayExpression':
    case 'FunctionExpression':
    case 'ArrowFunctionExpression':
    case 'NewExpression':
      return true;
    case 'Literal':
      return Boolean(target.value);
    default:
      return false;
  }
}

class SourceAnalyzer {
  constructor(program) {
    this.program = program;
    this.scopeOf = new WeakMap();
    this.functionScope = new Map();
    this.functionParameters = new Map();
    this.functionCalls = new Map();
    this.callsByOwner = new Map();
    this.functionNodes = [];
    this.thisMemberAssignments = [];
    this.sequenceCache = new WeakMap();
    this.mutationFunctionCache = new WeakMap();
    this.ownerCache = new Map();
    this.building = true;
    this.callNodes = [];
    this.conditionalDepth = 0;
    this.currentFunction = null;
    this.globalScope = this.createScope(null);
    this.visit(program, this.globalScope);
    for (const entry of this.callNodes) {
      if (entry.node.type !== 'CallExpression') continue;
      for (const fn of this.resolveFunctionValues(
        entry.node.callee,
        entry.scope,
        entry.node.start,
        new Set()
      )) {
        this.addFunctionCall(fn, entry, false);
      }
      for (const argument of entry.node.arguments ?? []) {
        if (!argument || argument.type === 'SpreadElement') continue;
        for (const fn of this.resolveFunctionValues(
          argument,
          entry.scope,
          entry.node.start,
          new Set()
        )) {
          this.addFunctionCall(fn, entry, true);
        }
      }
    }
    this.propagateAliasMutations();
    this.building = false;
    this.sequenceCache = new WeakMap();
    this.mutationFunctionCache = new WeakMap();
  }

  addFunctionCall(fn, entry, viaCallback) {
    const call = {
      node: entry.node,
      args: entry.node.arguments,
      scope: entry.scope,
      position: entry.node.start,
      conditional: entry.conditional,
      ownerFunction: entry.ownerFunction ?? null,
      callee: fn,
      viaCallback,
    };
    let calls = this.functionCalls.get(fn);
    if (!calls) {
      calls = [];
      this.functionCalls.set(fn, calls);
    }
    if (
      !calls.some(
        existing =>
          existing.node === call.node &&
          existing.viaCallback === call.viaCallback &&
          existing.callee === call.callee &&
          existing.ownerFunction === call.ownerFunction
      )
    ) {
      calls.push(call);
    }
    const ownerKey = entry.ownerFunction ?? null;
    let owned = this.callsByOwner.get(ownerKey);
    if (!owned) {
      owned = [];
      this.callsByOwner.set(ownerKey, owned);
    }
    if (!owned.includes(call)) owned.push(call);
  }

  propagateAliasMutations() {
    let changed = true;
    let iterations = 0;
    while (changed && iterations < 100) {
      changed = false;
      iterations++;
      for (const [fn, calls] of this.functionCalls) {
        const params = this.functionParameters.get(fn);
        if (!params || params.length === 0) continue;
        for (const entry of calls) {
          if (entry.viaCallback) continue;
          for (const paramBinding of params) {
            if (paramBinding.paramIndex === null || paramBinding.paramIndex === undefined) continue;
            const argBinding = this.resolveCallArgumentBinding(paramBinding, entry);
            if (!argBinding) continue;
            for (const assignment of paramBinding.memberAssignments) {
              const target = this.parameterMutationTarget(paramBinding, assignment);
              if (!target.targets) continue;
              const source = assignment.aliasSource ?? assignment;
              const already = argBinding.memberAssignments.some(
                existing => existing.aliasSource === source && existing.aliasCall === entry.node
              );
              if (already) continue;
              argBinding.memberAssignments.push({
                ...assignment,
                aliasSource: source,
                aliasCall: entry.node,
                appliedAt: entry.node.end,
                appliedEnd: entry.node.end,
                aliasOrder: this.eventOrderWithinOwner(assignment, fn),
                sequence: assignment.sequence ?? assignment.aliasSource?.start ?? assignment.start,
                ownerFunction: entry.ownerFunction ?? null,
                conditional:
                  (assignment.conditional ?? false) ||
                  target.conditional ||
                  entry.conditional ||
                  argBinding.declarationFunction !== (entry.ownerFunction ?? null),
              });
              changed = true;
            }
          }
        }
      }
    }
  }

  createScope(parent) {
    return { parent, bindings: new Map() };
  }

  declareBinding(scope, attributes) {
    const existing = scope.bindings.get(attributes.name);
    if (
      existing &&
      attributes.kind === 'function' &&
      existing.functionNode === attributes.functionNode
    ) {
      return existing;
    }
    const binding = {
      ...attributes,
      declarationFunction: attributes.declarationFunction ?? this.currentFunction ?? null,
      scope,
      reassignments: [],
      memberAssignments: [],
    };
    scope.bindings.set(binding.name, binding);
    return binding;
  }

  resolveBinding(name, scope) {
    for (let current = scope; current; current = current.parent) {
      if (current.bindings.has(name)) return current.bindings.get(name);
    }
    return null;
  }

  predeclareFunctions(statements, scope) {
    if (!Array.isArray(statements)) return;
    for (const statement of statements) {
      let declaration = statement;
      if (
        statement?.type === 'ExportNamedDeclaration' ||
        statement?.type === 'ExportDefaultDeclaration'
      ) {
        declaration = statement.declaration;
      }
      if (declaration?.type !== 'FunctionDeclaration' || !declaration.id) continue;
      const existing = scope.bindings.get(declaration.id.name);
      if (existing) {
        existing.kind = 'function';
        existing.functionNode = declaration;
        continue;
      }
      this.declareBinding(scope, {
        name: declaration.id.name,
        kind: 'function',
        init: null,
        locationScope: scope,
        locationStart: declaration.start,
        functionNode: declaration,
        paramIndex: null,
        ownerFunction: null,
        path: [],
      });
    }
  }

  bindPattern(pattern, context) {
    if (!pattern) return;
    switch (pattern.type) {
      case 'Identifier': {
        const path = context.path ?? [];
        const defaultBase = context.defaultPath ?? [];
        this.declareBinding(context.scope, {
          name: pattern.name,
          kind: context.kind,
          init: context.defaultInit ?? null,
          initPath: context.defaultInit ? path.slice(defaultBase.length) : [],
          defaultSource: context.defaultSource ?? null,
          locationScope: context.defaultScope ?? context.scope,
          locationStart: context.defaultPos ?? pattern.start,
          functionNode: context.functionNode ?? null,
          paramIndex: context.paramIndex ?? null,
          ownerFunction: context.ownerFunction ?? null,
          path,
        });
        return;
      }
      case 'AssignmentPattern': {
        const defaultSource =
          context.isParamRoot && context.kind === 'parameter' ? 'parameter' : 'binding';
        this.bindPattern(pattern.left, {
          ...context,
          defaultInit: pattern.right,
          defaultScope: context.scope,
          defaultPos: pattern.left.start,
          defaultPath: context.path ?? [],
          defaultSource,
          isParamRoot: false,
        });
        return;
      }
      case 'ObjectPattern':
        for (const property of pattern.properties) {
          if (!property) continue;
          if (property.type === 'RestElement') {
            this.bindPattern(property.argument, context);
            continue;
          }
          if (property.type !== 'Property') continue;
          const keyName = this.staticPropertyName(property, context.scope, property.start ?? 0);
          const path = keyName === null ? context.path : [...(context.path ?? []), keyName];
          this.bindPattern(property.value, { ...context, path, isParamRoot: false });
        }
        return;
      case 'ArrayPattern':
        pattern.elements.forEach((element, index) => {
          if (!element) return;
          if (element.type === 'RestElement') {
            this.bindPattern(element.argument, context);
            return;
          }
          this.bindPattern(element, {
            ...context,
            path: [...(context.path ?? []), index],
            isParamRoot: false,
          });
        });
        return;
      case 'RestElement':
        this.bindPattern(pattern.argument, context);
        return;
      default:
        return;
    }
  }

  visitPatternDefaults(pattern, scope) {
    if (!pattern) return;
    switch (pattern.type) {
      case 'AssignmentPattern':
        this.scopeOf.set(pattern, scope);
        if (pattern.right) this.visit(pattern.right, scope);
        this.visitPatternDefaults(pattern.left, scope);
        return;
      case 'ObjectPattern':
        this.scopeOf.set(pattern, scope);
        for (const property of pattern.properties) {
          if (!property) continue;
          if (property.type === 'Property') this.visitPatternDefaults(property.value, scope);
          else if (property.type === 'RestElement')
            this.visitPatternDefaults(property.argument, scope);
        }
        return;
      case 'ArrayPattern':
        this.scopeOf.set(pattern, scope);
        for (const element of pattern.elements) {
          if (element?.type === 'RestElement') this.visitPatternDefaults(element.argument, scope);
          else this.visitPatternDefaults(element, scope);
        }
        return;
      case 'RestElement':
        this.scopeOf.set(pattern, scope);
        this.visitPatternDefaults(pattern.argument, scope);
        return;
      default:
        if (pattern && typeof pattern === 'object') this.scopeOf.set(pattern, scope);
    }
  }

  declareDeclarator(declarator, scope) {
    if (declarator.id?.type === 'Identifier') {
      const init = declarator.init ?? null;
      this.declareBinding(scope, {
        name: declarator.id.name,
        kind: 'variable',
        init,
        locationScope: scope,
        locationStart: declarator.start,
        functionNode: isFunctionNode(init) ? init : null,
        paramIndex: null,
        ownerFunction: null,
        path: [],
      });
      return;
    }
    this.bindPattern(declarator.id, {
      kind: 'variable',
      scope,
      defaultInit: declarator.init ?? null,
      defaultScope: scope,
      defaultPos: declarator.start,
      defaultPath: [],
      path: [],
    });
  }

  visitFunction(node, parentScope) {
    const previousFunction = this.currentFunction;
    this.functionNodes.push(node);
    const functionScope = this.createScope(parentScope);
    this.functionScope.set(node, functionScope);
    if (node.type === 'FunctionDeclaration' && node.id) {
      const binding = parentScope.bindings.get(node.id.name);
      if (binding) {
        binding.kind = 'function';
        binding.functionNode = node;
      } else {
        this.declareBinding(parentScope, {
          name: node.id.name,
          kind: 'function',
          init: null,
          locationScope: parentScope,
          locationStart: node.start,
          functionNode: node,
          paramIndex: null,
          ownerFunction: null,
          path: [],
          declarationFunction: previousFunction,
        });
      }
    } else if (node.type === 'FunctionExpression' && node.id) {
      this.declareBinding(functionScope, {
        name: node.id.name,
        kind: 'function',
        init: null,
        locationScope: functionScope,
        locationStart: node.start,
        functionNode: node,
        paramIndex: null,
        ownerFunction: null,
        path: [],
      });
    }
    this.currentFunction = node;
    try {
      const params = node.params ?? [];
      for (let index = 0; index < params.length; index++) {
        const param = params[index];
        if (!param) continue;
        this.bindPattern(param, {
          kind: 'parameter',
          scope: functionScope,
          paramIndex: index,
          ownerFunction: node,
          path: [],
          defaultInit: null,
          defaultSource: null,
          defaultScope: functionScope,
          defaultPos: param.start ?? node.start,
          isParamRoot: true,
        });
        this.visitPatternDefaults(param, functionScope);
      }
      this.functionParameters.set(
        node,
        [...functionScope.bindings.values()].filter(
          binding => binding.kind === 'parameter' && binding.ownerFunction === node
        )
      );
      if (node.body) this.visit(node.body, functionScope);
    } finally {
      this.currentFunction = previousFunction;
    }
  }

  visitConditional(node, scope, visit) {
    if (!node) return;
    this.conditionalDepth++;
    try {
      if (visit) visit();
      else this.visit(node, scope);
    } finally {
      this.conditionalDepth--;
    }
  }

  visit(node, scope) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const child of node) this.visit(child, scope);
      return;
    }
    this.scopeOf.set(node, scope);
    if (node.type === 'PropertyDefinition' && node.value) {
      this.thisMemberAssignments.push({
        property: this.propertyDefinitionName(node, scope),
        right: node.value,
        scope,
        start: node.start,
        ownerFunction: this.currentFunction ?? null,
      });
    }
    switch (node.type) {
      case 'Program': {
        this.predeclareFunctions(node.body, scope);
        for (const statement of node.body) this.visit(statement, scope);
        return;
      }
      case 'BlockStatement': {
        const blockScope = this.createScope(scope);
        this.scopeOf.set(node, blockScope);
        this.predeclareFunctions(node.body, blockScope);
        for (const statement of node.body) this.visit(statement, blockScope);
        return;
      }
      case 'FunctionDeclaration':
      case 'FunctionExpression':
      case 'ArrowFunctionExpression':
        this.visitFunction(node, scope);
        return;
      case 'VariableDeclaration': {
        for (const declarator of node.declarations) {
          this.declareDeclarator(declarator, scope);
          if (declarator.init) this.visit(declarator.init, scope);
          if (declarator.id && declarator.id.type !== 'Identifier') {
            this.visitPatternDefaults(declarator.id, scope);
          }
        }
        return;
      }
      case 'ImportDeclaration': {
        for (const specifier of node.specifiers ?? []) {
          if (specifier.local?.type !== 'Identifier') continue;
          this.declareBinding(scope, {
            name: specifier.local.name,
            kind: 'import',
            init: null,
            locationScope: scope,
            locationStart: specifier.start,
            functionNode: null,
            paramIndex: null,
            ownerFunction: null,
            path: [],
          });
        }
        return;
      }
      case 'AssignmentExpression': {
        this.recordAssignment(node, scope);
        this.visit(node.left, scope);
        this.visit(node.right, scope);
        return;
      }
      case 'IfStatement':
        this.visit(node.test, scope);
        this.visitConditional(node.consequent, scope);
        this.visitConditional(node.alternate, scope);
        return;
      case 'ConditionalExpression':
        this.visit(node.test, scope);
        this.visitConditional(null, scope, () => {
          this.visit(node.consequent, scope);
          this.visit(node.alternate, scope);
        });
        return;
      case 'LogicalExpression':
        this.visit(node.left, scope);
        if (node.operator === '&&' || node.operator === '||' || node.operator === '??') {
          this.visitConditional(node.right, scope);
        } else {
          this.visit(node.right, scope);
        }
        return;
      case 'SwitchStatement':
        this.visit(node.discriminant, scope);
        this.visitConditional(null, scope, () => {
          for (const switchCase of node.cases ?? []) this.visit(switchCase, scope);
        });
        return;
      case 'WhileStatement':
        this.visit(node.test, scope);
        this.visitConditional(node.body, scope);
        return;
      case 'DoWhileStatement':
        this.visitConditional(node.body, scope);
        this.visit(node.test, scope);
        return;
      case 'ForStatement':
        if (node.init) this.visit(node.init, scope);
        this.visitConditional(node.test, scope);
        this.visitConditional(node.update, scope);
        this.visitConditional(node.body, scope);
        return;
      case 'ForInStatement':
      case 'ForOfStatement':
        this.visit(node.right, scope);
        this.visit(node.left, scope);
        this.visitConditional(node.body, scope);
        return;
      case 'TryStatement':
        this.visit(node.block, scope);
        this.visitConditional(node.handler, scope);
        this.visit(node.finalizer, scope);
        return;
      case 'CallExpression':
      case 'NewExpression':
        this.callNodes.push({
          node,
          scope,
          position: node.start,
          conditional: this.conditionalDepth > 0,
          ownerFunction: this.currentFunction ?? null,
        });
        break;
      default:
        break;
    }
    forEachChild(node, child => this.visit(child, scope));
  }

  recordAssignment(node, scope) {
    const left = unwrap(node.left);
    if (!left) return;
    if (left.type === 'Identifier') {
      const binding = this.resolveBinding(left.name, scope);
      if (!binding) return;
      const event = {
        kind: 'reassignment',
        start: node.start,
        end: node.end,
        right: node.right,
        scope,
        operator: node.operator,
        ownerFunction: this.currentFunction ?? null,
        conditional: this.conditionalDepth > 0,
      };
      binding.reassignments.push(event);
      return;
    }
    if (left.type !== 'MemberExpression') return;
    const object = unwrap(left.object);
    if (object?.type === 'ThisExpression') {
      this.thisMemberAssignments.push({
        property: this.memberPropertyName(left, scope, node.start),
        right: node.right,
        scope,
        start: node.start,
        ownerFunction: this.currentFunction ?? null,
      });
      return;
    }
    if (object?.type !== 'Identifier') return;
    const binding = this.resolveBinding(object.name, scope);
    if (!binding) return;
    const event = {
      kind: 'member',
      start: node.start,
      end: node.end,
      property: this.memberPropertyName(left, scope, node.start),
      right: node.right,
      scope,
      operator: node.operator,
      ownerFunction: this.currentFunction ?? null,
      conditional: this.conditionalDepth > 0,
    };
    binding.memberAssignments.push(event);
  }

  memberPropertyName(member, scope, position) {
    if (!member) return null;
    if (!member.computed) {
      return member.property?.type === 'Identifier' ? member.property.name : null;
    }
    const literal = this.literalString(member.property);
    if (literal !== null) return literal;
    return this.stringValue(member.property, scope, position);
  }

  propertyDefinitionName(node, scope) {
    const key = unwrap(node.key);
    if (!node.computed && key?.type === 'Identifier') return key.name;
    const literal = literalString(key);
    if (literal !== null) return literal;
    if (key?.type === 'Literal') return String(key.value);
    if (node.computed && key) {
      return literalString(this.resolveValue(key, scope, node.start, new Set()));
    }
    return null;
  }

  staticPropertyName(property, scope, position) {
    if (property.type !== 'Property' || !property.key) return null;
    const key = unwrap(property.key);
    if (key?.type === 'Identifier') {
      if (!property.computed) return key.name;
      return literalString(this.resolveValue(key, scope, position, new Set()));
    }
    if (
      key?.type === 'Literal' &&
      (typeof key.value === 'string' || typeof key.value === 'number')
    ) {
      return String(key.value);
    }
    if (property.computed) {
      const resolved = literalString(this.resolveValue(key, scope, position, new Set()));
      if (resolved !== null) return resolved;
    }
    return null;
  }

  literalString(node) {
    return literalString(node);
  }

  ownerFunctionAt(position) {
    if (this.ownerCache.has(position)) return this.ownerCache.get(position);
    let owner = null;
    let bestSpan = Infinity;
    for (const fn of this.functionNodes) {
      if (fn.start > position || position >= fn.end) continue;
      const span = fn.end - fn.start;
      if (span < bestSpan) {
        owner = fn;
        bestSpan = span;
      }
    }
    this.ownerCache.set(position, owner);
    return owner;
  }

  functionMayMutateBinding(fn, binding, visiting, cache) {
    if (!fn) return false;
    if (cache.has(fn)) return cache.get(fn);
    if (visiting.has(fn)) return false;
    visiting.add(fn);
    const events = [...binding.reassignments, ...binding.memberAssignments];
    if (events.some(event => (event.ownerFunction ?? null) === fn)) {
      cache.set(fn, true);
      visiting.delete(fn);
      return true;
    }
    let result = false;
    for (const call of this.callsByOwner.get(fn) ?? []) {
      if (!call.callee) continue;
      if (this.functionMayMutateBinding(call.callee, binding, visiting, cache)) {
        result = true;
        break;
      }
    }
    visiting.delete(fn);
    if (!this.building) cache.set(fn, result);
    return result;
  }

  bindingMutationCache(binding) {
    let cache = this.mutationFunctionCache.get(binding);
    if (!cache) {
      cache = new Map();
      this.mutationFunctionCache.set(binding, cache);
    }
    return cache;
  }

  eventSequencesBefore(binding, position, mutationPosition = position) {
    if (binding.reassignments.length === 0 && binding.memberAssignments.length === 0) {
      return [[]];
    }
    if (this.building) {
      const owner = this.ownerFunctionAt(position);
      return this.prefixEventSequences(binding, owner, position, mutationPosition, new Set());
    }
    let positions = this.sequenceCache.get(binding);
    if (!positions) {
      positions = new Map();
      this.sequenceCache.set(binding, positions);
    }
    const key = `${position}:${mutationPosition}`;
    if (positions.has(key)) return positions.get(key);
    const owner = this.ownerFunctionAt(position);
    const sequences = this.prefixEventSequences(
      binding,
      owner,
      position,
      mutationPosition,
      new Set()
    );
    positions.set(key, sequences);
    return sequences;
  }

  prefixEventSequences(binding, owner, cutoff, mutationCutoff, visiting) {
    const local = this.localEventSequence(binding, owner, cutoff, mutationCutoff, false, visiting);
    if (owner === null) return [local];
    const calls = this.functionCalls.get(owner) ?? [];
    if (calls.length === 0) return [local];
    const paths = [];
    for (const call of calls) {
      if (visiting.has(call.node)) continue;
      const stack = new Set(visiting);
      stack.add(call.node);
      const callOwner = call.ownerFunction ?? null;
      const prefixes = this.prefixEventSequences(
        binding,
        callOwner,
        call.node.end,
        call.node.end,
        stack
      );
      for (const prefix of prefixes) {
        paths.push([...prefix, ...local]);
        if (paths.length >= 32) break;
      }
      if (paths.length >= 32) break;
    }
    return paths.length > 0 ? paths : [local];
  }

  compareEventOrders(left, right) {
    const length = Math.max(left.length, right.length);
    for (let index = 0; index < length; index++) {
      const leftValue = left[index] ?? -Infinity;
      const rightValue = right[index] ?? -Infinity;
      if (leftValue !== rightValue) return leftValue - rightValue;
    }
    return 0;
  }

  eventOrderWithinOwner(event, owner) {
    if (event.aliasCall && (event.ownerFunction ?? null) === owner) {
      return [event.aliasCall.end, ...(event.aliasOrder ?? [event.sequence ?? event.start])];
    }
    return [event.start];
  }

  localEventSequence(
    binding,
    owner,
    cutoff,
    mutationCutoff,
    inheritedConditional,
    visiting,
    prefix = [],
    reassignmentsAllowed = true
  ) {
    return this.collectLocalEventSequence(
      binding,
      owner,
      cutoff,
      mutationCutoff,
      inheritedConditional,
      visiting,
      prefix,
      reassignmentsAllowed
    ).map(item => item.event);
  }

  skippedReassignmentOrder(event, order) {
    // Preserve the owner-relative order (which carries call-site coordinates
    // for propagated mutations) and complete at the reassignment's end so
    // mutations nested in the RHS stay before the binding update while
    // mutations after it remain suppressed.
    const completed = order.slice(0, -1);
    completed.push(event.end ?? order[order.length - 1] ?? event.start, Infinity);
    return completed;
  }

  isEnclosingOwner(candidate, owner) {
    if (candidate === null) return true;
    if (owner === null) return false;
    if (candidate === owner) return true;
    return (
      typeof candidate.start === 'number' &&
      typeof candidate.end === 'number' &&
      typeof owner.start === 'number' &&
      typeof owner.end === 'number' &&
      candidate.start <= owner.start &&
      owner.end <= candidate.end
    );
  }

  effectiveReassignmentsBeforeLookup(
    binding,
    owner,
    cutoff,
    inheritedConditional,
    visiting = new Set()
  ) {
    const entries = [];
    for (const event of binding.reassignments) {
      if ((event.ownerFunction ?? null) !== owner) continue;
      const start = event.aliasCall ? event.aliasCall.end : event.start;
      if (start >= cutoff) continue;
      entries.push({
        reassignment: event,
        conditional: Boolean(event.conditional || inheritedConditional),
        order: this.eventOrderWithinOwner(event, owner),
        precedesLookup: true,
      });
    }
    for (const call of this.callsByOwner.get(owner) ?? []) {
      if (!call.callee) continue;
      if (call.node.end > cutoff) continue;
      if (visiting.has(call.callee) || visiting.has(call.node)) continue;
      const nextVisiting = new Set(visiting);
      nextVisiting.add(call.callee);
      nextVisiting.add(call.node);
      for (const entry of this.effectiveReassignmentsBeforeLookup(
        binding,
        call.callee,
        Infinity,
        inheritedConditional || call.conditional,
        nextVisiting
      )) {
        entries.push({
          ...entry,
          order: [call.node.end, ...entry.order],
        });
      }
    }
    return entries;
  }

  expressionAliasesBinding(node, scope, position, owner, binding, seen = new Set()) {
    const value = unwrap(node);
    if (!value) return false;
    switch (value.type) {
      case 'Identifier': {
        const resolved = this.resolveBinding(value.name, scope);
        if (!resolved) return false;
        if (resolved === binding) return true;
        if (seen.has(resolved)) return false;
        const nextSeen = new Set(seen);
        nextSeen.add(resolved);
        const entries = this.effectiveReassignmentsBeforeLookup(resolved, owner, position, false);
        for (const reassignment of resolved.reassignments) {
          const reassignmentOwner = reassignment.ownerFunction ?? null;
          if (reassignmentOwner === owner) continue;
          if (!this.isEnclosingOwner(reassignmentOwner, owner)) continue;
          entries.push({
            reassignment,
            conditional: Boolean(reassignment.conditional),
            order: this.eventOrderWithinOwner(reassignment, reassignmentOwner),
            precedesLookup: reassignmentOwner === owner || reassignment.start < position,
          });
        }
        entries.sort((left, right) => this.compareEventOrders(right.order, left.order));
        for (const entry of entries) {
          const reassignment = entry.reassignment;
          const reassignmentOwner = reassignment.ownerFunction ?? null;
          if (reassignment.operator === '=') {
            if (
              this.expressionAliasesBinding(
                reassignment.right,
                reassignment.scope,
                reassignment.start,
                reassignmentOwner,
                binding,
                nextSeen
              )
            ) {
              return true;
            }
            if (!entry.conditional && entry.precedesLookup) return false;
            continue;
          }
          if (isLogicalAssignmentOperator(reassignment.operator)) {
            if (
              this.expressionAliasesBinding(
                reassignment.right,
                reassignment.scope,
                reassignment.start,
                reassignmentOwner,
                binding,
                nextSeen
              )
            ) {
              return true;
            }
            continue;
          }
          if (!entry.conditional && entry.precedesLookup) return false;
        }
        return Boolean(
          resolved.init &&
          this.expressionAliasesBinding(
            resolved.init,
            resolved.locationScope ?? resolved.scope,
            resolved.locationStart ?? position,
            owner,
            binding,
            nextSeen
          )
        );
      }
      case 'ConditionalExpression':
        return (
          this.expressionAliasesBinding(value.consequent, scope, position, owner, binding, seen) ||
          this.expressionAliasesBinding(value.alternate, scope, position, owner, binding, seen)
        );
      case 'LogicalExpression':
        return (
          this.expressionAliasesBinding(value.left, scope, position, owner, binding, seen) ||
          this.expressionAliasesBinding(value.right, scope, position, owner, binding, seen)
        );
      case 'SequenceExpression': {
        const last = value.expressions[value.expressions.length - 1];
        return last
          ? this.expressionAliasesBinding(last, scope, position, owner, binding, seen)
          : false;
      }
      case 'AssignmentExpression':
        if (value.operator === '=') {
          return this.expressionAliasesBinding(value.right, scope, position, owner, binding, seen);
        }
        if (isLogicalAssignmentOperator(value.operator)) {
          return (
            this.expressionAliasesBinding(value.left, scope, position, owner, binding, seen) ||
            this.expressionAliasesBinding(value.right, scope, position, owner, binding, seen)
          );
        }
        return false;
      case 'AwaitExpression':
        return this.expressionAliasesBinding(value.argument, scope, position, owner, binding, seen);
      default:
        return false;
    }
  }

  reassignmentUnconditionallyRebinds(binding, event) {
    if (event.conditional) return false;
    if (event.operator !== '=') return false;
    return !this.expressionAliasesBinding(
      event.right,
      event.scope,
      event.start,
      event.ownerFunction ?? null,
      binding
    );
  }

  collectLocalEventSequence(
    binding,
    owner,
    cutoff,
    mutationCutoff,
    inheritedConditional,
    visiting,
    prefix = [],
    reassignmentsAllowed = true
  ) {
    const items = [];
    const skippedReassignmentOrders = [];
    const conditionalSkippedReassignmentOrders = [];
    for (const event of [...binding.reassignments, ...binding.memberAssignments]) {
      if ((event.ownerFunction ?? null) !== owner) continue;
      const start = event.aliasCall ? event.aliasCall.end : event.start;
      const order = this.eventOrderWithinOwner(event, owner);
      if (event.kind === 'reassignment') {
        if (!reassignmentsAllowed || start >= cutoff) {
          const skippedOrder = this.skippedReassignmentOrder(event, order);
          if (!this.reassignmentUnconditionallyRebinds(binding, event)) {
            conditionalSkippedReassignmentOrders.push(skippedOrder);
          } else {
            skippedReassignmentOrders.push(skippedOrder);
          }
          continue;
        }
      } else {
        if (start >= mutationCutoff) continue;
        if (
          skippedReassignmentOrders.some(
            skippedOrder => this.compareEventOrders(skippedOrder, order) <= 0
          )
        ) {
          continue;
        }
        if (
          conditionalSkippedReassignmentOrders.some(
            skippedOrder => this.compareEventOrders(skippedOrder, order) <= 0
          )
        ) {
          items.push({
            kind: 'event',
            order: [...prefix, ...order],
            event: { ...event, conditional: true },
          });
          continue;
        }
      }
      items.push({
        kind: 'event',
        order: [...prefix, ...order],
        event,
      });
    }
    const mutationCache = this.bindingMutationCache(binding);
    for (const call of this.callsByOwner.get(owner) ?? []) {
      if (call.node.end > mutationCutoff) continue;
      if (visiting.has(call.node)) continue;
      if (!call.callee) continue;
      if (!this.functionMayMutateBinding(call.callee, binding, new Set(), mutationCache)) {
        continue;
      }
      if (
        skippedReassignmentOrders.some(
          skippedOrder => this.compareEventOrders(skippedOrder, [call.node.end]) <= 0
        )
      ) {
        continue;
      }
      const conditional = conditionalSkippedReassignmentOrders.some(
        skippedOrder => this.compareEventOrders(skippedOrder, [call.node.end]) <= 0
      );
      items.push({
        kind: 'call',
        order: [...prefix, call.node.end],
        call,
        conditional,
      });
    }
    items.sort(
      (left, right) =>
        this.compareEventOrders(left.order, right.order) || (left.kind === 'event' ? -1 : 1)
    );
    const sequence = [];
    for (const item of items) {
      if (item.kind === 'event') {
        sequence.push({
          order: item.order,
          event: {
            ...item.event,
            conditional: Boolean(item.event.conditional || inheritedConditional),
          },
        });
        continue;
      }
      const call = item.call;
      const callee = call.callee;
      if (!callee || visiting.has(callee) || visiting.has(call.node)) continue;
      const nextVisiting = new Set(visiting);
      nextVisiting.add(callee);
      nextVisiting.add(call.node);
      const callConditional =
        inheritedConditional ||
        item.conditional ||
        call.conditional ||
        binding.declarationFunction !== (call.ownerFunction ?? null);
      sequence.push(
        ...this.collectLocalEventSequence(
          binding,
          callee,
          Infinity,
          Infinity,
          callConditional,
          nextVisiting,
          item.order,
          reassignmentsAllowed && call.node.end <= cutoff
        )
      );
    }
    sequence.sort((left, right) => this.compareEventOrders(left.order, right.order));
    return sequence;
  }

  candidateShortCircuits(candidate, operator) {
    const projected = this.projectCandidateInit(candidate, new Set());
    const node = unwrap(projected?.node ?? candidate.init);
    if (!node) return false;
    if (isAlwaysTruthyExpression(node)) return true;
    const literal = literalString(node);
    if (literal !== null) {
      if (operator === '??=') return true;
      return literal.length > 0;
    }
    if (operator === '??=') {
      if (node.type === 'Literal' && node.value === null) return false;
      if (node.type === 'Identifier' && node.name === 'undefined') return false;
    }
    return false;
  }

  applyReassignment(candidates, event) {
    const candidate = {
      init: event.right,
      initPath: [],
      scope: event.scope,
      pos: event.start,
      memberAssignments: [],
      parameterInitial: false,
    };
    if (event.operator === '=') {
      return event.conditional ? [...candidates, candidate] : [candidate];
    }
    if (event.operator === '||=' || event.operator === '??=') {
      if (candidates.every(item => this.candidateShortCircuits(item, event.operator))) {
        return candidates;
      }
      return [...candidates, candidate];
    }
    return [...candidates, candidate];
  }

  resolveEffectiveBinding(binding, position, mutationPosition = position) {
    const sequences = this.eventSequencesBefore(binding, position, mutationPosition);
    const initial = () => ({
      init: binding.init,
      scope: binding.locationScope ?? binding.scope,
      pos: binding.locationStart ?? -1,
      initPath: binding.initPath ?? [],
      memberAssignments: [],
      parameterInitial: binding.kind === 'parameter',
    });
    const candidates = [];
    for (const events of sequences) {
      let current = [initial()];
      for (const event of events) {
        if (event.kind === 'reassignment') {
          current = this.applyReassignment(current, event);
          continue;
        }
        for (const candidate of current) {
          candidate.memberAssignments.push(event);
        }
      }
      candidates.push(...current);
    }
    if (candidates.length === 0) candidates.push(initial());
    const last = candidates[candidates.length - 1];
    return {
      init: last.init,
      initScope: last.scope,
      initPos: last.pos,
      candidates,
    };
  }

  resolveValue(node, scope, position, seen = new Set()) {
    const value = unwrap(node);
    if (!value) return null;
    if (value.type !== 'Identifier') return value;
    const binding = this.resolveBinding(value.name, scope);
    if (!binding) return null;
    if (seen.has(binding)) return null;
    seen.add(binding);
    const effective = this.resolveEffectiveBinding(binding, position);
    if (effective.candidates.length === 0) return null;
    const resolved = [];
    for (const candidate of effective.candidates) {
      if (!candidate.init) return null;
      const init = this.projectCandidateInit(candidate, seen);
      if (!init) return null;
      const value = this.resolveValue(init.node, init.scope, init.pos, new Set(seen));
      if (!value) return null;
      resolved.push(value);
    }
    if (resolved.length === 1) return resolved[0];
    const firstLiteral = literalString(resolved[0]);
    if (firstLiteral !== null && resolved.every(item => literalString(item) === firstLiteral)) {
      return resolved[0];
    }
    return null;
  }

  stringValue(node, scope, position) {
    return literalString(this.resolveValue(node, scope, position, new Set()));
  }

  bindingFunctionNodeActive(binding, effective) {
    if (!binding.functionNode) return false;
    if (effective.candidates.length === 0) return true;
    const seen = new Set([binding]);
    for (const candidate of effective.candidates) {
      if (!candidate.init) return true;
      if (!this.candidateResolvesToReplacementFunction(candidate, binding, seen)) return true;
    }
    return false;
  }

  candidateResolvesToReplacementFunction(candidate, binding, seen) {
    const projected = this.projectCandidateInit(candidate, new Set(seen));
    if (!projected) return false;
    return this.expressionResolvesToReplacementFunction(
      projected.node,
      projected.scope,
      projected.pos,
      binding,
      new Set(seen)
    );
  }

  // Returns true when the expression definitely evaluates to something other
  // than the original function (a replacement function or a non-function
  // value). Returns false when the original function might still be reachable
  // or the replacement cannot be resolved.
  expressionResolvesToReplacementFunction(node, scope, position, originalBinding, seen) {
    const value = unwrap(node);
    if (!value) return false;
    if (isFunctionNode(value)) return true;
    switch (value.type) {
      case 'ConditionalExpression':
        return (
          this.expressionResolvesToReplacementFunction(
            value.consequent,
            scope,
            position,
            originalBinding,
            seen
          ) &&
          this.expressionResolvesToReplacementFunction(
            value.alternate,
            scope,
            position,
            originalBinding,
            seen
          )
        );
      case 'LogicalExpression':
        return (
          this.expressionResolvesToReplacementFunction(
            value.left,
            scope,
            position,
            originalBinding,
            seen
          ) &&
          this.expressionResolvesToReplacementFunction(
            value.right,
            scope,
            position,
            originalBinding,
            seen
          )
        );
      case 'Identifier': {
        const binding = this.resolveBinding(value.name, scope);
        if (!binding || binding === originalBinding || seen.has(binding)) return false;
        const nextSeen = new Set(seen);
        nextSeen.add(binding);
        const effective = this.resolveEffectiveBinding(binding, position);
        if (effective.candidates.length === 0) return false;
        for (const candidate of effective.candidates) {
          if (!candidate.init) {
            if (!binding.functionNode) return false;
            continue;
          }
          if (!this.candidateResolvesToReplacementFunction(candidate, originalBinding, nextSeen)) {
            return false;
          }
        }
        return true;
      }
      case 'MemberExpression': {
        const propertyName = this.memberPropertyName(value, scope, position);
        if (propertyName === null) return false;
        const objectNode = unwrap(value.object);
        if (objectNode?.type === 'ThisExpression') {
          let found = false;
          for (const assignment of this.thisMemberAssignments) {
            if (assignment.property === propertyName) {
              found = true;
              if (seen.has(assignment)) return false;
              const nextSeen = new Set(seen);
              nextSeen.add(assignment);
              if (
                !this.expressionResolvesToReplacementFunction(
                  assignment.right,
                  assignment.scope,
                  assignment.start,
                  originalBinding,
                  nextSeen
                )
              ) {
                return false;
              }
            } else if (assignment.property === null) {
              return false;
            }
          }
          return found;
        }
        const resolveSeen = new Set(seen);
        resolveSeen.add(originalBinding);
        const resolved = unwrap(this.resolveValue(value.object, scope, position, resolveSeen));
        if (resolved?.type === 'ObjectExpression') {
          if (seen.has(resolved)) return false;
          const objectSeen = new Set(seen);
          objectSeen.add(resolved);
          let found = false;
          for (const property of resolved.properties) {
            if (property.type === 'SpreadElement') return false;
            if (property.type !== 'Property') continue;
            const name = this.staticPropertyName(property, scope, position);
            if (name === propertyName) {
              found = true;
              if (
                !this.expressionResolvesToReplacementFunction(
                  property.value,
                  scope,
                  position,
                  originalBinding,
                  objectSeen
                )
              ) {
                return false;
              }
            } else if (name === null) {
              return false;
            }
          }
          return found;
        }
        if (resolved?.type === 'ArrayExpression' && /^\d+$/.test(propertyName)) {
          if (seen.has(resolved)) return false;
          const arraySeen = new Set(seen);
          arraySeen.add(resolved);
          const element = resolved.elements[Number(propertyName)];
          if (!element || element.type === 'SpreadElement') return false;
          return this.expressionResolvesToReplacementFunction(
            element,
            scope,
            position,
            originalBinding,
            arraySeen
          );
        }
        return false;
      }
      case 'Literal':
      case 'ObjectExpression':
      case 'ArrayExpression':
      case 'TemplateLiteral':
      case 'UnaryExpression':
      case 'BinaryExpression':
      case 'ClassExpression':
      case 'UpdateExpression':
        return true;
      default:
        return false;
    }
  }

  resolveFunctionValues(node, scope, position, seen = new Set()) {
    const value = unwrap(node);
    if (!value) return [];
    if (isFunctionNode(value)) return [value];
    switch (value.type) {
      case 'ConditionalExpression':
      case 'LogicalExpression': {
        const functions = [];
        const branches =
          value.type === 'ConditionalExpression'
            ? [value.consequent, value.alternate]
            : [value.left, value.right];
        for (const branch of branches) {
          for (const fn of this.resolveFunctionValues(branch, scope, position, new Set(seen))) {
            if (!functions.includes(fn)) functions.push(fn);
          }
        }
        return functions;
      }
      case 'Identifier': {
        const binding = this.resolveBinding(value.name, scope);
        if (!binding || seen.has(binding)) return [];
        seen.add(binding);
        const functions = [];
        const effective = this.resolveEffectiveBinding(binding, position);
        for (const candidate of effective.candidates) {
          if (!candidate.init) continue;
          const projected = this.projectCandidateInit(candidate, new Set(seen));
          if (!projected) continue;
          const init = unwrap(projected.node);
          if (isFunctionNode(init)) {
            if (!functions.includes(init)) functions.push(init);
          } else if (init?.type === 'Identifier') {
            for (const fn of this.resolveFunctionValues(
              init,
              projected.scope,
              projected.pos,
              new Set(seen)
            )) {
              if (!functions.includes(fn)) functions.push(fn);
            }
          }
        }
        if (
          this.bindingFunctionNodeActive(binding, effective) &&
          !functions.includes(binding.functionNode)
        ) {
          functions.push(binding.functionNode);
        }
        return functions;
      }
      case 'MemberExpression': {
        const propertyName = this.memberPropertyName(value, scope, position);
        if (propertyName === null) return [];
        const objectNode = unwrap(value.object);
        const functions = [];
        if (objectNode?.type === 'ThisExpression') {
          for (const assignment of this.thisMemberAssignments) {
            if (assignment.property !== propertyName && assignment.property !== null) continue;
            if (seen.has(assignment)) continue;
            const nextSeen = new Set(seen);
            nextSeen.add(assignment);
            for (const fn of this.resolveFunctionValues(
              assignment.right,
              assignment.scope,
              assignment.start,
              nextSeen
            )) {
              if (!functions.includes(fn)) functions.push(fn);
            }
          }
          return functions;
        }
        const resolved = unwrap(this.resolveValue(value.object, scope, position, new Set(seen)));
        if (resolved?.type === 'ObjectExpression') {
          if (seen.has(resolved)) return functions;
          const nextSeen = new Set(seen);
          nextSeen.add(resolved);
          for (const property of resolved.properties) {
            if (property.type !== 'Property') continue;
            if (this.staticPropertyName(property, scope, position) !== propertyName) continue;
            for (const fn of this.resolveFunctionValues(
              property.value,
              scope,
              position,
              nextSeen
            )) {
              if (!functions.includes(fn)) functions.push(fn);
            }
          }
        } else if (resolved?.type === 'ArrayExpression' && /^\d+$/.test(propertyName)) {
          if (seen.has(resolved)) return functions;
          const nextSeen = new Set(seen);
          nextSeen.add(resolved);
          const element = resolved.elements[Number(propertyName)];
          if (element && element.type !== 'SpreadElement') {
            functions.push(...this.resolveFunctionValues(element, scope, position, nextSeen));
          }
        }
        return functions;
      }
      default:
        return [];
    }
  }

  expressionValueNodes(node, scope, position, seen = new Set()) {
    const value = unwrap(node);
    if (!value || seen.has(value)) return [];
    seen.add(value);
    if (value.type === 'Identifier') {
      const binding = this.resolveBinding(value.name, scope);
      if (!binding || seen.has(binding)) return [];
      seen.add(binding);
      const effective = this.resolveEffectiveBinding(binding, position);
      const values = [];
      let parameterInitial = false;
      for (const candidate of effective.candidates) {
        if (candidate.parameterInitial) parameterInitial = true;
        if (!candidate.init) continue;
        const projected = this.projectCandidateInit(candidate, new Set(seen));
        if (!projected) continue;
        values.push(
          ...this.expressionValueNodes(
            projected.node,
            projected.scope,
            projected.pos,
            new Set(seen)
          )
        );
      }
      if (
        this.bindingFunctionNodeActive(binding, effective) &&
        !values.includes(binding.functionNode)
      ) {
        values.push(binding.functionNode);
      }
      if (parameterInitial) {
        this.forEachCallerArgument(binding, (argNode, argScope, argPos) => {
          values.push(...this.expressionValueNodes(argNode, argScope, argPos, new Set(seen)));
        });
      }
      return values;
    }
    switch (value.type) {
      case 'ConditionalExpression':
        return [
          ...this.expressionValueNodes(value.consequent, scope, position, new Set(seen)),
          ...this.expressionValueNodes(value.alternate, scope, position, new Set(seen)),
        ];
      case 'LogicalExpression':
        return [
          ...this.expressionValueNodes(value.left, scope, position, new Set(seen)),
          ...this.expressionValueNodes(value.right, scope, position, new Set(seen)),
        ];
      case 'AwaitExpression':
        return this.expressionValueNodes(value.argument, scope, position, seen);
      case 'MemberExpression': {
        const propertyName = this.memberPropertyName(value, scope, position);
        if (propertyName === null) return [];
        const objectNode = unwrap(value.object);
        if (objectNode?.type === 'ThisExpression') {
          const values = [];
          for (const assignment of this.thisMemberAssignments) {
            if (assignment.property !== propertyName && assignment.property !== null) continue;
            values.push(
              ...this.expressionValueNodes(
                assignment.right,
                assignment.scope,
                assignment.start,
                new Set(seen)
              )
            );
          }
          return values;
        }
        const objects = this.expressionValueNodes(value.object, scope, position, new Set(seen));
        const values = [];
        for (const object of objects) {
          const resolved = unwrap(object);
          if (resolved?.type === 'ObjectExpression') {
            for (const property of resolved.properties) {
              if (property.type !== 'Property') continue;
              if (this.staticPropertyName(property, scope, position) !== propertyName) continue;
              values.push(
                ...this.expressionValueNodes(property.value, scope, position, new Set(seen))
              );
            }
          } else if (resolved?.type === 'ArrayExpression' && /^\d+$/.test(propertyName)) {
            const element = resolved.elements[Number(propertyName)];
            if (element && element.type !== 'SpreadElement') {
              values.push(...this.expressionValueNodes(element, scope, position, new Set(seen)));
            }
          }
        }
        return values;
      }
      case 'CallExpression':
        return this.callReturnValueNodes(value, scope, position, new Set(seen));
      default:
        return [value];
    }
  }

  functionReturnValueNodes(fn, seen = new Set()) {
    if (!fn || seen.has(fn)) return [];
    seen.add(fn);
    const fnScope = this.functionScope.get(fn) ?? this.scopeOf.get(fn) ?? this.globalScope;
    if (!fn.body) return [];
    if (fn.body.type !== 'BlockStatement') {
      return this.expressionValueNodes(
        fn.body,
        this.scopeOf.get(fn.body) ?? fnScope,
        fn.body.start,
        new Set(seen)
      );
    }
    const returns = [];
    collectReturnExpressions(fn.body, returns);
    const values = [];
    for (const returned of returns) {
      values.push(
        ...this.expressionValueNodes(
          returned,
          this.scopeOf.get(returned) ?? fnScope,
          returned.start,
          new Set(seen)
        )
      );
    }
    return values;
  }

  callReturnValueNodes(call, scope, position, seen = new Set()) {
    const values = [];
    for (const fn of this.resolveFunctionValues(call.callee, scope, position, new Set(seen))) {
      values.push(...this.functionReturnValueNodes(fn, new Set(seen)));
    }
    return values;
  }

  resolveCallArgumentBinding(paramBinding, call) {
    const args = call.args ?? call.node?.arguments ?? [];
    const paramIndex = paramBinding.paramIndex;
    for (let index = 0; index < paramIndex; index++) {
      if (args[index]?.type === 'SpreadElement') return null;
    }
    const argument = args[paramIndex];
    if (!argument || argument.type === 'SpreadElement') return null;
    const extracted = this.extractValuePath(
      argument,
      call.scope,
      call.position,
      paramBinding.path ?? []
    );
    if (!extracted) return null;
    return this.resolveTargetBinding(extracted.node, extracted.scope, extracted.pos, new Set());
  }

  resolveTargetBinding(node, scope, position, seen = new Set()) {
    const value = unwrap(node);
    if (!value) return null;
    if (value.type === 'Identifier') return this.resolveBinding(value.name, scope);
    if (value.type !== 'MemberExpression') return null;
    const segments = [];
    let current = value;
    while (current?.type === 'MemberExpression') {
      const property = this.memberPropertyName(current, scope, position);
      if (property === null) return null;
      segments.unshift(property);
      current = unwrap(current.object);
    }
    if (current?.type !== 'Identifier') return null;
    const binding = this.resolveBinding(current.name, scope);
    if (!binding || seen.has(binding)) return null;
    seen.add(binding);
    const effective = this.resolveEffectiveBinding(binding, position);
    for (let index = effective.candidates.length - 1; index >= 0; index--) {
      const candidate = effective.candidates[index];
      if (!candidate.init) continue;
      const projected = this.extractValuePath(
        candidate.init,
        candidate.scope,
        candidate.pos,
        [...(candidate.initPath ?? []), ...segments],
        new Set(seen)
      );
      if (!projected) continue;
      const target = this.resolveTargetBinding(
        projected.node,
        projected.scope,
        projected.pos,
        new Set(seen)
      );
      if (target) return target;
    }
    return null;
  }

  parameterMutationTarget(paramBinding, assignment) {
    const executionStart = assignment.aliasCall
      ? (assignment.appliedAt ?? assignment.start)
      : assignment.start;
    let conditional = false;
    for (const reassignment of paramBinding.reassignments) {
      if (reassignment.start >= executionStart) continue;
      if ((reassignment.ownerFunction ?? null) !== (paramBinding.ownerFunction ?? null)) continue;
      if (reassignment.operator !== '=') continue;
      if (reassignment.conditional) {
        conditional = true;
        continue;
      }
      return { targets: false, conditional: false };
    }
    return { targets: true, conditional };
  }

  extractValuePath(node, scope, position, path, seen = new Set()) {
    let current = node;
    const currentScope = scope;
    let currentPosition = position;
    for (const segment of path ?? []) {
      const resolved =
        unwrap(this.resolveValue(current, currentScope, currentPosition, new Set(seen))) ??
        unwrap(current);
      if (typeof segment === 'number') {
        if (!resolved || resolved.type !== 'ArrayExpression') return null;
        const element = resolved.elements[segment];
        if (!element || element.type === 'SpreadElement') return null;
        current = element;
      } else {
        if (!resolved || resolved.type !== 'ObjectExpression') return null;
        let found = null;
        for (const property of resolved.properties) {
          if (property.type !== 'Property') continue;
          if (this.staticPropertyName(property, currentScope, currentPosition) === segment) {
            found = property.value;
          }
        }
        if (!found) return null;
        current = found;
      }
      currentPosition = current.start ?? currentPosition;
    }
    return { node: current, scope: currentScope, pos: current.start ?? currentPosition };
  }

  extractArgumentForBinding(binding, call) {
    const argument = call.args?.[binding.paramIndex];
    if (!argument || argument.type === 'SpreadElement') return null;
    return this.extractValuePath(argument, call.scope, call.position, binding.path);
  }

  projectCandidateInit(candidate, seen = new Set()) {
    if (!candidate?.init) return null;
    const path = candidate.initPath ?? [];
    if (path.length === 0) {
      return { node: candidate.init, scope: candidate.scope, pos: candidate.pos };
    }
    return this.extractValuePath(
      candidate.init,
      candidate.scope,
      candidate.pos,
      path,
      new Set(seen)
    );
  }

  forEachCallerArgument(binding, callback) {
    if (binding.paramIndex === null || binding.paramIndex === undefined) return;
    if (!binding.ownerFunction) return;
    const calls = this.functionCalls.get(binding.ownerFunction);
    if (!calls) return;
    for (const call of calls) {
      if (call.viaCallback) continue;
      const extracted = this.extractArgumentForBinding(binding, call);
      if (extracted) callback(extracted.node, extracted.scope, extracted.pos);
    }
  }

  isUndefinedExpression(node) {
    const value = unwrap(node);
    if (!value) return false;
    if (value.type === 'Identifier') return value.name === 'undefined';
    return value.type === 'UnaryExpression' && value.operator === 'void';
  }

  pathGenuinelyMissing(node, path, scope, position) {
    let current = node;
    let currentPosition = position;
    for (let index = 0; index < (path ?? []).length; index++) {
      const segment = path[index];
      const resolved =
        unwrap(this.resolveValue(current, scope, currentPosition, new Set())) ?? unwrap(current);
      if (typeof segment === 'number') {
        if (resolved?.type !== 'ArrayExpression') return false;
        if (resolved.elements.some(element => element?.type === 'SpreadElement')) return false;
        const element = resolved.elements[segment];
        if (!element || element.type === 'SpreadElement') {
          return index === path.length - 1;
        }
        current = element;
      } else {
        if (resolved?.type !== 'ObjectExpression') return false;
        if (resolved.properties.some(property => property.type === 'SpreadElement')) return false;
        let found = null;
        for (const property of resolved.properties) {
          if (property.type !== 'Property') continue;
          if (this.staticPropertyName(property, scope, currentPosition) === segment) {
            found = property.value;
            break;
          }
        }
        if (!found) return index === path.length - 1;
        current = found;
      }
      currentPosition = current.start ?? currentPosition;
    }
    return false;
  }

  callerArgumentState(binding, call) {
    const args = call.args ?? call.node?.arguments ?? [];
    const paramIndex = binding.paramIndex;
    for (let index = 0; index < paramIndex; index++) {
      if (args[index]?.type === 'SpreadElement') return { kind: 'unknown' };
    }
    const argument = args[paramIndex];
    if (!argument) return { kind: 'absent' };
    if (argument.type === 'SpreadElement') return { kind: 'unknown' };
    if (this.isUndefinedExpression(argument)) return { kind: 'absent' };
    const path = binding.path ?? [];
    if (path.length === 0) {
      return {
        kind: 'value',
        node: argument,
        scope: call.scope,
        pos: argument.start ?? call.position,
        mutationPosition: call.node.end ?? call.position,
      };
    }
    const projected = this.extractValuePath(argument, call.scope, call.position, path);
    if (projected) {
      return {
        kind: 'value',
        ...projected,
        mutationPosition: call.node.end ?? call.position,
      };
    }
    if (
      binding.defaultSource === 'binding' &&
      this.pathGenuinelyMissing(argument, path, call.scope, call.position)
    ) {
      return { kind: 'default' };
    }
    return { kind: 'unknown' };
  }

  parameterCallerStates(binding) {
    if (binding.paramIndex === null || binding.paramIndex === undefined) {
      return { sawCall: false, states: [] };
    }
    if (!binding.ownerFunction) return { sawCall: false, states: [] };
    const calls = this.functionCalls.get(binding.ownerFunction);
    if (!calls || calls.length === 0) return { sawCall: false, states: [] };
    const directCalls = calls.filter(call => !call.viaCallback);
    if (directCalls.length === 0) return { sawCall: false, states: [] };
    return {
      sawCall: true,
      states: directCalls.map(call => this.callerArgumentState(binding, call)),
    };
  }

  compoundRefusal(operator, current, rightRefuses) {
    if (operator === '=') return rightRefuses;
    if (operator === '||=' || operator === '??=' || operator === '||' || operator === '??') {
      return current;
    }
    if (operator === '&&=' || operator === '&&') return current && rightRefuses;
    return current && rightRefuses;
  }

  anyCallerArgument(binding, predicate) {
    let found = false;
    this.forEachCallerArgument(binding, (node, scope, position) => {
      if (!found && predicate(node, scope, position)) found = true;
    });
    return found;
  }

  isFetchLikeExpression(node, scope, position, seen = new Set()) {
    const value = unwrap(node);
    if (!value) return false;
    switch (value.type) {
      case 'Identifier': {
        if (value.name === 'fetch') return true;
        const binding = this.resolveBinding(value.name, scope);
        if (!binding) return false;
        if (seen.has(binding)) return false;
        seen.add(binding);
        const effective = this.resolveEffectiveBinding(binding, position);
        for (const candidate of effective.candidates) {
          if (!candidate.init) continue;
          const projected = this.projectCandidateInit(candidate, new Set(seen));
          if (
            projected &&
            this.isFetchLikeExpression(
              projected.node,
              projected.scope,
              projected.pos,
              new Set(seen)
            )
          ) {
            return true;
          }
        }
        if (
          binding.kind === 'parameter' &&
          this.anyCallerArgument(binding, (argNode, argScope, argPos) =>
            this.isFetchLikeExpression(argNode, argScope, argPos, new Set(seen))
          )
        ) {
          return true;
        }
        return false;
      }
      case 'MemberExpression':
        return this.memberPropertyName(value, scope, position) === 'fetch';
      case 'LogicalExpression':
        return (
          this.isFetchLikeExpression(value.left, scope, position, new Set(seen)) ||
          this.isFetchLikeExpression(value.right, scope, position, new Set(seen))
        );
      case 'ConditionalExpression':
        return (
          this.isFetchLikeExpression(value.consequent, scope, position, new Set(seen)) ||
          this.isFetchLikeExpression(value.alternate, scope, position, new Set(seen))
        );
      default:
        return false;
    }
  }

  isFetchWithTimeoutExpression(callee, scope, position) {
    const value = unwrap(callee);
    if (value?.type === 'Identifier') return value.name === 'fetchWithTimeout';
    if (value?.type === 'MemberExpression') {
      return this.memberPropertyName(value, scope, position) === 'fetchWithTimeout';
    }
    return false;
  }

  isRequestExpression(callee, scope, position) {
    const value = unwrap(callee);
    if (value?.type === 'Identifier') return value.name === 'Request';
    if (value?.type === 'MemberExpression') {
      return this.memberPropertyName(value, scope, position) === 'Request';
    }
    return false;
  }

  credentialsIncluded(node, scope, position, seen = new Set()) {
    const value = unwrap(node);
    if (!value) return false;
    switch (value.type) {
      case 'ConditionalExpression':
        return (
          this.credentialsIncluded(value.consequent, scope, position, new Set(seen)) ||
          this.credentialsIncluded(value.alternate, scope, position, new Set(seen))
        );
      case 'LogicalExpression':
        return (
          this.credentialsIncluded(value.left, scope, position, new Set(seen)) ||
          this.credentialsIncluded(value.right, scope, position, new Set(seen))
        );
      case 'Identifier': {
        const binding = this.resolveBinding(value.name, scope);
        if (!binding) return false;
        if (seen.has(binding)) return false;
        seen.add(binding);
        const effective = this.resolveEffectiveBinding(binding, position);
        let parameterInitial = false;
        for (const candidate of effective.candidates) {
          if (candidate.parameterInitial) parameterInitial = true;
          const projected = this.projectCandidateInit(candidate, seen);
          if (
            projected &&
            this.credentialsIncluded(projected.node, projected.scope, projected.pos, new Set(seen))
          ) {
            return true;
          }
        }
        if (parameterInitial) {
          let found = false;
          this.forEachCallerArgument(binding, (argNode, argScope, argPos) => {
            if (!found && this.credentialsIncluded(argNode, argScope, argPos, new Set(seen))) {
              found = true;
            }
          });
          if (found) return true;
        }
        return false;
      }
      default: {
        const literal = this.stringValue(node, scope, position);
        return literal === 'include' || literal === 'same-origin';
      }
    }
  }

  headersInitHasCredentialHeaders(args, scope, position, seen) {
    for (const argument of args) {
      if (!argument) continue;
      if (argument.type === 'SpreadElement') {
        if (
          this.expressionHasCredentialHeaders(argument.argument, scope, position, new Set(seen))
        ) {
          return true;
        }
        continue;
      }
      const resolved =
        unwrap(this.resolveValue(argument, scope, position, new Set())) ?? unwrap(argument);
      if (resolved?.type !== 'ArrayExpression') {
        if (this.expressionHasCredentialHeaders(argument, scope, position, new Set(seen))) {
          return true;
        }
        continue;
      }
      for (const element of resolved.elements) {
        if (!element) continue;
        if (element.type === 'SpreadElement') {
          if (
            this.expressionHasCredentialHeaders(element.argument, scope, position, new Set(seen))
          ) {
            return true;
          }
          continue;
        }
        const entry =
          unwrap(this.resolveValue(element, scope, position, new Set())) ?? unwrap(element);
        if (entry?.type !== 'ArrayExpression') {
          if (this.expressionHasCredentialHeaders(element, scope, position, new Set(seen))) {
            return true;
          }
          continue;
        }
        const nameNode = entry.elements[0];
        if (!nameNode || nameNode.type === 'SpreadElement') continue;
        const name = this.stringValue(nameNode, scope, position);
        if (name !== null) {
          if (isCredentialHeaderName(name)) return true;
          continue;
        }
        if (this.expressionHasCredentialHeaders(nameNode, scope, position, new Set(seen))) {
          return true;
        }
      }
    }
    return false;
  }

  callHasCredentialHeaders(callee, scope, position, seen) {
    const target = unwrap(callee);
    if (target?.type === 'Identifier') {
      return this.identifierHasCredentialHeaders(target, scope, position, seen);
    }
    return false;
  }

  identifierHasCredentialHeaders(identifier, scope, position, seen) {
    const name = identifier.name;
    const binding = this.resolveBinding(name, scope);
    if (!binding) return CREDENTIAL_IDENTIFIER_PATTERN.test(name);
    if (seen.has(binding)) return false;
    seen.add(binding);
    const effective = this.resolveEffectiveBinding(binding, position);
    let hadInit = false;
    let parameterInitial = false;
    for (const candidate of effective.candidates) {
      if (candidate.parameterInitial) parameterInitial = true;
      for (const assignment of candidate.memberAssignments) {
        if (assignment.property === null || isCredentialHeaderName(assignment.property)) {
          return true;
        }
      }
      if (!candidate.init) continue;
      const projected = this.projectCandidateInit(candidate, seen);
      if (!projected) continue;
      hadInit = true;
      const init = unwrap(projected.node);
      if (isFunctionNode(init)) {
        if (this.functionReturnCredentialHeaders(init, new Set(seen))) return true;
        continue;
      }
      if (
        this.expressionHasCredentialHeaders(
          projected.node,
          projected.scope,
          projected.pos,
          new Set(seen)
        )
      ) {
        return true;
      }
    }
    if (parameterInitial) {
      if (
        this.anyCallerArgument(binding, (argNode, argScope, argPos) =>
          this.expressionHasCredentialHeaders(argNode, argScope, argPos, new Set(seen))
        )
      ) {
        return true;
      }
    }
    if (this.bindingFunctionNodeActive(binding, effective)) {
      return this.functionReturnCredentialHeaders(binding.functionNode, seen);
    }
    if (hadInit) return false;
    if (binding.kind === 'parameter') return CREDENTIAL_IDENTIFIER_PATTERN.test(name);
    return CREDENTIAL_IDENTIFIER_PATTERN.test(name);
  }

  functionReturnCredentialHeaders(fn, seen) {
    if (seen.has(fn)) return false;
    seen.add(fn);
    const fnScope = this.functionScope.get(fn) ?? this.scopeOf.get(fn) ?? this.globalScope;
    if (fn.body.type !== 'BlockStatement') {
      return this.expressionHasCredentialHeaders(
        fn.body,
        this.scopeOf.get(fn.body) ?? fnScope,
        fn.body.start,
        new Set(seen)
      );
    }
    const returns = [];
    collectReturnExpressions(fn.body, returns);
    for (const returned of returns) {
      const returnedScope = this.scopeOf.get(returned) ?? fnScope;
      if (
        this.expressionHasCredentialHeaders(returned, returnedScope, returned.start, new Set(seen))
      ) {
        return true;
      }
    }
    return false;
  }

  objectPropertyHasCredentialHeaders(objectNode, propertyName, scope, position, seen = new Set()) {
    const value = unwrap(objectNode);
    if (!value) return false;
    if (seen.has(value)) return false;
    seen.add(value);
    switch (value.type) {
      case 'Identifier': {
        const binding = this.resolveBinding(value.name, scope);
        if (!binding) return false;
        if (seen.has(binding)) return false;
        seen.add(binding);
        const effective = this.resolveEffectiveBinding(binding, position);
        let parameterInitial = false;
        for (const candidate of effective.candidates) {
          if (candidate.parameterInitial) parameterInitial = true;
          const projected = this.projectCandidateInit(candidate, seen);
          if (
            projected &&
            this.objectPropertyHasCredentialHeaders(
              projected.node,
              propertyName,
              projected.scope,
              projected.pos,
              new Set(seen)
            )
          ) {
            return true;
          }
          for (const assignment of candidate.memberAssignments) {
            if (
              (assignment.property === propertyName || assignment.property === null) &&
              this.expressionHasCredentialHeaders(
                assignment.right,
                assignment.scope,
                assignment.start,
                new Set(seen)
              )
            ) {
              return true;
            }
          }
        }
        if (parameterInitial) {
          let found = false;
          this.forEachCallerArgument(binding, (argNode, argScope, argPos) => {
            if (
              !found &&
              this.objectPropertyHasCredentialHeaders(
                argNode,
                propertyName,
                argScope,
                argPos,
                new Set(seen)
              )
            ) {
              found = true;
            }
          });
          if (found) return true;
        }
        return false;
      }
      case 'ObjectExpression': {
        for (const property of value.properties) {
          if (property.type === 'SpreadElement') {
            if (
              this.objectPropertyHasCredentialHeaders(
                property.argument,
                propertyName,
                scope,
                position,
                new Set(seen)
              )
            ) {
              return true;
            }
            continue;
          }
          if (property.type !== 'Property') continue;
          const name = this.staticPropertyName(property, scope, position);
          if (
            (name === propertyName || name === null) &&
            this.expressionHasCredentialHeaders(property.value, scope, position, new Set(seen))
          ) {
            return true;
          }
        }
        return false;
      }
      case 'ConditionalExpression':
        return (
          this.objectPropertyHasCredentialHeaders(
            value.consequent,
            propertyName,
            scope,
            position,
            new Set(seen)
          ) ||
          this.objectPropertyHasCredentialHeaders(
            value.alternate,
            propertyName,
            scope,
            position,
            new Set(seen)
          )
        );
      case 'LogicalExpression':
        return (
          this.objectPropertyHasCredentialHeaders(
            value.left,
            propertyName,
            scope,
            position,
            new Set(seen)
          ) ||
          this.objectPropertyHasCredentialHeaders(
            value.right,
            propertyName,
            scope,
            position,
            new Set(seen)
          )
        );
      case 'AwaitExpression':
        return this.objectPropertyHasCredentialHeaders(
          value.argument,
          propertyName,
          scope,
          position,
          seen
        );
      case 'MemberExpression': {
        const innerProperty = this.memberPropertyName(value, scope, position);
        if (innerProperty === null) return true;
        const valueSeen = new Set(seen);
        valueSeen.delete(value);
        const values = this.expressionValueNodes(value, scope, position, valueSeen);
        if (values.length === 0) return false;
        return values.some(item =>
          this.objectPropertyHasCredentialHeaders(
            item,
            propertyName,
            scope,
            position,
            new Set(seen)
          )
        );
      }
      case 'CallExpression': {
        const values = this.callReturnValueNodes(value, scope, position, new Set(seen));
        if (values.length > 0) {
          return values.some(item =>
            this.objectPropertyHasCredentialHeaders(
              item,
              propertyName,
              scope,
              position,
              new Set(seen)
            )
          );
        }
        return this.callHasCredentialHeaders(value.callee, scope, position, new Set(seen));
      }
      case 'ThisExpression': {
        for (const assignment of this.thisMemberAssignments) {
          if (assignment.property !== propertyName && assignment.property !== null) continue;
          if (
            this.expressionHasCredentialHeaders(
              assignment.right,
              assignment.scope,
              assignment.start,
              new Set(seen)
            )
          ) {
            return true;
          }
        }
        return false;
      }
      default:
        return false;
    }
  }

  expressionHasCredentialHeaders(node, scope, position, seen = new Set()) {
    const value = unwrap(node);
    if (!value) return false;
    if (seen.has(value)) return false;
    seen.add(value);
    switch (value.type) {
      case 'ObjectExpression': {
        for (const property of value.properties) {
          if (property.type === 'SpreadElement') {
            if (
              this.expressionHasCredentialHeaders(property.argument, scope, position, new Set(seen))
            ) {
              return true;
            }
            continue;
          }
          if (property.type !== 'Property') continue;
          const name = this.staticPropertyName(property, scope, position);
          if (name !== null && isCredentialHeaderName(name)) return true;
        }
        return false;
      }
      case 'Identifier':
        return this.identifierHasCredentialHeaders(value, scope, position, seen);
      case 'MemberExpression': {
        const propertyName = this.memberPropertyName(value, scope, position);
        if (propertyName === null) return true;
        return this.objectPropertyHasCredentialHeaders(
          value.object,
          propertyName,
          scope,
          position,
          new Set(seen)
        );
      }
      case 'ArrayExpression':
        return this.headersInitHasCredentialHeaders([value], scope, position, new Set(seen));
      case 'CallExpression':
        if (isHeadersConstructor(value.callee)) {
          return this.headersInitHasCredentialHeaders(
            value.arguments,
            scope,
            position,
            new Set(seen)
          );
        }
        return this.callHasCredentialHeaders(value.callee, scope, position, seen);
      case 'NewExpression':
        if (isHeadersConstructor(value.callee)) {
          return this.headersInitHasCredentialHeaders(
            value.arguments,
            scope,
            position,
            new Set(seen)
          );
        }
        return this.callHasCredentialHeaders(value.callee, scope, position, seen);
      case 'ConditionalExpression':
        return (
          this.expressionHasCredentialHeaders(value.consequent, scope, position, new Set(seen)) ||
          this.expressionHasCredentialHeaders(value.alternate, scope, position, new Set(seen))
        );
      case 'LogicalExpression':
        return (
          this.expressionHasCredentialHeaders(value.left, scope, position, new Set(seen)) ||
          this.expressionHasCredentialHeaders(value.right, scope, position, new Set(seen))
        );
      case 'AwaitExpression':
        return this.expressionHasCredentialHeaders(value.argument, scope, position, seen);
      default:
        return false;
    }
  }

  optionsAreCredentialed(node, scope, position, seen = new Set()) {
    const value = unwrap(node);
    if (!value) return false;
    switch (value.type) {
      case 'ObjectExpression': {
        if (seen.has(value)) return false;
        seen.add(value);
        for (const property of value.properties) {
          if (property.type === 'SpreadElement') {
            if (this.optionsAreCredentialed(property.argument, scope, position, new Set(seen))) {
              return true;
            }
            continue;
          }
          if (property.type !== 'Property') continue;
          const name = this.staticPropertyName(property, scope, position);
          if (
            name === 'headers' &&
            this.expressionHasCredentialHeaders(property.value, scope, position, new Set())
          ) {
            return true;
          }
          if (name === 'credentials' && this.credentialsIncluded(property.value, scope, position)) {
            return true;
          }
        }
        return false;
      }
      case 'Identifier': {
        const binding = this.resolveBinding(value.name, scope);
        if (!binding) return false;
        if (seen.has(binding)) return false;
        seen.add(binding);
        const effective = this.resolveEffectiveBinding(binding, position);
        let parameterInitial = false;
        for (const candidate of effective.candidates) {
          if (candidate.parameterInitial) parameterInitial = true;
          const projected = this.projectCandidateInit(candidate, seen);
          if (
            projected &&
            this.optionsAreCredentialed(
              projected.node,
              projected.scope,
              projected.pos,
              new Set(seen)
            )
          ) {
            return true;
          }
          for (const assignment of candidate.memberAssignments) {
            if (
              assignment.property === 'headers' &&
              this.expressionHasCredentialHeaders(
                assignment.right,
                assignment.scope,
                assignment.start,
                new Set()
              )
            ) {
              return true;
            }
            if (
              assignment.property === 'credentials' &&
              this.credentialsIncluded(assignment.right, assignment.scope, assignment.start)
            ) {
              return true;
            }
          }
        }
        if (
          parameterInitial &&
          this.anyCallerArgument(binding, (argNode, argScope, argPos) =>
            this.optionsAreCredentialed(argNode, argScope, argPos, new Set(seen))
          )
        ) {
          return true;
        }
        return false;
      }
      case 'ConditionalExpression':
        return (
          this.optionsAreCredentialed(value.consequent, scope, position, new Set(seen)) ||
          this.optionsAreCredentialed(value.alternate, scope, position, new Set(seen))
        );
      case 'LogicalExpression':
        return (
          this.optionsAreCredentialed(value.left, scope, position, new Set(seen)) ||
          this.optionsAreCredentialed(value.right, scope, position, new Set(seen))
        );
      case 'AwaitExpression':
        return this.optionsAreCredentialed(value.argument, scope, position, seen);
      default:
        return false;
    }
  }

  isRefusalLiteral(node, scope, position, seen = new Set()) {
    const value = unwrap(node);
    if (!value) return false;
    switch (value.type) {
      case 'ConditionalExpression':
        return (
          this.isRefusalLiteral(value.consequent, scope, position, new Set(seen)) &&
          this.isRefusalLiteral(value.alternate, scope, position, new Set(seen))
        );
      case 'LogicalExpression':
        return (
          this.isRefusalLiteral(value.left, scope, position, new Set(seen)) &&
          this.isRefusalLiteral(value.right, scope, position, new Set(seen))
        );
      case 'Identifier': {
        const binding = this.resolveBinding(value.name, scope);
        if (!binding) return false;
        if (seen.has(binding)) return false;
        seen.add(binding);
        const effective = this.resolveEffectiveBinding(binding, position);
        if (effective.candidates.length === 0) return false;
        for (const candidate of effective.candidates) {
          if (candidate.parameterInitial) {
            const { sawCall, states } = this.parameterCallerStates(binding);
            if (sawCall) {
              for (const state of states) {
                if (state.kind === 'value') {
                  if (!this.isRefusalLiteral(state.node, state.scope, state.pos, new Set(seen))) {
                    return false;
                  }
                  continue;
                }
                if ((state.kind === 'default' || state.kind === 'absent') && candidate.init) {
                  const projected = this.projectCandidateInit(candidate, new Set(seen));
                  if (
                    !projected ||
                    !this.isRefusalLiteral(
                      projected.node,
                      projected.scope,
                      projected.pos,
                      new Set(seen)
                    )
                  ) {
                    return false;
                  }
                  continue;
                }
                return false;
              }
              continue;
            }
          }
          if (!candidate.init) return false;
          const projected = this.projectCandidateInit(candidate, new Set(seen));
          if (!projected) return false;
          if (
            !this.isRefusalLiteral(projected.node, projected.scope, projected.pos, new Set(seen))
          ) {
            return false;
          }
        }
        return true;
      }
      default: {
        const literal =
          literalString(value) ??
          literalString(this.resolveValue(value, scope, position, new Set()));
        return literal === 'manual' || literal === 'error';
      }
    }
  }

  applySpreadObject(object, scope, position, seen, refused) {
    if (seen.has(object)) return false;
    seen.add(object);
    let current = refused;
    for (const property of object.properties) {
      if (property.type === 'SpreadElement') {
        current = this.applySpreadValue(property.argument, scope, position, new Set(seen), current);
        continue;
      }
      if (property.type !== 'Property') continue;
      const name = this.staticPropertyName(property, scope, position);
      if (name === 'redirect') {
        current = this.isRefusalLiteral(property.value, scope, position, new Set(seen));
      } else if (name === null) {
        current = false;
      }
    }
    return current;
  }

  applySpreadValue(node, scope, position, seen, refused) {
    const value = unwrap(node);
    if (!value) return false;
    switch (value.type) {
      case 'ObjectExpression':
        return this.applySpreadObject(value, scope, position, seen, refused);
      case 'Identifier': {
        const binding = this.resolveBinding(value.name, scope);
        if (!binding) return false;
        if (seen.has(binding)) return false;
        seen.add(binding);
        const effective = this.resolveEffectiveBinding(binding, position);
        if (effective.candidates.length === 0) return false;
        let result = true;
        for (const candidate of effective.candidates) {
          let current = true;
          if (candidate.parameterInitial) {
            const { sawCall, states } = this.parameterCallerStates(binding);
            if (sawCall) {
              current = true;
              for (const state of states) {
                if (state.kind === 'value') {
                  if (
                    !this.applySpreadValue(
                      state.node,
                      state.scope,
                      state.pos,
                      new Set(seen),
                      refused
                    )
                  ) {
                    current = false;
                  }
                  continue;
                }
                if ((state.kind === 'default' || state.kind === 'absent') && candidate.init) {
                  const projected = this.projectCandidateInit(candidate, new Set(seen));
                  if (
                    !projected ||
                    !this.applySpreadValue(
                      projected.node,
                      projected.scope,
                      projected.pos,
                      new Set(seen),
                      refused
                    )
                  ) {
                    current = false;
                  }
                  continue;
                }
                current = false;
              }
            } else if (candidate.init) {
              const projected = this.projectCandidateInit(candidate, new Set(seen));
              if (!projected) return false;
              current = this.applySpreadValue(
                projected.node,
                projected.scope,
                projected.pos,
                new Set(seen),
                refused
              );
            } else {
              return false;
            }
          } else {
            if (!candidate.init) return false;
            const projected = this.projectCandidateInit(candidate, new Set(seen));
            if (!projected) return false;
            current = this.applySpreadValue(
              projected.node,
              projected.scope,
              projected.pos,
              new Set(seen),
              refused
            );
          }
          for (const assignment of candidate.memberAssignments) {
            if (assignment.property === 'redirect') {
              const rightRefuses = this.isRefusalLiteral(
                assignment.right,
                assignment.scope,
                assignment.start,
                new Set(seen)
              );
              const refuses = this.compoundRefusal(assignment.operator, current, rightRefuses);
              current = assignment.conditional ? current && refuses : refuses;
            } else if (assignment.property === null) {
              current = false;
            }
          }
          if (!current) result = false;
        }
        return result;
      }
      case 'ConditionalExpression':
        return (
          this.applySpreadValue(value.consequent, scope, position, new Set(seen), refused) &&
          this.applySpreadValue(value.alternate, scope, position, new Set(seen), refused)
        );
      case 'LogicalExpression': {
        if (value.operator === '&&') {
          if (isAlwaysTruthyExpression(value.left)) {
            return this.applySpreadValue(value.right, scope, position, new Set(seen), refused);
          }
          return (
            refused && this.applySpreadValue(value.right, scope, position, new Set(seen), refused)
          );
        }
        if (value.operator === '||' && isAlwaysTruthyExpression(value.left)) {
          return this.applySpreadValue(value.left, scope, position, new Set(seen), refused);
        }
        return (
          this.applySpreadValue(value.left, scope, position, new Set(seen), refused) &&
          this.applySpreadValue(value.right, scope, position, new Set(seen), refused)
        );
      }
      default:
        return false;
    }
  }

  analyzeOptionPaths(node, scope, position, seen = new Set(), mutationPosition = position) {
    const value = unwrap(node);
    if (!value) return [{ credentialed: false, refused: false }];
    switch (value.type) {
      case 'ObjectExpression':
        return [
          {
            credentialed: this.optionsAreCredentialed(value, scope, position, new Set()),
            refused: this.applySpreadObject(value, scope, position, new Set(), false),
          },
        ];
      case 'Identifier': {
        const binding = this.resolveBinding(value.name, scope);
        if (!binding) return [{ credentialed: false, refused: false }];
        if (seen.has(binding)) return [{ credentialed: false, refused: false }];
        seen.add(binding);
        const effective = this.resolveEffectiveBinding(binding, position, mutationPosition);
        const paths = [];
        for (const candidate of effective.candidates) {
          let candidatePaths = [];
          if (candidate.parameterInitial) {
            const { sawCall, states } = this.parameterCallerStates(binding);
            if (sawCall) {
              for (const state of states) {
                if (state.kind === 'value') {
                  candidatePaths.push(
                    ...this.analyzeOptionPaths(
                      state.node,
                      state.scope,
                      state.pos,
                      new Set(seen),
                      state.mutationPosition ?? mutationPosition
                    )
                  );
                  continue;
                }
                if ((state.kind === 'default' || state.kind === 'absent') && candidate.init) {
                  const projected = this.projectCandidateInit(candidate, new Set(seen));
                  if (projected) {
                    candidatePaths.push(
                      ...this.analyzeOptionPaths(
                        projected.node,
                        projected.scope,
                        projected.pos,
                        new Set(seen),
                        mutationPosition
                      )
                    );
                  } else {
                    candidatePaths.push({ credentialed: false, refused: false });
                  }
                  continue;
                }
                if (state.kind === 'unknown' && (binding.path ?? []).length === 0) {
                  candidatePaths.push({ credentialed: true, refused: false });
                } else {
                  candidatePaths.push({ credentialed: false, refused: false });
                }
              }
            } else if (candidate.init) {
              const projected = this.projectCandidateInit(candidate, new Set(seen));
              if (projected) {
                candidatePaths.push(
                  ...this.analyzeOptionPaths(
                    projected.node,
                    projected.scope,
                    projected.pos,
                    new Set(seen),
                    mutationPosition
                  )
                );
              }
            }
          } else if (candidate.init) {
            const projected = this.projectCandidateInit(candidate, new Set(seen));
            if (projected) {
              candidatePaths.push(
                ...this.analyzeOptionPaths(
                  projected.node,
                  projected.scope,
                  projected.pos,
                  new Set(seen),
                  mutationPosition
                )
              );
            }
          }
          if (candidatePaths.length === 0) {
            candidatePaths = [{ credentialed: false, refused: false }];
          }
          for (const assignment of candidate.memberAssignments) {
            for (const path of candidatePaths) {
              if (
                assignment.property === 'headers' &&
                this.expressionHasCredentialHeaders(
                  assignment.right,
                  assignment.scope,
                  assignment.start,
                  new Set()
                )
              ) {
                path.credentialed = true;
              } else if (
                assignment.property === 'credentials' &&
                this.credentialsIncluded(assignment.right, assignment.scope, assignment.start)
              ) {
                path.credentialed = true;
              } else if (assignment.property === 'redirect') {
                const rightRefuses = this.isRefusalLiteral(
                  assignment.right,
                  assignment.scope,
                  assignment.start,
                  new Set()
                );
                const refuses = this.compoundRefusal(
                  assignment.operator,
                  path.refused,
                  rightRefuses
                );
                path.refused = assignment.conditional ? path.refused && refuses : refuses;
              } else if (assignment.property === null) {
                path.refused = false;
              }
            }
          }
          paths.push(...candidatePaths);
        }
        return paths;
      }
      case 'ConditionalExpression':
        return [
          ...this.analyzeOptionPaths(
            value.consequent,
            scope,
            position,
            new Set(seen),
            mutationPosition
          ),
          ...this.analyzeOptionPaths(
            value.alternate,
            scope,
            position,
            new Set(seen),
            mutationPosition
          ),
        ];
      case 'LogicalExpression':
        return [
          ...this.analyzeOptionPaths(value.left, scope, position, new Set(seen), mutationPosition),
          ...this.analyzeOptionPaths(value.right, scope, position, new Set(seen), mutationPosition),
        ];
      case 'AwaitExpression':
        return this.analyzeOptionPaths(
          value.argument,
          scope,
          position,
          new Set(seen),
          mutationPosition
        );
      default:
        return [{ credentialed: false, refused: false }];
    }
  }

  analyzeOptions(node, scope, position, seen = new Set(), mutationPosition = position) {
    const paths = this.analyzeOptionPaths(node, scope, position, seen, mutationPosition);
    let credentialed = false;
    for (const path of paths) {
      if (!path.credentialed) continue;
      credentialed = true;
      if (!path.refused) return 'missing';
    }
    return credentialed ? 'valid' : 'none';
  }

  callMissingRedirect(optionNodes, scope, mutationPosition) {
    for (const option of optionNodes) {
      if (!option) continue;
      if (option.type === 'SpreadElement') return true;
      const position = option.end ?? option.start ?? 0;
      if (this.analyzeOptions(option, scope, position, new Set(), mutationPosition) === 'missing') {
        return true;
      }
    }
    return false;
  }

  hasSpreadArgument(node, maxIndex) {
    const args = node.arguments ?? [];
    const limit = Math.min(maxIndex, args.length - 1);
    for (let index = 0; index <= limit; index++) {
      if (args[index]?.type === 'SpreadElement') return true;
    }
    return false;
  }

  violatingCalls() {
    const calls = [];
    for (const entry of this.callNodes) {
      const { node, scope, position } = entry;
      if (node.type === 'CallExpression') {
        if (this.isFetchLikeExpression(node.callee, scope, position)) {
          if (
            this.hasSpreadArgument(node, 1) ||
            this.callMissingRedirect([node.arguments[1]], scope, node.end)
          ) {
            calls.push(node);
          }
          continue;
        }
        if (this.isFetchWithTimeoutExpression(node.callee, scope, position)) {
          if (
            this.hasSpreadArgument(node, 2) ||
            this.callMissingRedirect([node.arguments[1], node.arguments[2]], scope, node.end)
          ) {
            calls.push(node);
          }
          continue;
        }
      } else if (node.type === 'NewExpression') {
        if (this.isRequestExpression(node.callee, scope, position)) {
          if (
            this.hasSpreadArgument(node, 1) ||
            this.callMissingRedirect([node.arguments[1]], scope, node.end)
          ) {
            calls.push(node);
          }
        }
      }
    }
    calls.sort((left, right) => left.start - right.start);
    return calls;
  }
}

export function violations(files, waivers = baseline) {
  const remaining = [...waivers];
  const errors = [];
  for (const [path, source] of files) {
    const { program, errors: parseErrors } = parseSync(path, source);
    if (parseErrors.length > 0) {
      for (const error of parseErrors) {
        const start = error.labels?.[0]?.start ?? 0;
        const line = source.slice(0, start).split('\n').length;
        errors.push(`Unable to parse ${path}:${line}: ${error.message}`);
      }
      continue;
    }
    const calls = new SourceAnalyzer(program).violatingCalls();
    for (const call of calls) {
      const line = source.slice(0, call.start).split('\n').length;
      const key = `${RULE} ${path}:${line}`;
      const waiverIndex = remaining.indexOf(key);
      if (waiverIndex === -1) {
        errors.push(`Unwaived ${key}`);
      } else {
        remaining.splice(waiverIndex, 1);
      }
    }
  }
  return errors.concat(remaining.map(entry => `Remove stale waiver: ${entry}`));
}

function listScriptFiles(directory) {
  const entries = readdirSync(directory, { withFileTypes: true }).sort((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : 0
  );
  const files = [];
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRECTORIES.has(entry.name)) files.push(...listScriptFiles(path));
      continue;
    }
    if (!CODE_EXTENSIONS.some(extension => entry.name.endsWith(extension))) continue;
    if (/\.(?:test|spec)[.-]/.test(entry.name)) continue;
    files.push(path);
  }
  return files;
}

export function* trackedSources(root = DEFAULT_ROOT) {
  for (const file of listScriptFiles(join(root, 'scripts'))) {
    yield [relative(root, file).replaceAll('\\', '/'), readFileSync(file, 'utf8')];
  }
}

export function run(files = trackedSources()) {
  const errors = violations(files);
  for (const error of errors) console.error(error);
  return errors.length === 0 ? 0 : 1;
}

if (isMainModule(import.meta.url, process.argv[1])) {
  process.exitCode = run();
}
