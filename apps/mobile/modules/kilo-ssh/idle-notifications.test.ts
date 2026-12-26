/* eslint-disable max-lines, max-classes-per-file, no-continue, no-loop-func, curly, max-depth, init-declarations, default-case, import/no-nodejs-modules, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unnecessary-condition, @typescript-eslint/restrict-plus-operands, @typescript-eslint/no-confusing-void-expression, @typescript-eslint/parameter-properties, @typescript-eslint/no-this-alias, @typescript-eslint/no-non-null-assertion, @typescript-eslint/prefer-optional-chain, @typescript-eslint/strict-void-return, @typescript-eslint/prefer-nullish-coalescing, @typescript-eslint/consistent-return, @typescript-eslint/only-throw-error, unicorn/no-thenable, unicorn/no-this-assignment, unicorn/no-array-for-each, unicorn/catch-error-name, unicorn/no-immediate-mutation, unicorn/switch-case-braces -- the suite executes the production Kotlin sources with a small interpreter so it can run under Node without a JVM */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it, vi } from 'vitest';

import { cancelIdleNotify, isIdleNotifyArmed, notifyWhenIdle } from './src/ssh';

const idleBindings = vi.hoisted(() => ({
  cancelIdleNotify: vi.fn(),
  isIdleNotifyArmed: vi.fn(),
  notifyWhenIdle: vi.fn(),
}));

vi.mock('expo', () => ({
  // oxlint-disable-next-line typescript/no-extraneous-class -- the expo mock needs a base class for the module's declared native class
  NativeModule: class {},
  requireNativeModule: () => idleBindings,
}));

const IDLE_SOURCE = readFileSync(
  fileURLToPath(
    new URL(
      'android/src/main/java/ai/kilo/reactnativessh/background/IdleNotifications.kt',
      import.meta.url
    )
  ),
  'utf8'
);
const SHELL_SOURCE = readFileSync(
  fileURLToPath(
    new URL('android/src/main/java/ai/kilo/reactnativessh/SshShellSource.kt', import.meta.url)
  ),
  'utf8'
);
const BACKGROUND_SOURCE = readFileSync(
  fileURLToPath(
    new URL(
      'android/src/main/java/ai/kilo/reactnativessh/background/BackgroundSessions.kt',
      import.meta.url
    )
  ),
  'utf8'
);
const SSH_REGISTRY_SOURCE = readFileSync(
  fileURLToPath(
    new URL('android/src/main/java/ai/kilo/reactnativessh/SshRegistry.kt', import.meta.url)
  ),
  'utf8'
);

type Token = { kind: 'ident' | 'number' | 'string' | 'symbol' | 'nl'; value: string };

const OPERATORS = [
  '===',
  '!==',
  '==',
  '!=',
  '<=',
  '>=',
  '&&',
  '||',
  '+=',
  '-=',
  '++',
  '--',
  '->',
  '?:',
  '?.',
  '::',
] as const;

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;
  let parens = 0;
  let brackets = 0;
  while (index < source.length) {
    const ch = source[index] ?? '';
    if (ch === '\n') {
      if (parens === 0 && brackets === 0) {
        tokens.push({ kind: 'nl', value: '\n' });
      }
      index += 1;
      continue;
    }
    if (/\s/.test(ch)) {
      index += 1;
      continue;
    }
    if (ch === '/' && source[index + 1] === '/') {
      while (index < source.length && source[index] !== '\n') {
        index += 1;
      }
      continue;
    }
    if (ch === '/' && source[index + 1] === '*') {
      index += 2;
      while (index < source.length && !(source[index] === '*' && source[index + 1] === '/')) {
        index += 1;
      }
      index += 2;
      continue;
    }
    if (ch === '"') {
      let value = '';
      index += 1;
      while (index < source.length && source[index] !== '"') {
        if (source[index] === '\\') {
          value += source[index + 1] ?? '';
          index += 2;
        } else {
          value += source[index];
          index += 1;
        }
      }
      index += 1;
      tokens.push({ kind: 'string', value });
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let value = '';
      while (index < source.length && /[A-Za-z0-9_]/.test(source[index] ?? '')) {
        value += source[index];
        index += 1;
      }
      tokens.push({ kind: 'ident', value });
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let value = '';
      while (index < source.length && /[0-9A-Za-z_]/.test(source[index] ?? '')) {
        value += source[index];
        index += 1;
      }
      tokens.push({ kind: 'number', value: value.replaceAll('_', '').replace(/[lLuU]$/, '') });
      continue;
    }
    const operator = OPERATORS.find(op => source.startsWith(op, index));
    if (operator !== undefined) {
      tokens.push({ kind: 'symbol', value: operator });
      index += operator.length;
      continue;
    }
    if (ch === '(') parens += 1;
    if (ch === ')') parens = Math.max(0, parens - 1);
    if (ch === '[') brackets += 1;
    if (ch === ']') brackets = Math.max(0, brackets - 1);
    tokens.push({ kind: 'symbol', value: ch });
    index += 1;
  }
  return tokens;
}

type Expr =
  | { kind: 'literal'; value: unknown }
  | { kind: 'ident'; name: string }
  | { kind: 'call'; callee: Expr; args: Expr[] }
  | { kind: 'member'; object: Expr; name: string }
  | { kind: 'index'; object: Expr; index: Expr }
  | { kind: 'binary'; op: string; left: Expr; right: Expr }
  | { kind: 'unary'; op: string; value: Expr }
  | { kind: 'lambda'; params: string[] | null; body: Stmt[] };

