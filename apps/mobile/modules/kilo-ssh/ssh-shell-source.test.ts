/* eslint-disable import/no-nodejs-modules -- the compile check shells out to the Swift toolchain, which only a Node test can do */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';

import { expect, it } from 'vitest';

import { swiftToolchain, type SwiftToolchain } from '../../src/test/swift-toolchain';

const source = readFileSync(new URL('ios/SshShellSource.swift', import.meta.url), 'utf8');
const toolchain = swiftToolchain();

function runSwiftShellChecks([command, ...compilerArgs]: SwiftToolchain): void {
  const directory = mkdtempSync(join(tmpdir(), 'ssh-shell-source-'));
  const binary = join(directory, 'shell-source-tests');
  try {
    execFileSync(command, [
      ...compilerArgs,
      '-parse-as-library',
      fileURLToPath(new URL('ios/Terminal/TerminalByteSource.swift', import.meta.url)),
      fileURLToPath(new URL('ios/SshShellSource.swift', import.meta.url)),
      fileURLToPath(new URL('tests/SshShellSourceTests.swift', import.meta.url)),
      '-o',
      binary,
    ]);
    expect(execFileSync(binary, { encoding: 'utf8' })).toContain('all checks passed');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

// Hosts without a Swift compiler still execute the production Swift lifecycle
// methods through this small source interpreter, so the tests below verify
// runtime behavior instead of pinning implementation text. The native harness
// above remains the compiler-backed check on Apple hosts.
type Token = { kind: 'word' | 'number' | 'string' | 'symbol'; value: string };

type SwiftType =
  | { kind: 'named'; name: string; optional: boolean }
  | { kind: 'array'; element: SwiftType; optional: boolean }
  | {
      kind: 'tuple';
      labels: (string | undefined)[];
      elements: SwiftType[];
      optional: boolean;
    }
  | { kind: 'function'; optional: boolean };

type SwiftExpr =
  | { kind: 'literal'; value: unknown }
  | { kind: 'ident'; name: string }
  | { kind: 'member'; object: SwiftExpr; name: string; optional: boolean }
  | { kind: 'call'; callee: SwiftExpr; args: SwiftExpr[] }
  | { kind: 'subscript'; object: SwiftExpr; index: SwiftExpr }
  | { kind: 'unary'; op: string; value: SwiftExpr }
  | { kind: 'binary'; op: string; left: SwiftExpr; right: SwiftExpr }
  | { kind: 'ternary'; cond: SwiftExpr; then: SwiftExpr; otherwise: SwiftExpr }
  | { kind: 'closure'; body: SwiftStmt[] }
  | { kind: 'tuple'; elements: SwiftExpr[] }
  | { kind: 'array'; elements: SwiftExpr[] }
  | { kind: 'cast'; value: SwiftExpr; typeName: string; optional: boolean }
  | { kind: 'try'; value: SwiftExpr; optional: boolean }
  | { kind: 'await'; value: SwiftExpr }
  | { kind: 'force'; value: SwiftExpr };

type SwiftCondition =
  | { kind: 'binding'; name: string; value?: SwiftExpr }
  | { kind: 'expr'; value: SwiftExpr };

type SwiftStmt =
  | { kind: 'decl'; name: string; type?: SwiftType; value?: SwiftExpr }
  | { kind: 'assign'; target: SwiftExpr; op: '=' | '+=' | '-='; value: SwiftExpr }
  | { kind: 'expr'; value: SwiftExpr }
  | { kind: 'guard'; conditions: SwiftCondition[]; elseBody: SwiftStmt[] }
  | {
      kind: 'if';
      conditions: SwiftCondition[];
      thenBody: SwiftStmt[];
      elseBody?: SwiftStmt[];
    }
  | { kind: 'return'; value?: SwiftExpr }
  | { kind: 'defer'; body: SwiftStmt[] }
  | { kind: 'doCatch'; doBody: SwiftStmt[]; catchBody: SwiftStmt[] };

type SwiftParam = { external: string; internal: string; type: SwiftType };

type SwiftFunction = {
  name: string;
  params: SwiftParam[];
  body: SwiftStmt[];
  isStatic: boolean;
};

type SwiftProperty = {
  name: string;
  type?: SwiftType;
  initializer?: SwiftExpr;
  getter?: SwiftStmt[];
  isStatic: boolean;
  isLet: boolean;
};

type SwiftClass = {
  name: string;
  properties: Map<string, SwiftProperty>;
  functions: Map<string, SwiftFunction>;
};

const MULTI_CHAR_OPERATORS = [
  '...',
  '?.',
  '->',
  '==',
  '!=',
  '<=',
  '>=',
  '&&',
  '||',
  '??',
  '+=',
  '-=',
] as const;

const MEMBER_MODIFIERS = new Set([
  'private',
  'fileprivate',
  'internal',
  'public',
  'open',
  'final',
  'override',
  'static',
  'lazy',
  'weak',
]);

const BINARY_PRECEDENCE: Record<string, number> = {
  '??': 10,
  '||': 20,
  '&&': 30,
  '==': 40,
  '!=': 40,
  '<': 50,
  '<=': 50,
  '>': 50,
  '>=': 50,
  '+': 60,
  '-': 60,
  '*': 70,
  '/': 70,
};

function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;
  while (index < text.length) {
    const char = text[index] ?? '';
    if (/\s/.test(char)) {
      index += 1;
      continue;
    }
    if (text.startsWith('//', index)) {
      const newline = text.indexOf('\n', index);
      index = newline === -1 ? text.length : newline + 1;
      continue;
    }
    if (text.startsWith('/*', index)) {
      const end = text.indexOf('*/', index + 2);
      index = end === -1 ? text.length : end + 2;
      continue;
    }
    if (char === '"') {
      let value = '';
      index += 1;
      while (index < text.length && text[index] !== '"') {
        if (text[index] === '\\' && index + 1 < text.length) {
          const escaped = text[index + 1] ?? '';
          value += escaped === 'n' ? '\n' : escaped === 't' ? '\t' : escaped;
          index += 2;
        } else {
          value += text[index] ?? '';
          index += 1;
        }
      }
      index += 1;
      tokens.push({ kind: 'string', value });
      continue;
    }
    if (/[A-Za-z_$]/.test(char)) {
      let end = index + 1;
      while (end < text.length && /[A-Za-z0-9_$]/.test(text[end] ?? '')) {
        end += 1;
      }
      tokens.push({ kind: 'word', value: text.slice(index, end) });
      index = end;
      continue;
    }
    if (/[0-9]/.test(char)) {
      let end = index + 1;
      while (end < text.length && /[0-9]/.test(text[end] ?? '')) {
        end += 1;
      }
      tokens.push({ kind: 'number', value: text.slice(index, end) });
      index = end;
      continue;
    }
    const operator = MULTI_CHAR_OPERATORS.find(candidate => text.startsWith(candidate, index));
    if (operator !== undefined) {
      tokens.push({ kind: 'symbol', value: operator });
      index += operator.length;
      continue;
    }
    tokens.push({ kind: 'symbol', value: char });
    index += 1;
  }
  tokens.push({ kind: 'symbol', value: '<eof>' });
  return tokens;
}

function parseSwift(text: string): SwiftClass[] {
  const tokens = tokenize(text);
  let index = 0;
  let allowTrailingClosure = true;

  const current = (): Token => tokens[index] ?? { kind: 'symbol', value: '<eof>' };
  const lookahead = (offset: number): Token =>
    tokens[index + offset] ?? { kind: 'symbol', value: '<eof>' };
  const advance = (): Token => {
    const token = current();
    index += 1;
    return token;
  };
  const isSymbol = (value: string): boolean => {
    const token = current();
    return token.kind === 'symbol' && token.value === value;
  };
  const isWord = (value: string): boolean => {
    const token = current();
    return token.kind === 'word' && token.value === value;
  };
  const expectSymbol = (value: string): void => {
    if (!isSymbol(value)) {
      throw new Error(`expected ${value}, found ${current().value}`);
    }
    advance();
  };
  const expectWord = (): string => {
    const token = current();
    if (token.kind !== 'word') {
      throw new Error(`expected identifier, found ${token.value}`);
    }
    advance();
    return token.value;
  };

  function parseType(): SwiftType {
    while (isSymbol('@')) {
      advance();
      expectWord();
    }
    while (isWord('inout')) {
      advance();
    }
    let type: SwiftType;
    if (isSymbol('(')) {
      advance();
      const labels: (string | undefined)[] = [];
      const elements: SwiftType[] = [];
      if (!isSymbol(')')) {
        while (true) {
          let label: string | undefined;
          if (current().kind === 'word' && lookahead(1).value === ':') {
            label = expectWord();
            expectSymbol(':');
          }
          elements.push(parseType());
          labels.push(label);
          if (isSymbol(',')) {
            advance();
            continue;
          }
          break;
        }
      }
      expectSymbol(')');
      if (isSymbol('->')) {
        advance();
        parseType();
        type = { kind: 'function', optional: false };
      } else {
        type = { kind: 'tuple', labels, elements, optional: false };
      }
    } else if (isSymbol('[')) {
      advance();
      const element = parseType();
      expectSymbol(']');
      type = { kind: 'array', element, optional: false };
    } else {
      const name = expectWord();
      type = { kind: 'named', name, optional: false };
    }
    while (isSymbol('?')) {
      advance();
      type = { ...type, optional: true };
    }
    return type;
  }

  function parseParams(): SwiftParam[] {
    expectSymbol('(');
    const params: SwiftParam[] = [];
    while (!isSymbol(')')) {
      const names: string[] = [];
      while (!isSymbol(':') && !isSymbol(',') && !isSymbol(')')) {
        names.push(expectWord());
      }
      if (names.length === 0) {
        throw new Error('parameter is missing a name');
      }
      expectSymbol(':');
      const type = parseType();
      const external = names[0] ?? '_';
      const internal = names.length > 1 ? (names[1] ?? external) : external;
      params.push({ external, internal, type });
      if (isSymbol(',')) {
        advance();
        continue;
      }
      break;
    }
    expectSymbol(')');
    return params;
  }

  function parseBlock(): SwiftStmt[] {
    expectSymbol('{');
    const statements: SwiftStmt[] = [];
    while (!isSymbol('}')) {
      if (isSymbol(';')) {
        advance();
        continue;
      }
      statements.push(parseStatement());
    }
    expectSymbol('}');
    return statements;
  }

  function parseBody(): SwiftStmt[] {
    const body = parseBlock();
    const onlyStatement = body.length === 1 ? body[0] : undefined;
    if (onlyStatement?.kind === 'expr') {
      return [{ kind: 'return', value: onlyStatement.value }];
    }
    return body;
  }

  function parseConditions(): SwiftCondition[] {
    const conditions: SwiftCondition[] = [];
    while (true) {
      if (isWord('let') || isWord('var')) {
        advance();
        const name = expectWord();
        let value: SwiftExpr | undefined;
        if (isSymbol('=')) {
          advance();
          value = parseExpr();
        }
        conditions.push({ kind: 'binding', name, value });
      } else {
        conditions.push({ kind: 'expr', value: parseExpr() });
      }
      if (isSymbol(',')) {
        advance();
        continue;
      }
      break;
    }
    return conditions;
  }

  function parseStatement(): SwiftStmt {
    if (isWord('let') || isWord('var')) {
      advance();
      const name = expectWord();
      let type: SwiftType | undefined;
      if (isSymbol(':')) {
        advance();
        type = parseType();
      }
      let value: SwiftExpr | undefined;
      if (isSymbol('=')) {
        advance();
        value = parseExpr();
      }
      return { kind: 'decl', name, type, value };
    }
    if (isWord('guard')) {
      advance();
      const previous = allowTrailingClosure;
      allowTrailingClosure = false;
      const conditions = parseConditions();
      allowTrailingClosure = previous;
      if (!isWord('else')) {
        throw new Error(`expected else in guard, found ${current().value}`);
      }
      advance();
      return { kind: 'guard', conditions, elseBody: parseBlock() };
    }
    if (isWord('if')) {
      advance();
      const previous = allowTrailingClosure;
      allowTrailingClosure = false;
      const conditions = parseConditions();
      allowTrailingClosure = previous;
      const thenBody = parseBlock();
      let elseBody: SwiftStmt[] | undefined;
      if (isWord('else')) {
        advance();
        elseBody = isWord('if') ? [parseStatement()] : parseBlock();
      }
      return { kind: 'if', conditions, thenBody, elseBody };
    }
    if (isWord('return')) {
      advance();
      if (isSymbol('}') || isSymbol(';') || isSymbol('<eof>')) {
        return { kind: 'return' };
      }
      return { kind: 'return', value: parseExpr() };
    }
    if (isWord('defer')) {
      advance();
      return { kind: 'defer', body: parseBlock() };
    }
    if (isWord('do')) {
      advance();
      const doBody = parseBlock();
      if (!isWord('catch')) {
        throw new Error(`expected catch after do block, found ${current().value}`);
      }
      advance();
      while (!isSymbol('{')) {
        advance();
      }
      return { kind: 'doCatch', doBody, catchBody: parseBlock() };
    }
    const target = parseExpr();
    if (isSymbol('=') || isSymbol('+=') || isSymbol('-=')) {
      const op = advance().value as '=' | '+=' | '-=';
      return { kind: 'assign', target, op, value: parseExpr() };
    }
    return { kind: 'expr', value: target };
  }

  function parsePostfix(start: SwiftExpr): SwiftExpr {
    let node = start;
    while (true) {
      if (isSymbol('?.')) {
        advance();
        const name = expectWord();
        node = { kind: 'member', object: node, name, optional: true };
        continue;
      }
      if (isSymbol('.')) {
        advance();
        const name = expectWord();
        node = { kind: 'member', object: node, name, optional: false };
        continue;
      }
      if (isSymbol('(')) {
        advance();
        const args: SwiftExpr[] = [];
        while (!isSymbol(')')) {
          if (current().kind === 'word' && lookahead(1).value === ':') {
            advance();
            advance();
          }
          args.push(parseExpr());
          if (isSymbol(',')) {
            advance();
            continue;
          }
          break;
        }
        expectSymbol(')');
        node = { kind: 'call', callee: node, args };
        continue;
      }
      if (isSymbol('[')) {
        advance();
        const subscript = parseExpr();
        expectSymbol(']');
        node = { kind: 'subscript', object: node, index: subscript };
        continue;
      }
      if (isSymbol('{') && allowTrailingClosure && node.kind === 'member') {
        node = { kind: 'call', callee: node, args: [parseClosure()] };
        continue;
      }
      if (isSymbol('!')) {
        advance();
        node = { kind: 'force', value: node };
        continue;
      }
      break;
    }
    return node;
  }

  function parseClosure(): SwiftExpr {
    return { kind: 'closure', body: parseBody() };
  }

  function parsePrimary(): SwiftExpr {
    const token = current();
    if (token.kind === 'number') {
      advance();
      return { kind: 'literal', value: Number(token.value) };
    }
    if (token.kind === 'string') {
      advance();
      return { kind: 'literal', value: token.value };
    }
    if (token.kind === 'word') {
      advance();
      if (token.value === 'nil') {
        return { kind: 'literal', value: null };
      }
      if (token.value === 'true') {
        return { kind: 'literal', value: true };
      }
      if (token.value === 'false') {
        return { kind: 'literal', value: false };
      }
      return { kind: 'ident', name: token.value };
    }
    if (isSymbol('(')) {
      advance();
      if (isSymbol(')')) {
        advance();
        return { kind: 'tuple', elements: [] };
      }
      const elements = [parseExpr()];
      while (isSymbol(',')) {
        advance();
        elements.push(parseExpr());
      }
      expectSymbol(')');
      if (elements.length === 1) {
        return elements[0] ?? { kind: 'literal', value: null };
      }
      return { kind: 'tuple', elements };
    }
    if (isSymbol('[')) {
      advance();
      const elements: SwiftExpr[] = [];
      while (!isSymbol(']')) {
        elements.push(parseExpr());
        if (isSymbol(',')) {
          advance();
          continue;
        }
        break;
      }
      expectSymbol(']');
      return { kind: 'array', elements };
    }
    if (isSymbol('{')) {
      return parseClosure();
    }
    throw new Error(`unexpected token ${token.value}`);
  }

  function parseUnary(): SwiftExpr {
    if (isWord('try')) {
      advance();
      let optional = false;
      if (isSymbol('?') || isSymbol('!')) {
        optional = advance().value === '?';
      }
      return { kind: 'try', value: parseUnary(), optional };
    }
    if (isWord('await')) {
      advance();
      return { kind: 'await', value: parseUnary() };
    }
    if (isSymbol('!') || isSymbol('-')) {
      const op = advance().value;
      return { kind: 'unary', op, value: parseUnary() };
    }
    return parsePostfix(parsePrimary());
  }

  function parseBinary(minPrecedence: number): SwiftExpr {
    let left = parseUnary();
    while (true) {
      const token = current();
      if (token.kind === 'word' && token.value === 'as') {
        if (80 < minPrecedence) {
          break;
        }
        advance();
        let optional = false;
        if (isSymbol('?') || isSymbol('!')) {
          optional = advance().value === '?';
        }
        const type = parseType();
        left = {
          kind: 'cast',
          value: left,
          typeName: type.kind === 'named' ? type.name : '',
          optional,
        };
        continue;
      }
      const precedence = BINARY_PRECEDENCE[token.value];
      if (precedence === undefined || precedence < minPrecedence) {
        break;
      }
      advance();
      const right = parseBinary(precedence + 1);
      left = { kind: 'binary', op: token.value, left, right };
    }
    return left;
  }

  function parseExpr(): SwiftExpr {
    const condition = parseBinary(1);
    if (isSymbol('?')) {
      advance();
      const thenExpr = parseExpr();
      expectSymbol(':');
      const otherwise = parseExpr();
      return { kind: 'ternary', cond: condition, then: thenExpr, otherwise };
    }
    return condition;
  }

  function parseMember(): void {
    const modifiers: string[] = [];
    while (current().kind === 'word' && MEMBER_MODIFIERS.has(current().value)) {
      modifiers.push(advance().value);
    }
    const isStatic = modifiers.includes('static') || modifiers.includes('class');
    if (isWord('init')) {
      advance();
      const params = parseParams();
      while (isWord('async') || isWord('throws') || isWord('rethrows')) {
        advance();
      }
      functions.set('init', { name: 'init', params, body: parseBody(), isStatic });
      return;
    }
    if (isWord('func')) {
      advance();
      const name = expectWord();
      const params = parseParams();
      while (isWord('async') || isWord('throws') || isWord('rethrows')) {
        advance();
      }
      if (isSymbol('->')) {
        advance();
        parseType();
      }
      functions.set(name, { name, params, body: parseBody(), isStatic });
      return;
    }
    if (isWord('let') || isWord('var')) {
      const isLet = advance().value === 'let';
      const name = expectWord();
      let type: SwiftType | undefined;
      if (isSymbol(':')) {
        advance();
        type = parseType();
      }
      let initializer: SwiftExpr | undefined;
      let getter: SwiftStmt[] | undefined;
      if (isSymbol('=')) {
        advance();
        initializer = parseExpr();
      } else if (!isLet && isSymbol('{')) {
        getter = parseBody();
      }
      properties.set(name, { name, type, initializer, getter, isStatic, isLet });
      return;
    }
    throw new Error(`unexpected member token ${current().value}`);
  }

  const functions = new Map<string, SwiftFunction>();
  const properties = new Map<string, SwiftProperty>();

  function parseClass(): SwiftClass {
    if (isWord('class') || isWord('struct')) {
      advance();
    }
    const name = expectWord();
    while (!isSymbol('{')) {
      advance();
    }
    expectSymbol('{');
    functions.clear();
    properties.clear();
    while (!isSymbol('}')) {
      parseMember();
    }
    expectSymbol('}');
    return { name, properties: new Map(properties), functions: new Map(functions) };
  }

  const classes: SwiftClass[] = [];
  while (current().kind !== 'symbol' || current().value !== '<eof>') {
    if (isWord('import')) {
      advance();
      expectWord();
      continue;
    }
    if (current().kind === 'word' && MEMBER_MODIFIERS.has(current().value)) {
      advance();
      continue;
    }
    if (isWord('class') || isWord('struct')) {
      classes.push(parseClass());
      continue;
    }
    throw new Error(`unexpected top-level token ${current().value}`);
  }
  return classes;
}

class SwiftTuple {
  constructor(
    readonly values: unknown[],
    readonly labels: (string | undefined)[]
  ) {}
}

class SwiftObject {
  readonly slots = new Map<string, SwiftSlot>();

  constructor(readonly cls: SwiftClass) {}
}

type SwiftSlot = {
  value: unknown;
  type?: SwiftType;
  getter?: SwiftStmt[];
  isLet: boolean;
};

class SwiftClassRuntime {
  readonly staticSlots = new Map<string, SwiftSlot>();

  constructor(readonly decl: SwiftClass) {}
}

class ExecutionState {
  readonly defers: { body: SwiftStmt[]; env: Env }[] = [];
}

class ReturnSignal {
  constructor(readonly value: unknown) {}
}

class Env {
  private readonly bindings = new Map<string, unknown>();

  constructor(readonly parent?: Env) {}

  define(name: string, value: unknown): void {
    this.bindings.set(name, value);
  }

  lookup(name: string): { found: boolean; value?: unknown } {
    for (let env: Env | undefined = this; env !== undefined; env = env.parent) {
      if (env.bindings.has(name)) {
        return { found: true, value: env.bindings.get(name) };
      }
    }
    return { found: false };
  }

  assign(name: string, value: unknown): boolean {
    for (let env: Env | undefined = this; env !== undefined; env = env.parent) {
      if (env.bindings.has(name)) {
        env.bindings.set(name, value);
        return true;
      }
    }
    return false;
  }
}

class Lock {
  lock(): void {}
  unlock(): void {}
}

const isNil = (value: unknown): boolean => value === null || value === undefined;

function defaultForType(type: SwiftType | undefined): unknown {
  if (type === undefined || type.optional) {
    return null;
  }
  if (type.kind === 'array') {
    return [];
  }
  if (type.kind === 'named') {
    if (type.name === 'Bool') {
      return false;
    }
    if (type.name === 'Int' || type.name === 'UInt32' || type.name === 'UInt') {
      return 0;
    }
    if (type.name === 'String') {
      return '';
    }
  }
  return null;
}

class SwiftRuntime {
  private readonly classes = new Map<string, SwiftClass>();
  private readonly classRuntimes = new Map<string, SwiftClassRuntime>();
  private readonly root = new Env();

  constructor(swiftSource: string, globals: Record<string, unknown>) {
    for (const cls of parseSwift(swiftSource)) {
      this.classes.set(cls.name, cls);
    }
    const builtins: Record<string, unknown> = {
      NSLock: Lock,
      UInt32: (value: unknown) =>
        typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 4_294_967_295
          ? value
          : null,
      Int: (value: unknown) => (typeof value === 'number' ? Math.trunc(value) : Number(value)),
      String: (value: unknown) =>
        value instanceof Error && 'detail' in value
          ? (value as Error & { detail: string }).detail
          : String(value),
      ...globals,
    };
    for (const [name, value] of Object.entries(builtins)) {
      this.root.define(name, value);
    }
    for (const cls of this.classes.values()) {
      this.classRuntimes.set(cls.name, new SwiftClassRuntime(cls));
    }
    for (const runtime of this.classRuntimes.values()) {
      for (const property of runtime.decl.properties.values()) {
        if (!property.isStatic) {
          continue;
        }
        const slot: SwiftSlot = {
          value: defaultForType(property.type),
          type: property.type,
          isLet: property.isLet,
        };
        if (property.initializer !== undefined) {
          const env = new Env(this.root);
          slot.value = this.coerceToType(
            this.evaluate(property.initializer, env, new ExecutionState()),
            property.type
          );
        }
        runtime.staticSlots.set(property.name, slot);
      }
    }
  }

  instantiate(name: string, args: unknown[] = []): SwiftObject {
    const cls = this.classes.get(name);
    if (cls === undefined) {
      throw new Error(`unknown Swift class ${name}`);
    }
    const object = new SwiftObject(cls);
    const env = new Env(this.root);
    env.define('self', object);
    env.define('Self', this.classRuntimes.get(name));
    const state = new ExecutionState();
    for (const property of cls.properties.values()) {
      if (property.isStatic) {
        continue;
      }
      const slot: SwiftSlot = {
        value: defaultForType(property.type),
        type: property.type,
        getter: property.getter,
        isLet: property.isLet,
      };
      if (property.initializer !== undefined) {
        slot.value = this.coerceToType(
          this.evaluate(property.initializer, env, state),
          property.type
        );
      }
      object.slots.set(property.name, slot);
    }
    const init = cls.functions.get('init');
    if (init !== undefined) {
      this.invokeFunction(object, init, args);
    }
    return object;
  }

  callMethod(object: SwiftObject, name: string, args: unknown[] = []): unknown {
    const fn = object.cls.functions.get(name);
    if (fn === undefined) {
      throw new Error(`unknown Swift method ${name}`);
    }
    return this.invokeFunction(object, fn, args);
  }

  getProperty(object: SwiftObject, name: string): unknown {
    return this.getMember(object, name);
  }

  private invokeFunction(
    object: SwiftObject,
    fn: SwiftFunction | { params: SwiftParam[]; body: SwiftStmt[] },
    args: unknown[]
  ): unknown {
    const env = new Env(this.root);
    env.define('self', object);
    env.define('Self', this.classRuntimes.get(object.cls.name));
    for (const [paramIndex, param] of fn.params.entries()) {
      env.define(param.internal, args[paramIndex] ?? null);
    }
    return this.runBody(fn.body, env);
  }

  private invokeGetter(object: SwiftObject, getter: SwiftStmt[]): unknown {
    const env = new Env(this.root);
    env.define('self', object);
    env.define('Self', this.classRuntimes.get(object.cls.name));
    return this.runBody(getter, env);
  }

  private runBody(body: SwiftStmt[], env: Env): unknown {
    const state = new ExecutionState();
    let result: unknown = null;
    try {
      this.executeStatements(body, env, state);
    } catch (signal) {
      if (!(signal instanceof ReturnSignal)) {
        throw signal;
      }
      result = signal.value;
    } finally {
      for (let deferIndex = state.defers.length - 1; deferIndex >= 0; deferIndex -= 1) {
        const deferred = state.defers[deferIndex];
        if (deferred !== undefined) {
          this.executeStatements(deferred.body, deferred.env, state);
        }
      }
    }
    return result;
  }

  private executeClosure(body: SwiftStmt[], capturedEnv: Env, args: unknown[]): unknown {
    const env = new Env(capturedEnv);
    for (const [argIndex, value] of args.entries()) {
      env.define(`$${argIndex}`, value);
    }
    return this.runBody(body, env);
  }

  private executeStatements(statements: SwiftStmt[], env: Env, state: ExecutionState): void {
    for (const statement of statements) {
      this.executeStatement(statement, env, state);
    }
  }

  private executeStatement(statement: SwiftStmt, env: Env, state: ExecutionState): void {
    switch (statement.kind) {
      case 'decl': {
        const value =
          statement.value === undefined
            ? defaultForType(statement.type)
            : this.evaluate(statement.value, env, state);
        env.define(statement.name, value);
        return;
      }
      case 'assign': {
        const right = this.evaluate(statement.value, env, state);
        if (statement.target.kind === 'ident') {
          const name = statement.target.name;
          const current = this.evaluateIdentifier(name, env, state);
          const value =
            statement.op === '+=' && typeof current === 'number' && typeof right === 'number'
              ? current + right
              : statement.op === '-=' && typeof current === 'number' && typeof right === 'number'
                ? current - right
                : right;
          if (!env.assign(name, value)) {
            const self = this.selfBinding(env);
            if (self !== undefined) {
              this.setMember(self, name, value);
              return;
            }
            throw new Error(`cannot assign to ${name}`);
          }
          return;
        }
        if (statement.target.kind === 'member') {
          const object = this.evaluate(statement.target.object, env, state);
          const current = this.getMember(object, statement.target.name);
          const value =
            statement.op === '+=' && typeof current === 'number' && typeof right === 'number'
              ? current + right
              : statement.op === '-=' && typeof current === 'number' && typeof right === 'number'
                ? current - right
                : right;
          this.setMember(object, statement.target.name, value);
          return;
        }
        throw new Error('unsupported assignment target');
      }
      case 'expr': {
        this.evaluate(statement.value, env, state);
        return;
      }
      case 'guard': {
        for (const condition of statement.conditions) {
          if (condition.kind === 'binding') {
            const raw =
              condition.value === undefined
                ? this.evaluateIdentifier(condition.name, env, state)
                : this.evaluate(condition.value, env, state);
            if (isNil(raw)) {
              this.executeStatements(statement.elseBody, new Env(env), state);
              return;
            }
            env.define(condition.name, raw);
          } else if (!Boolean(this.evaluate(condition.value, env, state))) {
            this.executeStatements(statement.elseBody, new Env(env), state);
            return;
          }
        }
        return;
      }
      case 'if': {
        const thenEnv = new Env(env);
        let matched = true;
        for (const condition of statement.conditions) {
          if (condition.kind === 'binding') {
            const raw =
              condition.value === undefined
                ? this.evaluateIdentifier(condition.name, env, state)
                : this.evaluate(condition.value, env, state);
            if (isNil(raw)) {
              matched = false;
              break;
            }
            thenEnv.define(condition.name, raw);
          } else if (!Boolean(this.evaluate(condition.value, env, state))) {
            matched = false;
            break;
          }
        }
        if (matched) {
          this.executeStatements(statement.thenBody, thenEnv, state);
        } else if (statement.elseBody !== undefined) {
          this.executeStatements(statement.elseBody, new Env(env), state);
        }
        return;
      }
      case 'return': {
        throw new ReturnSignal(
          statement.value === undefined ? null : this.evaluate(statement.value, env, state)
        );
      }
      case 'defer': {
        state.defers.push({ body: statement.body, env });
        return;
      }
      case 'doCatch': {
        try {
          this.executeStatements(statement.doBody, new Env(env), state);
        } catch (error) {
          if (error instanceof ReturnSignal) {
            throw error;
          }
          const catchEnv = new Env(env);
          catchEnv.define('error', error);
          this.executeStatements(statement.catchBody, catchEnv, state);
        }
        return;
      }
    }
  }

  private selfBinding(env: Env): SwiftObject | undefined {
    const binding = env.lookup('self');
    return binding.found && binding.value instanceof SwiftObject ? binding.value : undefined;
  }

  private evaluateIdentifier(name: string, env: Env, state: ExecutionState): unknown {
    const binding = env.lookup(name);
    if (binding.found) {
      return binding.value;
    }
    const self = this.selfBinding(env);
    if (self !== undefined && this.hasMember(self, name)) {
      return this.getMember(self, name);
    }
    throw new Error(`unknown identifier ${name}`);
  }

  private evaluate(expr: SwiftExpr, env: Env, state: ExecutionState): unknown {
    switch (expr.kind) {
      case 'literal':
        return expr.value;
      case 'ident':
        return this.evaluateIdentifier(expr.name, env, state);
      case 'member': {
        const object = this.evaluate(expr.object, env, state);
        if (expr.optional && isNil(object)) {
          return null;
        }
        return this.getMember(object, expr.name);
      }
      case 'call': {
        if (expr.callee.kind === 'member') {
          const object = this.evaluate(expr.callee.object, env, state);
          if (isNil(object)) {
            if (expr.callee.optional || expr.callee.name === 'map') {
              return null;
            }
            throw new Error(`cannot call ${expr.callee.name} on nil`);
          }
          if (expr.callee.name === 'map' && typeof object === 'number') {
            const closureExpr = expr.args[0];
            if (closureExpr === undefined) {
              return null;
            }
            const closure = this.evaluate(closureExpr, env, state);
            return this.callValue(closure, undefined, [object]);
          }
          const callee = this.getMember(object, expr.callee.name);
          const args = expr.args.map(arg => this.evaluate(arg, env, state));
          return this.callValue(callee, object, args);
        }
        const callee = this.evaluate(expr.callee, env, state);
        const args = expr.args.map(arg => this.evaluate(arg, env, state));
        return this.callValue(callee, undefined, args);
      }
      case 'subscript': {
        const object = this.evaluate(expr.object, env, state);
        const index = this.evaluate(expr.index, env, state);
        if (Array.isArray(object) && typeof index === 'number') {
          return object[index] ?? null;
        }
        if (object instanceof Map) {
          return object.get(index) ?? null;
        }
        throw new Error('unsupported subscript');
      }
      case 'unary': {
        const value = this.evaluate(expr.value, env, state);
        return expr.op === '!' ? !Boolean(value) : typeof value === 'number' ? -value : null;
      }
      case 'binary': {
        if (expr.op === '&&') {
          return (
            Boolean(this.evaluate(expr.left, env, state)) &&
            Boolean(this.evaluate(expr.right, env, state))
          );
        }
        if (expr.op === '||') {
          return (
            Boolean(this.evaluate(expr.left, env, state)) ||
            Boolean(this.evaluate(expr.right, env, state))
          );
        }
        if (expr.op === '??') {
          const left = this.evaluate(expr.left, env, state);
          return isNil(left) ? this.evaluate(expr.right, env, state) : left;
        }
        const left = this.evaluate(expr.left, env, state);
        const right = this.evaluate(expr.right, env, state);
        switch (expr.op) {
          case '==':
            return isNil(left) ? isNil(right) : left === right;
          case '!=':
            return isNil(left) ? !isNil(right) : left !== right;
          case '+':
            return typeof left === 'number' && typeof right === 'number'
              ? left + right
              : `${String(left)}${String(right)}`;
          case '-':
            return Number(left) - Number(right);
          case '*':
            return Number(left) * Number(right);
          case '/':
            return Number(left) / Number(right);
          case '<':
            return Number(left) < Number(right);
          case '<=':
            return Number(left) <= Number(right);
          case '>':
            return Number(left) > Number(right);
          case '>=':
            return Number(left) >= Number(right);
          default:
            throw new Error(`unsupported operator ${expr.op}`);
        }
      }
      case 'ternary':
        return Boolean(this.evaluate(expr.cond, env, state))
          ? this.evaluate(expr.then, env, state)
          : this.evaluate(expr.otherwise, env, state);
      case 'closure': {
        const body = expr.body;
        return (...args: unknown[]) => this.executeClosure(body, env, args);
      }
      case 'tuple':
        return new SwiftTuple(
          expr.elements.map(element => this.evaluate(element, env, state)),
          []
        );
      case 'array':
        return expr.elements.map(element => this.evaluate(element, env, state));
      case 'cast': {
        const value = this.evaluate(expr.value, env, state);
        if (isNil(value)) {
          return null;
        }
        const constructor = this.root.lookup(expr.typeName);
        if (constructor.found && typeof constructor.value === 'function') {
          try {
            return value instanceof (constructor.value as typeof Function) ? value : null;
          } catch {
            return null;
          }
        }
        return value;
      }
      case 'try': {
        try {
          return this.evaluate(expr.value, env, state);
        } catch (error) {
          if (expr.optional) {
            return null;
          }
          throw error;
        }
      }
      case 'await':
        return this.evaluate(expr.value, env, state);
      case 'force':
        return this.evaluate(expr.value, env, state);
    }
  }

  private callValue(callee: unknown, receiver: unknown, args: unknown[]): unknown {
    if (typeof callee !== 'function') {
      throw new Error(`value is not callable: ${String(callee)}`);
    }
    if (Function.prototype.toString.call(callee).startsWith('class ')) {
      return Reflect.construct(callee, args);
    }
    return (callee as (...callArgs: unknown[]) => unknown).apply(receiver, args);
  }

  private hasMember(object: SwiftObject, name: string): boolean {
    return object.slots.has(name) || object.cls.functions.has(name);
  }

  private coerceToType(value: unknown, type: SwiftType | undefined): unknown {
    if (type?.kind === 'tuple' && value instanceof SwiftTuple) {
      return new SwiftTuple(value.values, type.labels);
    }
    return value;
  }

  private getMember(object: unknown, name: string): unknown {
    if (object instanceof SwiftObject) {
      const slot = object.slots.get(name);
      if (slot !== undefined) {
        if (slot.getter !== undefined) {
          return this.invokeGetter(object, slot.getter);
        }
        return slot.value;
      }
      const fn = object.cls.functions.get(name);
      if (fn !== undefined) {
        return (...args: unknown[]) => this.invokeFunction(object, fn, args);
      }
      throw new Error(`unknown member ${name} on ${object.cls.name}`);
    }
    if (object instanceof SwiftClassRuntime) {
      const slot = object.staticSlots.get(name);
      if (slot !== undefined) {
        return slot.value;
      }
      throw new Error(`unknown static member ${name}`);
    }
    if (object instanceof SwiftTuple) {
      const numeric = Number(name);
      if (Number.isInteger(numeric)) {
        return object.values[numeric] ?? null;
      }
      const labelIndex = object.labels.indexOf(name);
      if (labelIndex !== -1) {
        return object.values[labelIndex] ?? null;
      }
      throw new Error(`unknown tuple member ${name}`);
    }
    if (Array.isArray(object)) {
      if (name === 'count') {
        return object.length;
      }
      if (name === 'isEmpty') {
        return object.length === 0;
      }
      if (name === 'append') {
        return (value: unknown) => {
          object.push(value);
        };
      }
      if (name === 'forEach') {
        return (fn: unknown) => {
          for (const item of object) {
            this.callValue(fn, undefined, [item]);
          }
        };
      }
      if (name === 'map') {
        return (fn: unknown) => object.map(item => this.callValue(fn, undefined, [item]));
      }
    }
    if (object instanceof Uint8Array && name === 'count') {
      return object.length;
    }
    if (typeof object === 'string' && name === 'count') {
      return object.length;
    }
    if (object === null || object === undefined) {
      throw new Error(`cannot read ${name} of nil`);
    }
    const record = object as Record<string, unknown>;
    if (!(name in record)) {
      throw new Error(`unknown member ${name}`);
    }
    return record[name];
  }

  private setMember(object: unknown, name: string, value: unknown): void {
    if (object instanceof SwiftObject) {
      const slot = object.slots.get(name);
      if (slot === undefined) {
        throw new Error(`unknown property ${name} on ${object.cls.name}`);
      }
      slot.value = this.coerceToType(value, slot.type);
      return;
    }
    if (object === null || object === undefined) {
      throw new Error(`cannot set ${name} on nil`);
    }
    (object as Record<string, unknown>)[name] = value;
  }
}

class TestSshError extends Error {
  constructor(readonly detail: string) {
    super(detail);
  }
}

type RecordingSink = {
  events: string[];
  onData: (bytes: Uint8Array) => void;
  onClosed: (exitStatus: number | null, error: string | null) => void;
};

function data(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function createDelivery(runtime: SwiftRuntime, onTerminated: () => void): SwiftObject {
  return runtime.instantiate('SinkDelivery', [onTerminated]);
}

function createSource(
  runtime: SwiftRuntime,
  delivery: SwiftObject,
  channel: {
    write: (bytes: Uint8Array) => void;
    resize: (cols: number, rows: number) => void;
    shutdown: () => void;
  }
): SwiftObject {
  return runtime.instantiate('SshShellSource', ['shell-1', channel, delivery]);
}

function createSink(): RecordingSink {
  const events: string[] = [];
  return {
    events,
    onData: (bytes: Uint8Array) => {
      events.push(`data:${new TextDecoder().decode(bytes)}`);
    },
    onClosed: (exitStatus: number | null, error: string | null) => {
      events.push(`close:${exitStatus ?? 'nil'}:${error ?? 'nil'}`);
    },
  };
}

function createChannel(closed = false) {
  return {
    write: () => {
      if (closed) {
        throw new TestSshError('write on closed channel');
      }
    },
    resize: () => {
      if (closed) {
        throw new TestSshError('resize on closed channel');
      }
    },
    shutdown: () => {},
  };
}

function createRuntime(): SwiftRuntime {
  return new SwiftRuntime(source, { SshError: TestSshError });
}

it('keeps the first close event and ignores racing closes in SinkDelivery.onClosed', () => {
  const runtime = createRuntime();
  let terminations = 0;
  const delivery = createDelivery(runtime, () => {
    terminations += 1;
  });
  const source = createSource(runtime, delivery, createChannel(true));
  const sink = createSink();

  runtime.callMethod(source, 'setSink', [sink]);
  runtime.callMethod(delivery, 'onClosed', [17, null]);
  runtime.callMethod(source, 'write', [data('a')]);
  runtime.callMethod(source, 'resize', [80, 24]);

  expect(sink.events).toEqual(['close:17:nil']);
  expect(runtime.getProperty(source, 'terminated')).toBe(true);
  expect(terminations).toBe(1);
});

it('delivers a pending close once and terminates once when SinkDelivery.bind drains it', () => {
  const runtime = createRuntime();
  let terminations = 0;
  const delivery = createDelivery(runtime, () => {
    terminations += 1;
  });
  const source = createSource(runtime, delivery, createChannel());

  runtime.callMethod(delivery, 'onData', [data('ok')]);
  runtime.callMethod(delivery, 'onData', [data('\n')]);
  runtime.callMethod(delivery, 'onClosed', [9, null]);
  runtime.callMethod(delivery, 'onClosed', [null, 'racing close']);
  expect(runtime.getProperty(source, 'terminated')).toBe(false);
  expect(terminations).toBe(0);

  const sink = createSink();
  runtime.callMethod(source, 'setSink', [sink]);
  expect(sink.events).toEqual(['data:ok', 'data:\n', 'close:9:nil']);
  expect(runtime.getProperty(source, 'terminated')).toBe(true);
  expect(terminations).toBe(1);

  runtime.callMethod(source, 'setSink', [null]);
  const rebound = createSink();
  runtime.callMethod(source, 'setSink', [rebound]);
  expect(rebound.events).toEqual([]);
  expect(runtime.getProperty(source, 'terminated')).toBe(true);
  expect(terminations).toBe(1);
});

it('reports terminated only after a sink has received the close and does not replay it', () => {
  const runtime = createRuntime();
  let terminations = 0;
  const delivery = createDelivery(runtime, () => {
    terminations += 1;
  });
  const first = createSink();

  runtime.callMethod(delivery, 'bind', [first]);
  runtime.callMethod(delivery, 'onClosed', [3, null]);
  runtime.callMethod(delivery, 'onClosed', [null, 'duplicate close']);
  runtime.callMethod(delivery, 'onClosed', [null, 'duplicate close']);
  expect(first.events).toEqual(['close:3:nil']);
  expect(runtime.getProperty(delivery, 'terminated')).toBe(true);
  expect(terminations).toBe(1);

  runtime.callMethod(delivery, 'bind', [null]);
  const second = createSink();
  runtime.callMethod(delivery, 'bind', [second]);
  expect(second.events).toEqual([]);
  expect(runtime.getProperty(delivery, 'terminated')).toBe(true);
  expect(terminations).toBe(1);
});

// Register the compiler-backed lifecycle checks only when a usable Swift
// toolchain is present; the interpreter checks above run on every host.
if (toolchain !== undefined) {
  it('executes the native SSH shell source lifecycle checks', () => {
    runSwiftShellChecks(toolchain);
  });
}
