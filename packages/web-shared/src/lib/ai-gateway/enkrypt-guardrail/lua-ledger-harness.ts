/**
 * A small Lua interpreter for the restricted subset used by the Enkrypt credit ledger script.
 * Tests execute the production Lua source against an in-memory Redis hash store, so removing or
 * changing a check inside the real script changes the test outcome.
 */

type LuaNative = { kind: 'native'; fn: (args: LuaValue[]) => LuaValue };
type LuaFunction = { kind: 'function'; params: string[]; body: Statement[]; closure: Env };
type LuaObject = { kind: 'object'; fields: Record<string, LuaValue> };
type LuaTable = LuaValue[];
type LuaValue = number | string | boolean | null | LuaFunction | LuaNative | LuaObject | LuaTable;

type Expression =
  | { kind: 'literal'; value: number | string | boolean | null }
  | { kind: 'variable'; name: string }
  | { kind: 'table'; entries: Expression[] }
  | { kind: 'unary'; op: 'not' | '-' | '#'; value: Expression }
  | { kind: 'binary'; op: string; left: Expression; right: Expression }
  | { kind: 'index'; base: Expression; index: Expression }
  | { kind: 'member'; object: Expression; name: string }
  | { kind: 'call'; callee: Expression; args: Expression[] };

type Statement =
  | { kind: 'local'; name: string; value: Expression }
  | { kind: 'local-function'; name: string; params: string[]; body: Statement[] }
  | { kind: 'assign'; target: Expression; value: Expression }
  | { kind: 'if'; branches: Array<{ test: Expression; body: Statement[] }>; elseBody: Statement[] }
  | {
      kind: 'for';
      name: string;
      start: Expression;
      end: Expression;
      step: Expression | null;
      body: Statement[];
    }
  | { kind: 'return'; value: Expression | null }
  | { kind: 'call'; expression: Expression };

class ReturnSignal {
  constructor(readonly value: LuaValue) {}
}

class Env {
  private readonly values = new Map<string, LuaValue>();

  constructor(private readonly parent: Env | null) {}

  get(name: string): LuaValue {
    if (this.values.has(name)) return this.values.get(name) ?? null;
    return this.parent ? this.parent.get(name) : null;
  }

  declare(name: string, value: LuaValue): void {
    this.values.set(name, value);
  }

  set(name: string, value: LuaValue): void {
    if (this.values.has(name)) {
      this.values.set(name, value);
    } else if (this.parent) {
      this.parent.set(name, value);
    } else {
      this.values.set(name, value);
    }
  }

  child(): Env {
    return new Env(this);
  }
}

type Token = { type: 'name' | 'number' | 'string' | 'op' | 'eof'; value: string };

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;
  while (index < source.length) {
    const char = source.charAt(index);
    if (/\s/.test(char)) {
      index += 1;
      continue;
    }
    if (source.startsWith('--', index)) {
      while (index < source.length && source[index] !== '\n') index += 1;
      continue;
    }
    if (/[A-Za-z_]/.test(char)) {
      let end = index + 1;
      while (end < source.length && /[A-Za-z0-9_]/.test(source.charAt(end))) end += 1;
      tokens.push({ type: 'name', value: source.slice(index, end) });
      index = end;
      continue;
    }
    if (/[0-9]/.test(char)) {
      let end = index + 1;
      while (end < source.length && /[0-9.]/.test(source.charAt(end))) end += 1;
      tokens.push({ type: 'number', value: source.slice(index, end) });
      index = end;
      continue;
    }
    if (char === "'" || char === '"') {
      const quote = char;
      let end = index + 1;
      let value = '';
      while (end < source.length && source[end] !== quote) {
        if (source[end] === '\\') {
          const escaped = source[end + 1];
          if (escaped === 'n') value += '\n';
          else if (escaped === 't') value += '\t';
          else if (escaped === 'r') value += '\r';
          else value += escaped ?? '';
          end += 2;
        } else {
          value += source[end];
          end += 1;
        }
      }
      if (end >= source.length) throw new SyntaxError('unterminated Lua string');
      tokens.push({ type: 'string', value });
      index = end + 1;
      continue;
    }
    const two = source.slice(index, index + 2);
    if (['==', '~=', '<=', '>=', '..'].includes(two)) {
      tokens.push({ type: 'op', value: two });
      index += 2;
      continue;
    }
    if ('+-*/%#<>={}()[],;.'.includes(char)) {
      tokens.push({ type: 'op', value: char });
      index += 1;
      continue;
    }
    throw new SyntaxError(`unexpected Lua character ${JSON.stringify(char)}`);
  }
  tokens.push({ type: 'eof', value: '' });
  return tokens;
}