type Stmt =
  | { kind: 'var'; name: string; value: Expr }
  | { kind: 'assign'; name: string; op: string; value: Expr }
  | { kind: 'return'; value?: Expr }
  | { kind: 'if'; cond: Expr; then: Stmt[]; otherwise?: Stmt[] }
  | { kind: 'while'; cond: Expr; body: Stmt[] }
  | { kind: 'expr'; value: Expr };

type MethodDecl = { name: string; params: string[]; body: Stmt[] };
type ClassDecl = {
  name: string;
  params: string[];
  fields: { name: string; init?: Expr }[];
  methods: MethodDecl[];
};

class Parser {
  private readonly tokens: Token[];
  private pos = 0;

  constructor(source: string) {
    this.tokens = tokenize(source);
  }

  private peek(offset = 0): Token | undefined {
    return this.tokens[this.pos + offset];
  }

  private next(): Token {
    const token = this.tokens[this.pos];
    if (token === undefined) throw new Error('unexpected end of Kotlin source');
    this.pos += 1;
    return token;
  }

  private at(value: string, offset = 0): boolean {
    const token = this.peek(offset);
    return token !== undefined && token.value === value;
  }

  private accept(value: string): boolean {
    if (this.at(value)) {
      this.pos += 1;
      return true;
    }
    return false;
  }

  private expect(value: string): void {
    if (!this.accept(value)) {
      throw new Error(`expected ${value}, got ${this.peek()?.value ?? 'end'}`);
    }
  }

  private skipNewlines(): void {
    while (this.peek()?.kind === 'nl') this.pos += 1;
  }

  parseClass(): ClassDecl {
    this.expect('class');
    const name = this.next().value;
    if (this.accept('<')) {
      while (!this.accept('>')) this.next();
    }
    const params: string[] = [];
    if (this.accept('(')) {
      this.skipNewlines();
      while (!this.accept(')')) {
        while (
          ['private', 'public', 'internal', 'val', 'var', 'protected'].includes(
            this.peek()?.value ?? ''
          )
        ) {
          this.next();
        }
        params.push(this.next().value);
        if (this.accept(':')) this.skipType();
        this.skipNewlines();
        this.accept(',');
        this.skipNewlines();
      }
    }
    this.expect('{');
    const fields: { name: string; init?: Expr }[] = [];
    const methods: MethodDecl[] = [];
    while (true) {
      this.skipNewlines();
      if (this.accept('}')) break;
      if (this.accept('@')) {
        this.next();
        if (this.accept('(')) {
          while (!this.accept(')')) this.next();
        }
        continue;
      }
      while (
        [
          'private',
          'public',
          'internal',
          'protected',
          'override',
          'const',
          'lateinit',
          'companion',
        ].includes(this.peek()?.value ?? '')
      ) {
        this.next();
      }
      if (this.accept('fun')) {
        const methodName = this.next().value;
        const methodParams: string[] = [];
        if (this.accept('(')) {
          this.skipNewlines();
          while (!this.accept(')')) {
            const paramName = this.next().value;
            methodParams.push(paramName);
            if (this.accept(':')) this.skipType();
            this.skipNewlines();
            this.accept(',');
            this.skipNewlines();
          }
        }
        if (this.accept(':')) this.skipTypeUntilBrace();
        this.expect('{');
        methods.push({ name: methodName, params: methodParams, body: this.parseBlock() });
        continue;
      }
      if (this.at('val') || this.at('var')) {
        this.next();
        const fieldName = this.next().value;
        let init: Expr | undefined;
        if (this.accept(':')) this.skipType();
        if (this.accept('=')) init = this.parseExpression();
        fields.push(init === undefined ? { name: fieldName } : { name: fieldName, init });
        continue;
      }
      throw new Error(`unexpected class member: ${this.peek()?.value ?? 'end'}`);
    }
    return { name, params, fields, methods };
  }

  private skipType(): void {
    let depth = 0;
    let angle = 0;
    while (true) {
      const token = this.peek();
      if (token === undefined) return;
      if (
        depth === 0 &&
        angle === 0 &&
        (token.value === ',' || token.value === ')' || token.value === '=')
      ) {
        return;
      }
      if (token.kind === 'nl') return;
      if (token.value === '(') depth += 1;
      if (token.value === ')') depth -= 1;
      if (token.value === '<') angle += 1;
      if (token.value === '>') angle -= 1;
      this.next();
    }
  }

  private skipTypeUntilBrace(): void {
    while (this.peek() !== undefined && !this.at('{')) this.next();
  }

  private parseBlock(): Stmt[] {
    const statements: Stmt[] = [];
    while (true) {
      this.skipNewlines();
      while (this.accept(';')) this.skipNewlines();
      if (this.accept('}')) return statements;
      statements.push(this.parseStatement());
    }
  }

