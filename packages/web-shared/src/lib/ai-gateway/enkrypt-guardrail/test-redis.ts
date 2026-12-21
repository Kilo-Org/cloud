/**
 * Small in-memory Redis plus a Lua subset interpreter, for tests that must exercise the actual
 * `eval` scripts of the Enkrypt credit reservation without a Redis server.
 */

type LuaValue = null | boolean | number | string | LuaTable | LuaLibrary | LuaIterator | LuaNative;
type LuaNative = (...args: LuaValue[]) => LuaValue | LuaMulti;

class LuaMulti {
  constructor(readonly values: LuaValue[]) {}
}

class LuaTable {
  constructor(readonly items: LuaValue[]) {}
}

class LuaLibrary {
  constructor(readonly members: Record<string, LuaNative>) {}
}

class LuaIterator {
  constructor(readonly table: LuaTable) {}
}

type Token =
  | { type: 'name'; value: string }
  | { type: 'number'; value: string }
  | { type: 'string'; value: string }
  | { type: 'symbol'; value: string }
  | { type: 'eof'; value: string };

type Expr =
  | { kind: 'literal'; value: LuaValue }
  | { kind: 'name'; name: string }
  | { kind: 'index'; target: Expr; index: Expr }
  | { kind: 'member'; target: Expr; name: string }
  | { kind: 'call'; callee: Expr; args: Expr[] }
  | { kind: 'unary'; op: string; operand: Expr }
  | { kind: 'binary'; op: string; left: Expr; right: Expr };

type Stmt =
  | { kind: 'local'; names: string[]; values: Expr[] }
  | { kind: 'assign'; name: string; values: Expr[] }
  | { kind: 'if'; branches: { condition: Expr; body: Stmt[] }[]; otherwise: Stmt[] }
  | { kind: 'while'; condition: Expr; body: Stmt[] }
  | { kind: 'for'; names: string[]; values: Expr[]; body: Stmt[] }
  | { kind: 'return'; values: Expr[] }
  | { kind: 'expr'; expression: Expr };

class ReturnSignal {
  constructor(readonly values: LuaValue[]) {}
}

function tokenize(script: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;
  while (index < script.length) {
    const char = script[index];
    if (/\s/.test(char)) {
      index += 1;
      continue;
    }
    if (char === '-' && script[index + 1] === '-') {
      index = script.indexOf('\n', index);
      if (index === -1) break;
      continue;
    }
    if (char === "'" || char === '"') {
      const quote = char;
      let value = '';
      index += 1;
      while (index < script.length && script[index] !== quote) {
        if (script[index] === '\\') {
          index += 1;
          value += script[index] ?? '';
        } else {
          value += script[index];
        }
        index += 1;
      }
      index += 1;
      tokens.push({ type: 'string', value });
      continue;
    }
    if (/[A-Za-z_]/.test(char)) {
      const match = /^[A-Za-z_][A-Za-z0-9_]*/.exec(script.slice(index));
      if (!match) throw new Error('invalid identifier');
      tokens.push({ type: 'name', value: match[0] });
      index += match[0].length;
      continue;
    }
    if (/[0-9]/.test(char)) {
      const match = /^[0-9]+(?:\.[0-9]+)?/.exec(script.slice(index));
      if (!match) throw new Error('invalid number');
      tokens.push({ type: 'number', value: match[0] });
      index += match[0].length;
      continue;
    }
    const two = script.slice(index, index + 2);
    if (['..', '==', '~=', '<=', '>='].includes(two)) {
      tokens.push({ type: 'symbol', value: two });
      index += 2;
      continue;
    }
    tokens.push({ type: 'symbol', value: char });
    index += 1;
  }
  tokens.push({ type: 'eof', value: '' });
  return tokens;
}

class Parser {
  private index = 0;

  constructor(private readonly tokens: Token[]) {}

  parse(): Stmt[] {
    const body: Stmt[] = [];
    while (!this.at('eof')) body.push(this.statement());
    return body;
  }