const BINARY_PRECEDENCE: Record<string, { precedence: number; rightAssociative: boolean }> = {
  or: { precedence: 1, rightAssociative: false },
  and: { precedence: 2, rightAssociative: false },
  '==': { precedence: 3, rightAssociative: false },
  '~=': { precedence: 3, rightAssociative: false },
  '<': { precedence: 3, rightAssociative: false },
  '<=': { precedence: 3, rightAssociative: false },
  '>': { precedence: 3, rightAssociative: false },
  '>=': { precedence: 3, rightAssociative: false },
  '..': { precedence: 4, rightAssociative: true },
  '+': { precedence: 5, rightAssociative: false },
  '-': { precedence: 5, rightAssociative: false },
  '*': { precedence: 6, rightAssociative: false },
  '/': { precedence: 6, rightAssociative: false },
  '%': { precedence: 6, rightAssociative: false },
};

class Parser {
  private position = 0;

  constructor(private readonly tokens: Token[]) {}

  parseProgram(): Statement[] {
    const statements = this.parseBlock([]);
    if (this.peek().type !== 'eof')
      throw new SyntaxError(`unexpected Lua token ${this.peek().value}`);
    return statements;
  }

  private peek(): Token {
    const token = this.tokens[this.position];
    if (!token) throw new SyntaxError('unexpected end of Lua input');
    return token;
  }

  private next(): Token {
    const token = this.peek();
    if (token.type !== 'eof') this.position += 1;
    return token;
  }

  private is(value: string): boolean {
    const token = this.peek();
    return (token.type === 'op' || token.type === 'name') && token.value === value;
  }

  private match(value: string): boolean {
    if (!this.is(value)) return false;
    this.position += 1;
    return true;
  }

  private expect(value: string): void {
    if (!this.match(value)) {
      throw new SyntaxError(`expected ${value}, got ${this.peek().value}`);
    }
  }

  private parseName(): string {
    const token = this.next();
    if (token.type !== 'name') throw new SyntaxError(`expected name, got ${token.value}`);
    return token.value;
  }

  private parseBlock(stop: string[]): Statement[] {
    const statements: Statement[] = [];
    while (
      this.peek().type !== 'eof' &&
      !(this.peek().type === 'name' && stop.includes(this.peek().value))
    ) {
      if (this.match(';')) continue;
      statements.push(this.parseStatement());
    }
    return statements;
  }

  private parseStatement(): Statement {
    if (this.match('local')) {
      if (this.match('function')) {
        const name = this.parseName();
        const params = this.parseParameters();
        const body = this.parseBlock(['end']);
        this.expect('end');
        return { kind: 'local-function', name, params, body };
      }
      const name = this.parseName();
      this.expect('=');
      return { kind: 'local', name, value: this.parseExpression() };
    }
    if (this.match('if')) {
      const branches: Array<{ test: Expression; body: Statement[] }> = [];
      const test = this.parseExpression();
      this.expect('then');
      branches.push({ test, body: this.parseBlock(['elseif', 'else', 'end']) });
      while (this.match('elseif')) {
        const branchTest = this.parseExpression();
        this.expect('then');
        branches.push({
          test: branchTest,
          body: this.parseBlock(['elseif', 'else', 'end']),
        });
      }
      const elseBody = this.match('else') ? this.parseBlock(['end']) : [];
      this.expect('end');
      return { kind: 'if', branches, elseBody };
    }
    if (this.match('for')) {
      const name = this.parseName();
      this.expect('=');
      const start = this.parseExpression();
      this.expect(',');
      const end = this.parseExpression();
      const step = this.match(',') ? this.parseExpression() : null;
      this.expect('do');
      const body = this.parseBlock(['end']);
      this.expect('end');
      return { kind: 'for', name, start, end, step, body };
    }
    if (this.match('return')) {
      if (this.peek().type === 'eof' || this.is('end') || this.is('else') || this.is('elseif')) {
        return { kind: 'return', value: null };
      }
      return { kind: 'return', value: this.parseExpression() };
    }
    const expression = this.parseExpression();
    if (this.match('=')) {
      if (expression.kind !== 'variable' && expression.kind !== 'index') {
        throw new SyntaxError('invalid Lua assignment target');
      }
      return { kind: 'assign', target: expression, value: this.parseExpression() };
    }
    return { kind: 'call', expression };
  }