  private parseStatement(): Stmt {
    if (this.at('val') || this.at('var')) {
      this.next();
      const name = this.next().value;
      if (this.accept(':')) this.skipType();
      this.expect('=');
      return { kind: 'var', name, value: this.parseExpression() };
    }
    if (this.accept('return')) {
      if (this.peek()?.kind === 'nl' || this.at('}')) return { kind: 'return' };
      return { kind: 'return', value: this.parseExpression() };
    }
    if (this.accept('if')) {
      this.expect('(');
      const cond = this.parseExpression();
      this.expect(')');
      this.skipNewlines();
      this.expect('{');
      const then = this.parseBlock();
      const saved = this.pos;
      this.skipNewlines();
      let otherwise: Stmt[] | undefined;
      if (this.accept('else')) {
        this.skipNewlines();
        if (this.accept('if')) {
          this.pos -= 1;
          otherwise = [this.parseStatement()];
        } else {
          this.expect('{');
          otherwise = this.parseBlock();
        }
      } else {
        this.pos = saved;
      }
      return { kind: 'if', cond, then, otherwise };
    }
    if (this.accept('while')) {
      this.expect('(');
      const cond = this.parseExpression();
      this.expect(')');
      this.skipNewlines();
      this.expect('{');
      return { kind: 'while', cond, body: this.parseBlock() };
    }
    if (this.accept('{')) return { kind: 'expr', value: { kind: 'literal', value: undefined } };
    const left = this.parseExpression();
    if (this.at('=') || this.at('+=') || this.at('-=')) {
      const op = this.next().value;
      const value = this.parseExpression();
      if (left.kind !== 'ident') throw new Error('unsupported assignment target');
      return { kind: 'assign', name: left.name, op, value };
    }
    return { kind: 'expr', value: left };
  }

  parseExpression(): Expr {
    return this.parseBinary(0);
  }

  private parseBinary(minPrecedence: number): Expr {
    let left = this.parseUnary();
    const precedences: Record<string, number> = {
      '||': 1,
      '&&': 2,
      '==': 3,
      '!=': 3,
      '===': 3,
      '!==': 3,
      '<': 4,
      '<=': 4,
      '>': 4,
      '>=': 4,
      '+': 5,
      '-': 5,
      '*': 6,
      '/': 6,
      to: 7,
    };
    while (true) {
      const token = this.peek();
      if (token === undefined) break;
      const precedence = precedences[token.value];
      if (precedence === undefined || precedence < minPrecedence) break;
      this.next();
      const right = this.parseBinary(precedence + 1);
      left = { kind: 'binary', op: token.value, left, right };
    }
    return left;
  }

  private parseUnary(): Expr {
    if (this.at('!') || this.at('-')) {
      const op = this.next().value;
      return { kind: 'unary', op, value: this.parseUnary() };
    }
    return this.parsePostfix();
  }

  private parsePostfix(): Expr {
    let expression = this.parsePrimary();
    while (true) {
      if (this.accept('.')) {
        expression = { kind: 'member', object: expression, name: this.next().value };
        continue;
      }
      if (this.accept('(')) {
        const args: Expr[] = [];
        this.skipNewlines();
        if (!this.accept(')')) {
          while (true) {
            if (this.peek()?.kind === 'ident' && this.at('=', 1)) {
              this.next();
              this.next();
            }
            args.push(this.parseExpression());
            this.skipNewlines();
            if (this.accept(')')) break;
            this.expect(',');
            this.skipNewlines();
            if (this.accept(')')) break;
          }
        }
        expression = { kind: 'call', callee: expression, args };
        if (this.at('{')) args.push(this.parseLambda());
        continue;
      }
      if (this.accept('[')) {
        const index = this.parseExpression();
        this.expect(']');
        expression = { kind: 'index', object: expression, index };
        continue;
      }
      if (this.at('{')) {
        const lambda = this.parseLambda();
        expression = { kind: 'call', callee: expression, args: [lambda] };
        continue;
      }
      break;
    }
    return expression;
  }

  private parseLambda(): Expr {
    this.expect('{');
    const params: string[] = [];
    const saved = this.pos;
    let explicit = false;
    if (this.peek()?.kind === 'ident') {
      const candidate: string[] = [this.next().value];
      while (this.accept(',')) candidate.push(this.next().value);
      if (this.accept('->')) {
        params.push(...candidate);
        explicit = true;
      } else {
        this.pos = saved;
      }
    }
    const body: Stmt[] = [];
    while (true) {
      this.skipNewlines();
      if (this.accept('}')) break;
      body.push(this.parseStatement());
    }
    return { kind: 'lambda', params: explicit ? params : null, body };
  }

  private parsePrimary(): Expr {
    const token = this.next();
    if (token.kind === 'number') return { kind: 'literal', value: Number(token.value) };
    if (token.kind === 'string') return { kind: 'literal', value: token.value };
    if (token.value === 'true') return { kind: 'literal', value: true };
    if (token.value === 'false') return { kind: 'literal', value: false };
    if (token.value === 'null') return { kind: 'literal', value: null };
    if (token.value === '(') {
      const inner = this.parseExpression();
      this.expect(')');
      return inner;
    }
    if (token.value === '{') {
      this.pos -= 1;
      return this.parseLambda();
    }
    if (token.kind === 'ident') return { kind: 'ident', name: token.value };
    throw new Error(`unexpected token: ${token.value}`);
  }
}

class ReturnSignal {
  constructor(readonly value: unknown) {}
}

class Env {
  readonly vars = new Map<string, unknown>();

  constructor(
    private readonly parent: Env | undefined,
    private readonly globals: Map<string, unknown>,
    readonly self: Instance | undefined = parent?.self
  ) {}

  static forInstance(instance: Instance, globals: Map<string, unknown>): Env {
    return new Env(undefined, globals, instance);
  }

  lookup(name: string): unknown {
    if (name === 'this') return this.self;
    for (let env: Env | undefined = this; env !== undefined; env = env.parent) {
      if (env.vars.has(name)) return env.vars.get(name);
      if (env.self !== undefined) {
        if (env.self.fields.has(name)) return env.self.fields.get(name);
        if (env.self.methods.has(name)) return env.self.bound(env.self.methods.get(name)!);
      }
    }
    if (this.globals.has(name)) return this.globals.get(name);
    throw new Error(`unknown identifier: ${name}`);
  }