  private peek(offset = 1): Token {
    return this.tokens[this.index + offset - 1] ?? this.tokens[this.tokens.length - 1];
  }

  private at(type: Token['type'], value?: string): boolean {
    const token = this.peek();
    return token.type === type && (value === undefined || token.value === value);
  }

  private match(type: Token['type'], value?: string): Token | null {
    if (!this.at(type, value)) return null;
    const token = this.tokens[this.index];
    this.index += 1;
    return token;
  }

  private expect(type: Token['type'], value?: string): Token {
    const token = this.match(type, value);
    if (!token) {
      const found = this.peek();
      throw new Error(`expected ${value ?? type}, found ${found.type} ${found.value}`);
    }
    return token;
  }

  private statement(): Stmt {
    if (this.match('name', 'local')) {
      const names = [this.expect('name').value];
      while (this.match('symbol', ',')) names.push(this.expect('name').value);
      this.expect('symbol', '=');
      return { kind: 'local', names, values: this.exprList() };
    }
    if (this.match('name', 'if')) return this.ifStatement();
    if (this.match('name', 'while')) {
      const condition = this.expression();
      this.expect('name', 'do');
      const body = this.block();
      this.expect('name', 'end');
      return { kind: 'while', condition, body };
    }
    if (this.match('name', 'for')) {
      const names = [this.expect('name').value];
      while (this.match('symbol', ',')) names.push(this.expect('name').value);
      this.expect('name', 'in');
      const values = this.exprList();
      this.expect('name', 'do');
      const body = this.block();
      this.expect('name', 'end');
      return { kind: 'for', names, values, body };
    }
    if (this.match('name', 'return')) {
      const values = this.at('name', 'end') || this.at('eof') ? [] : this.exprList();
      return { kind: 'return', values };
    }
    if (this.at('name') && this.peek(2).type === 'symbol' && this.peek(2).value === '=') {
      const name = this.expect('name').value;
      this.expect('symbol', '=');
      return { kind: 'assign', name, values: this.exprList() };
    }
    return { kind: 'expr', expression: this.expression() };
  }

  private ifStatement(): Stmt {
    const branches: { condition: Expr; body: Stmt[] }[] = [];
    const condition = this.expression();
    this.expect('name', 'then');
    branches.push({ condition, body: this.block() });
    while (this.match('name', 'elseif')) {
      const nextCondition = this.expression();
      this.expect('name', 'then');
      branches.push({ condition: nextCondition, body: this.block() });
    }
    const otherwise = this.match('name', 'else') ? this.block() : [];
    this.expect('name', 'end');
    return { kind: 'if', branches, otherwise };
  }

  private block(): Stmt[] {
    const body: Stmt[] = [];
    while (
      !this.at('eof') &&
      !this.at('name', 'end') &&
      !this.at('name', 'else') &&
      !this.at('name', 'elseif')
    ) {
      body.push(this.statement());
    }
    return body;
  }

  private exprList(): Expr[] {
    const expressions = [this.expression()];
    while (this.match('symbol', ',')) expressions.push(this.expression());
    return expressions;
  }

  private expression(): Expr {
    return this.orExpression();
  }

  private binary(next: () => Expr, operators: string[]): Expr {
    let left = next();
    while (this.at('symbol') && operators.includes(this.peek().value)) {
      const op = this.expect('symbol').value;
      left = { kind: 'binary', op, left, right: next() };
    }
    return left;
  }

  private orExpression(): Expr {
    let left = this.andExpression();
    while (this.match('name', 'or')) {
      left = { kind: 'binary', op: 'or', left, right: this.andExpression() };
    }
    return left;
  }

  private andExpression(): Expr {
    let left = this.compareExpression();
    while (this.match('name', 'and')) {
      left = { kind: 'binary', op: 'and', left, right: this.compareExpression() };
    }
    return left;
  }

  private compareExpression(): Expr {
    return this.binary(() => this.concatExpression(), ['==', '~=', '<', '>', '<=', '>=']);
  }