  private parseParameters(): string[] {
    this.expect('(');
    const params: string[] = [];
    if (!this.is(')')) {
      params.push(this.parseName());
      while (this.match(',')) params.push(this.parseName());
    }
    this.expect(')');
    return params;
  }

  private parseExpression(minPrecedence = 1): Expression {
    let left = this.parseUnary();
    for (;;) {
      const token = this.peek();
      if (token.type !== 'op' && token.type !== 'name') break;
      const info = BINARY_PRECEDENCE[token.value];
      if (!info || info.precedence < minPrecedence) break;
      this.position += 1;
      const right = this.parseExpression(
        info.rightAssociative ? info.precedence : info.precedence + 1
      );
      left = { kind: 'binary', op: token.value, left, right };
    }
    return left;
  }

  private parseUnary(): Expression {
    if (this.match('not')) return { kind: 'unary', op: 'not', value: this.parseUnary() };
    if (this.match('-')) return { kind: 'unary', op: '-', value: this.parseUnary() };
    if (this.match('#')) return { kind: 'unary', op: '#', value: this.parseUnary() };
    return this.parsePostfix();
  }

  private parsePostfix(): Expression {
    let expression = this.parsePrimary();
    for (;;) {
      if (this.match('[')) {
        const index = this.parseExpression();
        this.expect(']');
        expression = { kind: 'index', base: expression, index };
      } else if (this.match('.')) {
        expression = { kind: 'member', object: expression, name: this.parseName() };
      } else if (this.match('(')) {
        const args: Expression[] = [];
        if (!this.is(')')) {
          args.push(this.parseExpression());
          while (this.match(',')) args.push(this.parseExpression());
        }
        this.expect(')');
        expression = { kind: 'call', callee: expression, args };
      } else {
        return expression;
      }
    }
  }

  private parsePrimary(): Expression {
    const token = this.next();
    if (token.type === 'number') return { kind: 'literal', value: Number(token.value) };
    if (token.type === 'string') return { kind: 'literal', value: token.value };
    if (token.type === 'name') {
      if (token.value === 'true') return { kind: 'literal', value: true };
      if (token.value === 'false') return { kind: 'literal', value: false };
      if (token.value === 'nil') return { kind: 'literal', value: null };
      return { kind: 'variable', name: token.value };
    }
    if (token.value === '{') {
      const entries: Expression[] = [];
      if (!this.is('}')) {
        entries.push(this.parseExpression());
        while (this.match(',')) {
          if (this.is('}')) break;
          entries.push(this.parseExpression());
        }
      }
      this.expect('}');
      return { kind: 'table', entries };
    }
    if (token.value === '(') {
      const expression = this.parseExpression();
      this.expect(')');
      return expression;
    }
    throw new SyntaxError(`unexpected Lua expression token ${token.value}`);
  }
}

function isTable(value: LuaValue): value is LuaTable {
  return Array.isArray(value);
}

function isNative(value: LuaValue): value is LuaNative {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    'kind' in value &&
    value.kind === 'native'
  );
}

function isFunction(value: LuaValue): value is LuaFunction {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    'kind' in value &&
    value.kind === 'function'
  );
}

function isObject(value: LuaValue): value is LuaObject {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    'kind' in value &&
    value.kind === 'object'
  );
}

function truthy(value: LuaValue): boolean {
  return value !== false && value !== null;
}