  assign(name: string, value: unknown): void {
    for (let env: Env | undefined = this; env !== undefined; env = env.parent) {
      if (env.vars.has(name)) {
        env.vars.set(name, value);
        return;
      }
      if (env.self !== undefined && env.self.fields.has(name)) {
        env.self.fields.set(name, value);
        return;
      }
    }
    this.vars.set(name, value);
  }
}

type MethodValue = (args: unknown[]) => unknown;

class Instance {
  readonly fields = new Map<string, unknown>();
  readonly methods = new Map<string, MethodDecl>();

  constructor(
    private readonly decl: ClassDecl,
    private readonly globals: Map<string, unknown>
  ) {
    for (const method of decl.methods) this.methods.set(method.name, method);
  }

  bound(method: MethodDecl): MethodValue {
    return args => {
      const env = new Env(undefined, this.globals, this);
      method.params.forEach((param, index) => env.vars.set(param, args[index]));
      try {
        return evaluateBlock(method.body, env);
      } catch (signal) {
        if (signal instanceof ReturnSignal) return signal.value;
        throw signal;
      }
    };
  }
}

function createGlobals(): Map<string, unknown> {
  const globals = new Map<string, unknown>();
  globals.set('Any', () => ({}));
  globals.set('Runnable', (args: unknown[]) => args[0]);
  globals.set('emptyArray', () => []);
  globals.set('maxOf', (args: unknown[]) => Math.max(args[0] as number, args[1] as number));
  globals.set('EVENT_COMMAND_FINISHED', 'onCommandFinished');
  globals.set('mapOf', (args: unknown[]) => {
    const result: Record<string, unknown> = {};
    for (const arg of args) {
      if (Array.isArray(arg) && arg.length === 2) {
        result[String(arg[0])] = arg[1];
      }
    }
    return result;
  });
  globals.set('HashMap', () => {
    const entries = new Map<string, unknown>();
    return {
      get: (args: unknown[]) => entries.get(String(args[0])) ?? null,
      put: (args: unknown[]) => {
        entries.set(String(args[0]), args[1]);
        return undefined;
      },
      remove: (args: unknown[]) => {
        const value = entries.get(String(args[0]));
        entries.delete(String(args[0]));
        return value ?? null;
      },
      containsKey: (args: unknown[]) => entries.has(String(args[0])),
    };
  });
  globals.set('synchronized', (args: unknown[]) => {
    const block = args[1] as MethodValue;
    return block([]);
  });
  globals.set('AtomicLong', (args: unknown[]) => {
    let value = args[0] as number;
    return {
      get: () => value,
      set: (setArgs: unknown[]) => {
        value = setArgs[0] as number;
      },
    };
  });
  return globals;
}

const GLOBALS = createGlobals();

function getMember(object: unknown, name: string): unknown {
  if (Array.isArray(object)) {
    if (name === 'size') return object.length;
    if (name === 'filterNot') {
      return (args: unknown[]) => {
        const predicate = args[0] as MethodValue;
        return object.filter(item => !predicate([item]));
      };
    }
    if (name === 'toTypedArray') return () => object;
  }
  if (object instanceof Instance) {
    if (object.fields.has(name)) return object.fields.get(name);
    const method = object.methods.get(name);
    if (method !== undefined) return object.bound(method);
  }
  if (typeof object === 'object' && object !== null && name in object) {
    return (object as Record<string, unknown>)[name];
  }
  throw new Error(`unknown member: ${name}`);
}

function evaluate(expression: Expr, env: Env): unknown {
  switch (expression.kind) {
    case 'literal':
      return expression.value;
    case 'ident':
      return env.lookup(expression.name);
    case 'lambda': {
      const captured = env;
      return (args: unknown[] = []) => {
        const lambdaEnv = new Env(captured, GLOBALS);
        if (expression.params === null) {
          lambdaEnv.vars.set('it', args[0]);
        } else {
          expression.params.forEach((param, index) => lambdaEnv.vars.set(param, args[index]));
        }
        return evaluateBlock(expression.body, lambdaEnv);
      };
    }
    case 'member':
      return getMember(evaluate(expression.object, env), expression.name);
    case 'index': {
      const target = evaluate(expression.object, env) as unknown[];
      return target[Number(evaluate(expression.index, env))];
    }
    case 'call': {
      const callee = evaluate(expression.callee, env) as MethodValue;
      const args = expression.args.map(arg => evaluate(arg, env));
      return callee(args);
    }
    case 'unary': {
      const value = evaluate(expression.value, env);
      return expression.op === '!' ? !value : -(value as number);
    }
    case 'binary': {
      if (expression.op === '&&') {
        return evaluate(expression.left, env) && evaluate(expression.right, env);
      }
      if (expression.op === '||') {
        return evaluate(expression.left, env) || evaluate(expression.right, env);
      }
      const left = evaluate(expression.left, env);
      const right = evaluate(expression.right, env);
      switch (expression.op) {
        case '+':
          if (Array.isArray(left) && !Array.isArray(right)) return [...left, right];
          return (left as number) + (right as number);
        case '-':
          return (left as number) - (right as number);
        case '*':
          return (left as number) * (right as number);
        case '/':
          return (left as number) / (right as number);
        case '==':
        case '===':
          return left === right;
        case '!=':
        case '!==':
          return left !== right;
        case '<':
          return (left as number) < (right as number);
        case '<=':
          return (left as number) <= (right as number);
        case '>':
          return (left as number) > (right as number);
        case '>=':
          return (left as number) >= (right as number);
        case 'to':
          return [left, right];
        default:
          throw new Error(`unsupported operator: ${expression.op}`);
      }
    }
  }
}