  private concatExpression(): Expr {
    let left = this.additiveExpression();
    while (this.match('symbol', '..')) {
      left = { kind: 'binary', op: '..', left, right: this.additiveExpression() };
    }
    return left;
  }

  private additiveExpression(): Expr {
    return this.binary(() => this.multiplicativeExpression(), ['+', '-']);
  }

  private multiplicativeExpression(): Expr {
    return this.binary(() => this.unaryExpression(), ['*', '/']);
  }

  private unaryExpression(): Expr {
    if (this.match('symbol', '-')) {
      return { kind: 'unary', op: '-', operand: this.unaryExpression() };
    }
    if (this.match('symbol', '#')) {
      return { kind: 'unary', op: '#', operand: this.unaryExpression() };
    }
    if (this.match('name', 'not')) {
      return { kind: 'unary', op: 'not', operand: this.unaryExpression() };
    }
    return this.primary();
  }

  private primary(): Expr {
    if (this.match('symbol', '(')) {
      const expression = this.expression();
      this.expect('symbol', ')');
      return expression;
    }
    if (this.match('symbol', '{')) {
      const items: Expr[] = [];
      if (!this.at('symbol', '}')) items.push(...this.exprList());
      this.expect('symbol', '}');
      return { kind: 'call', callee: { kind: 'name', name: 'table' }, args: items };
    }
    const string = this.match('string');
    if (string) return { kind: 'literal', value: string.value };
    const number = this.match('number');
    if (number) return { kind: 'literal', value: Number(number.value) };
    if (this.match('name', 'true')) return { kind: 'literal', value: true };
    if (this.match('name', 'false')) return { kind: 'literal', value: false };
    if (this.match('name', 'nil')) return { kind: 'literal', value: null };
    const name = this.match('name');
    let expression: Expr = name
      ? { kind: 'name', name: name.value }
      : (() => {
          throw new Error(`unexpected token ${this.peek().value}`);
        })();
    for (;;) {
      if (this.match('symbol', '.')) {
        expression = { kind: 'member', target: expression, name: this.expect('name').value };
      } else if (this.match('symbol', '[')) {
        const index = this.expression();
        this.expect('symbol', ']');
        expression = { kind: 'index', target: expression, index };
      } else if (this.match('symbol', '(')) {
        const args: Expr[] = [];
        if (!this.at('symbol', ')')) args.push(...this.exprList());
        this.expect('symbol', ')');
        expression = { kind: 'call', callee: expression, args };
      } else {
        return expression;
      }
    }
  }
}

function single(value: LuaValue | LuaMulti): LuaValue {
  return value instanceof LuaMulti ? (value.values[0] ?? null) : value;
}

function luaTruthy(value: LuaValue): boolean {
  return value !== null && value !== false;
}

function luaToString(value: LuaValue): string {
  if (value === null) return 'nil';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    return String(value);
  }
  if (typeof value === 'string') return value;
  if (value instanceof LuaTable) return value.items.map(luaToString).join('\t');
  return '';
}

function luaToNumber(value: LuaValue): number | null {
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
  }
  return null;
}

function luaPatternToRegExp(pattern: string): RegExp {
  const translated = pattern
    .replace(/%a/g, '[A-Za-z]')
    .replace(/%d/g, '\\d')
    .replace(/%s/g, '\\s')
    .replace(/%w/g, '[A-Za-z0-9_]')
    .replace(/%%/g, '%');
  return new RegExp(translated);
}

function evalUnary(op: string, value: LuaValue): LuaValue {
  if (op === 'not') return !luaTruthy(value);
  if (op === '#') {
    if (value instanceof LuaTable) return value.items.length;
    if (typeof value === 'string') return value.length;
  }
  if (op === '-') {
    const number = luaToNumber(value);
    return number === null ? null : -number;
  }
  return null;
}