function luaEqual(left: LuaValue, right: LuaValue): boolean {
  if (left === right) return true;
  if (typeof left === 'number' && typeof right === 'number') return left === right;
  return false;
}

function luaNumber(value: LuaValue): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  throw new Error(`Lua expected number, got ${luaString(value)}`);
}

function luaString(value: LuaValue): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return String(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (value === null) return 'nil';
  if (isTable(value)) return 'table';
  if (isNative(value)) return 'native';
  if (isFunction(value)) return 'function';
  return 'object';
}

class Interpreter {
  constructor(private readonly globalEnv: Env) {}

  run(statements: Statement[]): LuaValue {
    try {
      this.runBlock(statements, this.globalEnv);
      return null;
    } catch (error) {
      if (error instanceof ReturnSignal) return error.value;
      throw error;
    }
  }

  private runBlock(statements: Statement[], env: Env): void {
    for (const statement of statements) this.runStatement(statement, env);
  }

  private runStatement(statement: Statement, env: Env): void {
    switch (statement.kind) {
      case 'local': {
        env.declare(statement.name, this.evaluate(statement.value, env));
        return;
      }
      case 'local-function': {
        const fn: LuaFunction = {
          kind: 'function',
          params: statement.params,
          body: statement.body,
          closure: env,
        };
        env.declare(statement.name, fn);
        return;
      }
      case 'assign': {
        const value = this.evaluate(statement.value, env);
        if (statement.target.kind === 'variable') {
          env.set(statement.target.name, value);
        } else if (statement.target.kind === 'index') {
          const table = this.evaluate(statement.target.base, env);
          const index = luaNumber(this.evaluate(statement.target.index, env));
          if (!isTable(table)) throw new Error('Lua assignment to non-table');
          while (table.length < index - 1) table.push(null);
          table[index - 1] = value;
        } else {
          throw new Error('unsupported Lua assignment target');
        }
        return;
      }
      case 'if': {
        for (const branch of statement.branches) {
          if (truthy(this.evaluate(branch.test, env))) {
            this.runBlock(branch.body, env.child());
            return;
          }
        }
        if (statement.elseBody.length > 0) this.runBlock(statement.elseBody, env.child());
        return;
      }
      case 'for': {
        const start = luaNumber(this.evaluate(statement.start, env));
        const end = luaNumber(this.evaluate(statement.end, env));
        const step = statement.step ? luaNumber(this.evaluate(statement.step, env)) : 1;
        for (let index = start; step > 0 ? index <= end : index >= end; index += step) {
          const loopEnv = env.child();
          loopEnv.declare(statement.name, index);
          this.runBlock(statement.body, loopEnv.child());
        }
        return;
      }
      case 'return': {
        throw new ReturnSignal(statement.value ? this.evaluate(statement.value, env) : null);
      }
      case 'call': {
        this.evaluate(statement.expression, env);
        return;
      }
    }
  }