function evaluateBlock(statements: Stmt[], env: Env): unknown {
  let last: unknown = undefined;
  for (const statement of statements) {
    last = evaluateStatement(statement, env);
  }
  return last;
}

function evaluateStatement(statement: Stmt, env: Env): unknown {
  switch (statement.kind) {
    case 'var':
      env.vars.set(statement.name, evaluate(statement.value, env));
      return undefined;
    case 'assign': {
      const current = env.lookup(statement.name);
      const value = evaluate(statement.value, env);
      let next = value;
      if (statement.op === '+=') {
        next = Array.isArray(current)
          ? [...current, value]
          : (current as number) + (value as number);
      } else if (statement.op === '-=') {
        next = (current as number) - (value as number);
      }
      env.assign(statement.name, next);
      return undefined;
    }
    case 'return':
      throw new ReturnSignal(
        statement.value === undefined ? undefined : evaluate(statement.value, env)
      );
    case 'if':
      if (evaluate(statement.cond, env)) return evaluateBlock(statement.then, env);
      if (statement.otherwise !== undefined) return evaluateBlock(statement.otherwise, env);
      return undefined;
    case 'while':
      while (evaluate(statement.cond, env)) evaluateBlock(statement.body, env);
      return undefined;
    case 'expr':
      return evaluate(statement.value, env);
  }
}

function extractClass(source: string, name: string): ClassDecl {
  const pattern = new RegExp(String.raw`\bclass\s+${name}\b`);
  const match = pattern.exec(source);
  if (match === null) throw new Error(`class ${name} not found`);
  const open = source.indexOf('{', match.index);
  let depth = 0;
  let close = -1;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    if (source[index] === '}') {
      depth -= 1;
      if (depth === 0) {
        close = index;
        break;
      }
    }
  }
  if (close === -1) throw new Error(`class ${name} body is not closed`);
  const decl = new Parser(source.slice(match.index, close + 1)).parseClass();
  return decl;
}

function instantiate(decl: ClassDecl, args: unknown[]): Instance {
  const instance = new Instance(decl, GLOBALS);
  decl.params.forEach((param, index) => instance.fields.set(param, args[index]));
  for (const field of decl.fields) {
    if (field.init !== undefined) {
      const env = Env.forInstance(instance, GLOBALS);
      instance.fields.set(field.name, evaluate(field.init, env));
    } else if (!instance.fields.has(field.name)) {
      instance.fields.set(field.name, undefined);
    }
  }
  return instance;
}

function callMethod(instance: Instance, name: string, args: unknown[] = []): unknown {
  const method = instance.methods.get(name);
  if (method === undefined) throw new Error(`method ${name} not found`);
  return instance.bound(method)(args);
}

class FakeTimer {
  posts = 0;
  cancels = 0;
  private entries: { runnable: () => void; dueMs: number }[] = [];

  post(runnable: () => void, delayMs: number, nowMs: number): void {
    this.posts += 1;
    this.entries = this.entries.filter(entry => entry.runnable !== runnable);
    this.entries.push({ runnable, dueMs: nowMs + delayMs });
  }

  cancel(runnable: () => void): void {
    this.cancels += 1;
    this.entries = this.entries.filter(entry => entry.runnable !== runnable);
  }

  advance(clock: { nowMs: number }, toMs: number): void {
    const due = this.entries
      .filter(entry => entry.dueMs <= toMs)
      .sort((left, right) => left.dueMs - right.dueMs)[0];
    if (due === undefined) return;
    this.entries = this.entries.filter(entry => entry !== due);
    clock.nowMs = due.dueMs;
    due.runnable();
    this.advance(clock, toMs);
  }
}

const ShellActivity = extractClass(SHELL_SOURCE, 'ShellActivity');
const IdleWatch = extractClass(IDLE_SOURCE, 'IdleWatch');
const Watch = extractClass(IDLE_SOURCE, 'Watch');
const IdleNotificationRegistry = extractClass(IDLE_SOURCE, 'IdleNotificationRegistry');
const SshEventChannel = extractClass(SSH_REGISTRY_SOURCE, 'SshEventChannel');
const IdleNotify = extractClass(SSH_REGISTRY_SOURCE, 'IdleNotify');
const BackgroundSessionMachine = extractClass(BACKGROUND_SOURCE, 'BackgroundSessionMachine');
GLOBALS.set('IdleWatch', (args: unknown[]) => instantiate(IdleWatch, args));
GLOBALS.set('Watch', (args: unknown[]) => instantiate(Watch, args));

function createHarness(quietMs: number) {
  const clock = { nowMs: 0 };
  const timer = new FakeTimer();
  const activity = instantiate(ShellActivity, []);
  const state = { quietCount: 0 };
  const nowMs: MethodValue = () => clock.nowMs;
  const post: MethodValue = args => {
    timer.post(args[0] as () => void, args[1] as number, clock.nowMs);
    return undefined;
  };
  const cancel: MethodValue = args => {
    timer.cancel(args[0] as () => void);
    return undefined;
  };
  const onQuiet: MethodValue = () => {
    state.quietCount += 1;
    return undefined;
  };
  const watch = instantiate(IdleWatch, [quietMs, activity, nowMs, post, cancel, onQuiet]);
  callMethod(watch, 'start');
  return { clock, timer, activity, state, watch };
}