function evalBinary(op: string, left: LuaValue, right: LuaValue): LuaValue {
  if (op === 'and') return luaTruthy(left) ? right : left;
  if (op === 'or') return luaTruthy(left) ? left : right;
  if (op === '==') return left === right;
  if (op === '~=') return left !== right;
  if (op === '..') return luaToString(left) + luaToString(right);
  if (op === '<' || op === '>' || op === '<=' || op === '>=') {
    if (typeof left === 'string' && typeof right === 'string') {
      if (op === '<') return left < right;
      if (op === '>') return left > right;
      if (op === '<=') return left <= right;
      return left >= right;
    }
    const a = luaToNumber(left);
    const b = luaToNumber(right);
    if (a === null || b === null) return false;
    if (op === '<') return a < b;
    if (op === '>') return a > b;
    if (op === '<=') return a <= b;
    return a >= b;
  }
  const a = luaToNumber(left);
  const b = luaToNumber(right);
  if (a === null || b === null) return null;
  if (op === '+') return a + b;
  if (op === '-') return a - b;
  if (op === '*') return a * b;
  if (op === '/') return a / b;
  return null;
}

const builtins: Record<string, LuaNative> = {
  tonumber: value => luaToNumber(single(value)),
  tostring: value => luaToString(single(value)),
  ipairs: value => new LuaIterator(single(value) as LuaTable),
  table: (...values) => new LuaTable(values.map(single)),
};

const mathLibrary = new LuaLibrary({
  floor: value => Math.floor(luaToNumber(single(value)) ?? 0),
  min: (...values) => Math.min(...values.map(value => luaToNumber(single(value)) ?? 0)),
});

const stringLibrary = new LuaLibrary({
  match: (...args) => {
    const text = luaToString(single(args[0] ?? null));
    const pattern = luaToString(single(args[1] ?? null));
    const match = luaPatternToRegExp(pattern).exec(text);
    if (!match) return null;
    return match.length > 1 ? new LuaMulti(match.slice(1)) : match[0];
  },
  format: (...args) => {
    const pattern = luaToString(single(args[0] ?? null));
    let argumentIndex = 1;
    return pattern.replace(/%[0-9.]*[a-z%]/g, specifier => {
      if (specifier === '%%') return '%';
      const value = args[argumentIndex++];
      if (specifier.endsWith('f')) {
        const number = luaToNumber(single(value ?? null)) ?? 0;
        const decimals = /\.(\d+)f/.exec(specifier)?.[1];
        return number.toFixed(decimals ? Number(decimals) : 0);
      }
      return luaToString(single(value ?? null));
    });
  },
});

type FakeEntry =
  | { kind: 'zset'; members: Map<string, number>; expireAt: number | null }
  | { kind: 'string'; value: string; expireAt: number | null };