  private evaluate(expression: Expression, env: Env): LuaValue {
    switch (expression.kind) {
      case 'literal':
        return expression.value;
      case 'variable':
        return env.get(expression.name);
      case 'table':
        return expression.entries.map(entry => this.evaluate(entry, env));
      case 'unary': {
        const value = this.evaluate(expression.value, env);
        if (expression.op === 'not') return !truthy(value);
        if (expression.op === '-') return -luaNumber(value);
        if (expression.op === '#') {
          if (Array.isArray(value)) return value.length;
          if (typeof value === 'string') return value.length;
          throw new Error('Lua length of unsupported value');
        }
        throw new Error(`unsupported Lua unary ${expression.op}`);
      }
      case 'binary': {
        if (expression.op === 'and') {
          const left = this.evaluate(expression.left, env);
          return truthy(left) ? this.evaluate(expression.right, env) : left;
        }
        if (expression.op === 'or') {
          const left = this.evaluate(expression.left, env);
          return truthy(left) ? left : this.evaluate(expression.right, env);
        }
        const left = this.evaluate(expression.left, env);
        const right = this.evaluate(expression.right, env);
        switch (expression.op) {
          case '==':
            return luaEqual(left, right);
          case '~=':
            return !luaEqual(left, right);
          case '<':
            return luaNumber(left) < luaNumber(right);
          case '<=':
            return luaNumber(left) <= luaNumber(right);
          case '>':
            return luaNumber(left) > luaNumber(right);
          case '>=':
            return luaNumber(left) >= luaNumber(right);
          case '..':
            return luaString(left) + luaString(right);
          case '+':
            return luaNumber(left) + luaNumber(right);
          case '-':
            return luaNumber(left) - luaNumber(right);
          case '*':
            return luaNumber(left) * luaNumber(right);
          case '/':
            return luaNumber(left) / luaNumber(right);
          case '%':
            return luaNumber(left) % luaNumber(right);
          default:
            throw new Error(`unsupported Lua operator ${expression.op}`);
        }
      }
      case 'member': {
        const object = this.evaluate(expression.object, env);
        if (!isObject(object)) throw new Error('Lua member access on non-object');
        return object.fields[expression.name] ?? null;
      }
      case 'index': {
        const base = this.evaluate(expression.base, env);
        const index = this.evaluate(expression.index, env);
        if (isTable(base)) {
          if (typeof index !== 'number') return null;
          return base[index - 1] ?? null;
        }
        if (isObject(base) && typeof index === 'string') return base.fields[index] ?? null;
        return null;
      }
      case 'call': {
        const callee = this.evaluate(expression.callee, env);
        const args = expression.args.map(arg => this.evaluate(arg, env));
        return this.call(callee, args);
      }
    }
  }

  private call(callee: LuaValue, args: LuaValue[]): LuaValue {
    if (isNative(callee)) return callee.fn(args);
    if (isFunction(callee)) {
      const callEnv = new Env(callee.closure);
      callee.params.forEach((param, index) => callEnv.declare(param, args[index] ?? null));
      try {
        this.runBlock(callee.body, callEnv);
        return null;
      } catch (error) {
        if (error instanceof ReturnSignal) return error.value;
        throw error;
      }
    }
    throw new Error('Lua attempted to call a non-function');
  }
}

const parsedScripts = new Map<string, Statement[]>();

function parseScript(source: string): Statement[] {
  const cached = parsedScripts.get(source);
  if (cached) return cached;
  const parsed = new Parser(tokenize(source)).parseProgram();
  parsedScripts.set(source, parsed);
  return parsed;
}

export type LuaLedgerExecution = {
  script: string;
  keys: string[];
  args: Array<string | number>;
};

export type LuaRedisHarness = {
  hashes: Map<string, Map<string, string>>;
  keyExpiries: Map<string, number>;
  execute(script: string, keys: string[], args: Array<string | number>): string;
  eval(script: string, keys: string[], args: Array<string | number>): Promise<string>;
  call(execution: LuaLedgerExecution): string;
};