describe('IdleWatch and ShellActivity Kotlin behavior', () => {
  it('coalesces a burst into one timer and fires on the trailing quiet deadline', () => {
    const harness = createHarness(100);
    const activity = harness.activity;
    harness.clock.nowMs = 1_000;
    callMethod(activity, 'markOutput');
    harness.clock.nowMs = 1_020;
    callMethod(activity, 'markOutput');
    harness.clock.nowMs = 1_090;
    callMethod(activity, 'markOutput');

    expect(harness.timer.posts).toBe(1);
    expect(harness.timer.cancels).toBe(0);

    harness.timer.advance(harness.clock, 1_099);
    expect(harness.state.quietCount).toBe(0);

    harness.timer.advance(harness.clock, 1_190);
    expect(harness.state.quietCount).toBe(1);
    expect(harness.clock.nowMs).toBe(1_190);
  });

  it('bounds main-handler operations across sustained output', () => {
    const harness = createHarness(100);
    for (let chunk = 0; chunk < 1_000; chunk += 1) {
      harness.clock.nowMs = chunk;
      callMethod(harness.activity, 'markOutput');
      harness.timer.advance(harness.clock, harness.clock.nowMs);
    }

    const handlerOperations = harness.timer.posts + harness.timer.cancels;
    expect(handlerOperations).toBeLessThan(50);
    expect(harness.timer.cancels).toBe(0);
    expect(harness.state.quietCount).toBe(0);

    harness.timer.advance(harness.clock, 1_100);
    expect(harness.clock.nowMs).toBe(1_099);
    expect(harness.state.quietCount).toBe(1);
  });

  it('reschedules for the remaining quiet window after trailing output', () => {
    const harness = createHarness(100);
    harness.clock.nowMs = 0;
    callMethod(harness.activity, 'markOutput');
    harness.clock.nowMs = 60;
    callMethod(harness.activity, 'markOutput');

    harness.timer.advance(harness.clock, 100);
    expect(harness.state.quietCount).toBe(0);
    expect(harness.timer.posts).toBe(2);

    harness.timer.advance(harness.clock, 159);
    expect(harness.state.quietCount).toBe(0);
    harness.timer.advance(harness.clock, 160);
    expect(harness.state.quietCount).toBe(1);
    expect(harness.clock.nowMs).toBe(160);
  });

  it('handles zero quietMs and silent watches', () => {
    const zero = createHarness(0);
    zero.clock.nowMs = 50;
    callMethod(zero.activity, 'markOutput');
    zero.timer.advance(zero.clock, 50);
    expect(zero.state.quietCount).toBe(1);

    const silent = createHarness(100);
    silent.timer.advance(silent.clock, 10_000);
    expect(silent.timer.posts).toBe(0);
    expect(silent.state.quietCount).toBe(0);
  });

  it('cancels on stop and ignores late output and stale timers', () => {
    const harness = createHarness(100);
    harness.clock.nowMs = 10;
    callMethod(harness.activity, 'markOutput');
    expect(harness.timer.posts).toBe(1);

    callMethod(harness.watch, 'stop');
    expect(harness.timer.cancels).toBe(1);

    harness.clock.nowMs = 20;
    callMethod(harness.activity, 'markOutput');
    harness.timer.advance(harness.clock, 10_000);
    expect(harness.timer.posts).toBe(1);
    expect(harness.state.quietCount).toBe(0);
  });

  it('rearms an on-screen watch after a quiet completion', () => {
    const harness = createHarness(100);
    harness.clock.nowMs = 0;
    callMethod(harness.activity, 'markOutput');
    harness.timer.advance(harness.clock, 100);
    expect(harness.state.quietCount).toBe(1);

    callMethod(harness.watch, 'restart');
    harness.clock.nowMs = 200;
    callMethod(harness.activity, 'markOutput');
    harness.timer.advance(harness.clock, 300);
    expect(harness.state.quietCount).toBe(2);
  });

  it('dispatches ShellActivity listeners and tolerates re-entrant removal', () => {
    const activity = instantiate(ShellActivity, []);
    const calls: string[] = [];
    let second: () => void = () => undefined;
    const first: MethodValue = () => {
      calls.push('first');
      callMethod(activity, 'removeListener', [second]);
      return undefined;
    };
    second = () => {
      calls.push('second');
    };
    callMethod(activity, 'addListener', [first]);
    callMethod(activity, 'addListener', [second]);
    callMethod(activity, 'markOutput');

    expect(calls).toEqual(['first', 'second']);
    calls.length = 0;
    callMethod(activity, 'markOutput');
    expect(calls).toEqual(['first']);
  });
});

function createIdleRegistryHarness(initialForeground: boolean) {
  const clock = { nowMs: 0 };
  const timer = new FakeTimer();
  const activity = instantiate(ShellActivity, []);
  const state = {
    foreground: initialForeground,
    notifications: [] as { shellId: string; title: string; body: string | null }[],
  };
  const appForeground: MethodValue = () => state.foreground;
  const nowMs: MethodValue = () => clock.nowMs;
  const post: MethodValue = args => {
    timer.post(args[0] as () => void, args[1] as number, clock.nowMs);
    return undefined;
  };
  const cancel: MethodValue = args => {
    timer.cancel(args[0] as () => void);
    return undefined;
  };
  const postIdle: MethodValue = args => {
    state.notifications.push({
      shellId: args[1] as string,
      title: args[2] as string,
      body: args[3] as string | null,
    });
    return undefined;
  };
  const registry = instantiate(IdleNotificationRegistry, [
    appForeground,
    nowMs,
    post,
    cancel,
    postIdle,
  ]);
  return { clock, timer, activity, state, registry };
}