function parseBound(value: string, fallback: number): number {
  if (value === '-inf') return -Infinity;
  if (value === 'inf' || value === '+inf') return Infinity;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function createFakeRedis(options: { now?: number } = {}) {
  let nowMs = options.now ?? 1_800_000_000_000;
  const entries = new Map<string, FakeEntry>();
  const scriptCache = new Map<string, Stmt[]>();

  const expire = (key: string) => {
    const entry = entries.get(key);
    if (entry?.expireAt !== null && entry?.expireAt !== undefined && nowMs >= entry.expireAt) {
      entries.delete(key);
    }
  };

  const zset = (key: string, create = true): Map<string, number> => {
    expire(key);
    let entry = entries.get(key);
    if (!entry) {
      if (!create) return new Map();
      entry = { kind: 'zset', members: new Map(), expireAt: null };
      entries.set(key, entry);
    }
    if (entry.kind !== 'zset') throw new Error(`wrong type for ${key}`);
    return entry.members;
  };

  const sorted = (key: string, reverse: boolean): [string, number][] => {
    const members = [...zset(key, false).entries()];
    members.sort(([aMember, aScore], [bMember, bScore]) => {
      if (aScore !== bScore) return reverse ? bScore - aScore : aScore - bScore;
      return reverse ? bMember.localeCompare(aMember) : aMember.localeCompare(bMember);
    });
    return members;
  };

  const slice = <T>(items: T[], start: number, stop: number): T[] => {
    const normalizedStart = start < 0 ? Math.max(0, items.length + start) : start;
    const normalizedStop = stop < 0 ? items.length + stop : Math.min(items.length - 1, stop);
    if (normalizedStart > normalizedStop || normalizedStart >= items.length) return [];
    return items.slice(normalizedStart, normalizedStop + 1);
  };

  const command = (name: string, args: string[]): LuaValue => {
    switch (name) {
      case 'TIME':
        return new LuaTable([String(Math.floor(nowMs / 1000)), String((nowMs % 1000) * 1000)]);
      case 'ZREMRANGEBYSCORE': {
        const [key, minimum, maximum] = args;
        const min = parseBound(minimum, -Infinity);
        const max = parseBound(maximum, Infinity);
        const members = zset(key, false);
        let removed = 0;
        for (const [member, score] of members) {
          if (score >= min && score <= max) {
            members.delete(member);
            removed += 1;
          }
        }
        return removed;
      }
      case 'ZRANGE':
      case 'ZREVRANGE': {
        const reverse = name === 'ZREVRANGE';
        const [key] = args;
        const withScores = args[3] === 'WITHSCORES';
        const items = slice(sorted(key, reverse), Number(args[1]), Number(args[2]));
        return new LuaTable(
          items.flatMap(([member, score]) => (withScores ? [member, String(score)] : [member]))
        );
      }
      case 'ZCARD':
        return zset(args[0], false).size;
      case 'ZADD': {
        const members = zset(args[0]);
        const member = args[2];
        const existed = members.has(member);
        members.set(member, Number(args[1]));
        return existed ? 0 : 1;
      }
      case 'ZSCORE': {
        const score = zset(args[0], false).get(args[1]);
        return score === undefined ? null : String(score);
      }
      case 'ZREM': {
        const members = zset(args[0], false);
        return members.delete(args[1]) ? 1 : 0;
      }
      case 'DEL': {
        let removed = 0;
        for (const key of args) {
          expire(key);
          if (entries.delete(key)) removed += 1;
        }
        return removed;
      }
      case 'GET': {
        expire(args[0]);
        const entry = entries.get(args[0]);
        if (!entry) return null;
        if (entry.kind !== 'string') throw new Error(`wrong type for ${args[0]}`);
        return entry.value;
      }
      case 'SET': {
        expire(args[0]);
        entries.set(args[0], { kind: 'string', value: args[1], expireAt: null });
        return 'OK';
      }
      case 'PEXPIREAT': {
        expire(args[0]);
        const entry = entries.get(args[0]);
        if (!entry) return 0;
        entry.expireAt = Number(args[1]);
        return 1;
      }
      default:
        throw new Error(`unsupported Redis command ${name}`);
    }
  };

  const redisLibrary = new LuaLibrary({
    call: (...rawArgs) => {
      const args = rawArgs.map(value => luaToString(single(value)));
      return command(args[0] ?? '', args.slice(1));
    },
  });

  const evalScript = (script: string, keys: string[], args: string[]): LuaValue => {
    let statements = scriptCache.get(script);
    if (!statements) {
      statements = new Parser(tokenize(script)).parse();
      scriptCache.set(script, statements);
    }
    const env: Record<string, LuaValue> = {
      ...builtins,
      KEYS: new LuaTable(keys),
      ARGV: new LuaTable(args),
      redis: redisLibrary,
      math: mathLibrary,
      string: stringLibrary,
    };

    const evalExpr = (expression: Expr): LuaValue | LuaMulti => {
      switch (expression.kind) {
        case 'literal':
          return expression.value;
        case 'name':
          return env[expression.name] ?? null;
        case 'index': {
          const target = single(evalExpr(expression.target));
          const index = luaToNumber(single(evalExpr(expression.index))) ?? 0;
          if (target instanceof LuaTable) return target.items[index - 1] ?? null;
          return null;
        }
        case 'member': {
          const target = single(evalExpr(expression.target));
          if (target instanceof LuaLibrary) return target.members[expression.name] ?? null;
          return null;
        }
        case 'call': {
          const callee = single(evalExpr(expression.callee));
          const args = expression.args.map(arg => single(evalExpr(arg)));
          if (typeof callee !== 'function') throw new Error('attempt to call a non-function');
          return callee(...args);
        }
        case 'unary':
          return evalUnary(expression.op, single(evalExpr(expression.operand)));
        case 'binary': {
          if (expression.op === 'and') {
            const left = single(evalExpr(expression.left));
            return luaTruthy(left) ? single(evalExpr(expression.right)) : left;
          }
          if (expression.op === 'or') {
            const left = single(evalExpr(expression.left));
            return luaTruthy(left) ? left : single(evalExpr(expression.right));
          }
          return evalBinary(
            expression.op,
            single(evalExpr(expression.left)),
            single(evalExpr(expression.right))
          );
        }
      }
    };

    const valuesOf = (expressions: Expr[]): LuaValue[] => {
      const values: LuaValue[] = [];
      expressions.forEach((expression, index) => {
        const value = evalExpr(expression);
        if (index === expressions.length - 1 && value instanceof LuaMulti) {
          values.push(...value.values);
        } else {
          values.push(single(value));
        }
      });
      return values;
    };

    const execBlock = (body: Stmt[]): ReturnSignal | null => {
      for (const statement of body) {
        switch (statement.kind) {
          case 'local':
          case 'assign': {
            const values = valuesOf(statement.values);
            const names = statement.kind === 'local' ? statement.names : [statement.name];
            names.forEach((name, index) => {
              env[name] = values[index] ?? null;
            });
            break;
          }
          case 'if': {
            let executed = false;
            for (const branch of statement.branches) {
              if (luaTruthy(single(evalExpr(branch.condition)))) {
                const result = execBlock(branch.body);
                if (result) return result;
                executed = true;
                break;
              }
            }
            if (!executed) {
              const result = execBlock(statement.otherwise);
              if (result) return result;
            }
            break;
          }
          case 'while':
            while (luaTruthy(single(evalExpr(statement.condition)))) {
              const result = execBlock(statement.body);
              if (result) return result;
            }
            break;
          case 'for': {
            const iterableExpression: Expr = statement.values[0] ?? {
              kind: 'literal',
              value: null,
            };
            const iterable = single(evalExpr(iterableExpression));
            if (!(iterable instanceof LuaIterator)) throw new Error('unsupported for iterator');
            for (let itemIndex = 0; itemIndex < iterable.table.items.length; itemIndex += 1) {
              env[statement.names[0]] = itemIndex + 1;
              env[statement.names[1] ?? '_'] = iterable.table.items[itemIndex] ?? null;
              const result = execBlock(statement.body);
              if (result) return result;
            }
            break;
          }
          case 'return':
            return new ReturnSignal(valuesOf(statement.values));
          case 'expr':
            evalExpr(statement.expression);
            break;
        }
      }
      return null;
    };

    const result = execBlock(statements);
    if (!result) return null;
    if (result.values.length === 0) return null;
    if (result.values.length === 1) return result.values[0] ?? null;
    return new LuaTable(result.values);
  };

  const allKeys = (): string[] => [...entries.keys()];

  const client = {
    async eval(
      script: string,
      keys: readonly (string | number)[],
      args: readonly (string | number)[]
    ): Promise<unknown> {
      const result = evalScript(script, keys.map(String), args.map(String));
      if (result instanceof LuaTable) return result.items;
      return result;
    },
    async del(...keys: string[]): Promise<number> {
      return command('DEL', keys) as number;
    },
  };

  return {
    client,
    advance(ms: number) {
      nowMs += ms;
    },
    nowMs: () => nowMs,
    allKeys,
    value(key: string): unknown {
      expire(key);
      const entry = entries.get(key);
      if (!entry) return undefined;
      if (entry.kind === 'string') return entry.value;
      return Object.fromEntries(sorted(key, false));
    },
  };
}