/** In-memory Redis hash store that runs the production ledger Lua script. */
export function createLuaRedisHarness(): LuaRedisHarness {
  const hashes = new Map<string, Map<string, string>>();
  const keyExpiries = new Map<string, number>();

  const hashFor = (key: string): Map<string, string> => {
    let hash = hashes.get(key);
    if (!hash) {
      hash = new Map();
      hashes.set(key, hash);
    }
    return hash;
  };

  const pruneExpiredKeys = (now: number) => {
    for (const [key, expiry] of [...keyExpiries]) {
      if (expiry <= now) {
        keyExpiries.delete(key);
        hashes.delete(key);
      }
    }
  };

  const execute = (script: string, keys: string[], args: Array<string | number>): string => {
    const now = Number(args[2] ?? 0);
    pruneExpiredKeys(now);
    const env = new Env(null);
    const redisCall = (callArgs: LuaValue[]): LuaValue => {
      const command = luaString(callArgs[0] ?? '').toUpperCase();
      const key = luaString(callArgs[1] ?? '');
      const hash = hashes.get(key);
      switch (command) {
        case 'HGET':
          return hash?.get(luaString(callArgs[2] ?? '')) ?? null;
        case 'HSET': {
          const target = hashFor(key);
          let created = 0;
          for (let index = 2; index + 1 < callArgs.length; index += 2) {
            const field = luaString(callArgs[index] ?? '');
            const value = luaString(callArgs[index + 1] ?? '');
            if (!target.has(field)) created += 1;
            target.set(field, value);
          }
          return created;
        }
        case 'HDEL': {
          if (!hash) return 0;
          let deleted = 0;
          for (let index = 2; index < callArgs.length; index += 1) {
            if (hash.delete(luaString(callArgs[index] ?? ''))) deleted += 1;
          }
          return deleted;
        }
        case 'HEXISTS':
          return hash?.has(luaString(callArgs[2] ?? '')) ? 1 : 0;
        case 'HKEYS':
          return hash ? [...hash.keys()] : [];
        case 'HGETALL':
          return hash ? [...hash.entries()].flatMap(([field, value]) => [field, value]) : [];
        case 'PEXPIREAT': {
          keyExpiries.set(key, luaNumber(callArgs[2] ?? 0));
          return 1;
        }
        case 'EXISTS':
          return hashes.has(key) ? 1 : 0;
        case 'DEL': {
          const existed = hashes.delete(key);
          keyExpiries.delete(key);
          return existed ? 1 : 0;
        }
        case 'PTTL': {
          const expiry = keyExpiries.get(key);
          if (expiry === undefined) return hashes.has(key) ? -1 : -2;
          return Math.max(0, expiry - now);
        }
        default:
          throw new Error(`unsupported Redis command in Lua harness: ${command}`);
      }
    };
    env.declare('KEYS', keys);
    env.declare(
      'ARGV',
      args.map(arg => String(arg))
    );
    env.declare('redis', {
      kind: 'object',
      fields: {
        call: { kind: 'native', fn: redisCall } satisfies LuaNative,
      },
    } satisfies LuaObject);
    const native = (fn: (args: LuaValue[]) => LuaValue): LuaNative => ({ kind: 'native', fn });
    env.declare(
      'tonumber',
      native(valueArgs => {
        const value = valueArgs[0] ?? null;
        if (typeof value === 'number') return value;
        if (typeof value !== 'string' || value.trim() === '') return null;
        const parsed = Number(value);
        return Number.isFinite(parsed) ? parsed : null;
      })
    );
    env.declare(
      'tostring',
      native(valueArgs => luaString(valueArgs[0] ?? null))
    );
    env.declare('string', {
      kind: 'object',
      fields: {
        sub: native(valueArgs => {
          const text = luaString(valueArgs[0] ?? '');
          const length = text.length;
          let start = luaNumber(valueArgs[1] ?? 1);
          let finish = valueArgs[2] === undefined ? length : luaNumber(valueArgs[2]);
          if (start < 0) start = length + start + 1;
          if (finish < 0) finish = length + finish + 1;
          start = Math.max(1, start);
          finish = Math.min(length, finish);
          if (start > finish) return '';
          return text.slice(start - 1, finish);
        }),
      },
    } satisfies LuaObject);
    env.declare('table', {
      kind: 'object',
      fields: {
        concat: native(valueArgs => {
          const table = valueArgs[0];
          if (!isTable(table)) throw new Error('table.concat expects a table');
          const separator = valueArgs[1] === undefined ? '' : luaString(valueArgs[1]);
          return table.map(value => luaString(value)).join(separator);
        }),
        insert: native(valueArgs => {
          const table = valueArgs[0];
          if (!isTable(table)) throw new Error('table.insert expects a table');
          if (valueArgs.length >= 3) {
            const position = luaNumber(valueArgs[1] ?? 1);
            table.splice(position - 1, 0, valueArgs[2] ?? null);
          } else {
            table.push(valueArgs[1] ?? null);
          }
          return null;
        }),
      },
    } satisfies LuaObject);
    const result = new Interpreter(env).run(parseScript(script));
    if (typeof result !== 'string') throw new Error('ledger script did not return a string');
    return result;
  };

  return {
    hashes,
    keyExpiries,
    execute,
    async eval(script, keys, args) {
      return execute(script, keys, args);
    },
    call(execution) {
      return execute(execution.script, execution.keys, execution.args);
    },
  };
}