function createEventCollector() {
  const events: { name: string; payload: unknown }[] = [];
  return {
    events,
    sink: {
      emit: (args: unknown[]) => {
        events.push({ name: args[0] as string, payload: args[1] });
        return undefined;
      },
    },
  };
}

describe('IdleNotificationRegistry quiet completion behavior', () => {
  it('keeps a watch armed when a quiet period completes on screen', () => {
    const harness = createIdleRegistryHarness(true);
    const finished = { count: 0 };
    const onFinished: MethodValue = () => {
      finished.count += 1;
      return undefined;
    };
    callMethod(harness.registry, 'watch', [
      'context',
      'shell-1',
      100,
      harness.activity,
      'Command finished',
      'session body',
      onFinished,
    ]);

    harness.clock.nowMs = 0;
    callMethod(harness.activity, 'markOutput');
    harness.timer.advance(harness.clock, 100);

    expect(harness.state.notifications).toHaveLength(0);
    expect(finished.count).toBe(0);
    expect(callMethod(harness.registry, 'isArmed', ['shell-1'])).toBe(true);

    harness.state.foreground = false;
    harness.clock.nowMs = 200;
    callMethod(harness.activity, 'markOutput');
    harness.timer.advance(harness.clock, 300);

    expect(harness.state.notifications).toEqual([
      { shellId: 'shell-1', title: 'Command finished', body: 'session body' },
    ]);
    expect(finished.count).toBe(1);
    expect(callMethod(harness.registry, 'isArmed', ['shell-1'])).toBe(false);
  });
});

describe('IdleNotify reload delivery', () => {
  it('routes a restored watch completion to the module attached after reload', () => {
    const harness = createIdleRegistryHarness(false);
    const first = createEventCollector();
    const second = createEventCollector();
    const channel = instantiate(SshEventChannel, []);
    callMethod(channel, 'attach', [first.sink]);

    const notify = instantiate(IdleNotify, [channel, harness.registry]);
    callMethod(notify, 'watch', [
      'context',
      'shell-1',
      100,
      harness.activity,
      'Command finished',
      null,
    ]);
    harness.clock.nowMs = 0;
    callMethod(harness.activity, 'markOutput');

    callMethod(channel, 'detach', [first.sink]);
    callMethod(channel, 'attach', [second.sink]);
    harness.timer.advance(harness.clock, 100);

    expect(first.events).toHaveLength(0);
    expect(second.events).toEqual([{ name: 'onCommandFinished', payload: { shellId: 'shell-1' } }]);
  });

  it('keeps a newer module sink attached when the previous module detaches later', () => {
    const first = createEventCollector();
    const second = createEventCollector();
    const channel = instantiate(SshEventChannel, []);

    callMethod(channel, 'attach', [first.sink]);
    callMethod(channel, 'attach', [second.sink]);
    callMethod(channel, 'detach', [first.sink]);
    callMethod(channel, 'emitCommandFinished', ['shell-1']);

    expect(first.events).toHaveLength(0);
    expect(second.events).toEqual([{ name: 'onCommandFinished', payload: { shellId: 'shell-1' } }]);
  });
});

function createBackgroundHarness(initialForeground: boolean) {
  const context = {};
  const state = {
    count: 0,
    foreground: initialForeground,
    starts: 0,
    stops: 0,
    refreshes: 0,
    startResult: true,
    onStart: undefined as (() => void) | undefined,
  };
  const posted: (() => void)[] = [];
  const foregroundCallbacks: (() => void)[] = [];
  const sessionCount: MethodValue = () => state.count;
  const appForeground: MethodValue = () => state.foreground;
  const startService: MethodValue = () => {
    state.starts += 1;
    if (state.onStart !== undefined) state.onStart();
    return state.startResult;
  };
  const stopService: MethodValue = () => {
    state.stops += 1;
    return undefined;
  };
  const post: MethodValue = args => {
    posted.push(args[0] as () => void);
    return undefined;
  };
  const whenForeground: MethodValue = args => {
    foregroundCallbacks.push(args[0] as () => void);
    return undefined;
  };
  const refreshNotification: MethodValue = () => {
    state.refreshes += 1;
    return undefined;
  };
  const machine = instantiate(BackgroundSessionMachine, [
    sessionCount,
    appForeground,
    startService,
    stopService,
    post,
    whenForeground,
    refreshNotification,
  ]);
  const sync = () => {
    callMethod(machine, 'sync', [context]);
  };
  const refresh = () => {
    callMethod(machine, 'refresh', [context]);
  };
  const drainPosted = () => {
    while (posted.length > 0) posted.shift()!();
  };
  const enterForeground = () => {
    state.foreground = true;
    const callbacks = foregroundCallbacks.splice(0);
    // oxlint-disable-next-line promise/prefer-await-to-callbacks -- drives the captured native foreground callback
    for (const callback of callbacks) callback();
  };
  return {
    state,
    machine,
    posted,
    foregroundCallbacks,
    sync,
    refresh,
    drainPosted,
    enterForeground,
  };
}

describe('BackgroundSessionMachine foreground service lifecycle', () => {
  it('defers one foreground retry per attempt while backgrounded', () => {
    const harness = createBackgroundHarness(false);
    harness.state.count = 1;
    harness.sync();
    harness.sync();
    harness.drainPosted();

    expect(harness.foregroundCallbacks).toHaveLength(1);
    expect(harness.state.starts).toBe(0);
    expect(harness.posted).toHaveLength(0);

    harness.sync();
    expect(harness.foregroundCallbacks).toHaveLength(1);
    expect(harness.posted).toHaveLength(0);

    harness.enterForeground();
    expect(harness.state.starts).toBe(1);
    harness.drainPosted();
    expect(harness.state.refreshes).toBe(1);
  });

  it('returns deferred sessions to idle when they close before foreground', () => {
    const harness = createBackgroundHarness(false);
    harness.state.count = 1;
    harness.sync();
    harness.drainPosted();
    expect(harness.foregroundCallbacks).toHaveLength(1);

    harness.state.count = 0;
    harness.sync();
    harness.drainPosted();
    harness.enterForeground();
    expect(harness.state.starts).toBe(0);

    harness.state.foreground = false;
    harness.state.count = 1;
    harness.sync();
    harness.drainPosted();
    expect(harness.foregroundCallbacks).toHaveLength(1);

    harness.enterForeground();
    expect(harness.state.starts).toBe(1);
    harness.drainPosted();
    expect(harness.state.refreshes).toBe(1);
  });

  it('ignores stale starts and stops from closed attempts', () => {
    const harness = createBackgroundHarness(true);
    harness.state.count = 1;
    harness.sync();
    harness.state.count = 0;
    harness.sync();
    harness.drainPosted();
    expect(harness.state.starts).toBe(0);

    harness.state.count = 1;
    harness.sync();
    harness.drainPosted();
    expect(harness.state.starts).toBe(1);

    harness.state.count = 0;
    harness.sync();
    harness.state.count = 1;
    harness.sync();
    harness.drainPosted();
    expect(harness.state.stops).toBe(0);
    expect(harness.state.starts).toBe(2);
  });

  it('compensates a close that races a successful service start', () => {
    const harness = createBackgroundHarness(true);
    harness.state.count = 1;
    harness.sync();
    harness.state.onStart = () => {
      harness.state.count = 0;
      harness.sync();
    };
    harness.drainPosted();

    expect(harness.state.starts).toBe(1);
    expect(harness.state.stops).toBe(1);
    expect(harness.state.refreshes).toBe(0);
  });

  it('stops a running service when a reopen and close race the queued stop', () => {
    const harness = createBackgroundHarness(true);
    harness.state.count = 1;
    harness.sync();
    harness.drainPosted();
    expect(harness.state.starts).toBe(1);

    // Close, reopen, and close again before any queued runnable executes.
    harness.state.count = 0;
    harness.sync();
    harness.state.count = 1;
    harness.sync();
    harness.state.count = 0;
    harness.sync();
    harness.drainPosted();

    expect(harness.state.stops).toBe(1);
    expect(harness.state.starts).toBe(1);
    expect(harness.state.refreshes).toBe(1);
  });

  it('still stops the earlier service when a reopened attempt defers', () => {
    const harness = createBackgroundHarness(true);
    harness.state.count = 1;
    harness.sync();
    harness.drainPosted();
    expect(harness.state.starts).toBe(1);

    // A reopen queues a new start while the old stop is still pending; that
    // start defers because the app moved to the background.
    harness.state.foreground = false;
    harness.state.count = 0;
    harness.sync();
    harness.state.count = 1;
    harness.sync();
    harness.drainPosted();
    expect(harness.state.stops).toBe(0);

    // Closing before the deferred start ever runs must still stop the old
    // service rather than assume the new attempt owns it.
    harness.state.count = 0;
    harness.sync();
    harness.drainPosted();
    expect(harness.state.stops).toBe(1);
  });

  it('refreshes the ongoing notification only while running', () => {
    const harness = createBackgroundHarness(true);
    harness.refresh();
    harness.drainPosted();
    expect(harness.state.refreshes).toBe(0);

    harness.state.count = 1;
    harness.sync();
    harness.drainPosted();
    expect(harness.state.refreshes).toBe(1);

    harness.refresh();
    harness.drainPosted();
    expect(harness.state.refreshes).toBe(2);

    harness.state.count = 0;
    harness.sync();
    harness.drainPosted();
    expect(harness.state.stops).toBe(1);
    expect(harness.state.refreshes).toBe(2);
  });
});

describe('idle notification bindings', () => {
  it('keeps notifyWhenIdle compatible and forwards cancel and query', () => {
    idleBindings.notifyWhenIdle.mockReturnValue(true);
    idleBindings.isIdleNotifyArmed.mockReturnValue(true);
    idleBindings.cancelIdleNotify.mockReturnValue(true);

    expect(notifyWhenIdle('shell-1', 5000, { title: 'Finished' })).toBe(true);
    expect(idleBindings.notifyWhenIdle).toHaveBeenCalledWith('shell-1', 5000, 'Finished', null);
    expect(isIdleNotifyArmed('shell-1')).toBe(true);
    expect(idleBindings.isIdleNotifyArmed).toHaveBeenCalledWith('shell-1');
    expect(cancelIdleNotify('shell-1')).toBe(true);
    expect(idleBindings.cancelIdleNotify).toHaveBeenCalledWith('shell-1');
  });

  it('returns false without throwing when an older native build lacks the bindings', () => {
    const bindings = idleBindings as {
      cancelIdleNotify?: unknown;
      isIdleNotifyArmed?: unknown;
    };
    const originals = {
      cancelIdleNotify: bindings.cancelIdleNotify,
      isIdleNotifyArmed: bindings.isIdleNotifyArmed,
    };
    delete bindings.cancelIdleNotify;
    delete bindings.isIdleNotifyArmed;
    try {
      expect(cancelIdleNotify('shell-1')).toBe(false);
      expect(isIdleNotifyArmed('shell-1')).toBe(false);
    } finally {
      Object.assign(bindings, originals);
    }
  });
});
