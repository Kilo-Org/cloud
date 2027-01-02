const ERROR_NAME = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/;
const SQLSTATE = /^[0-9A-Z]{5}$/;
const CAUSE_DEPTH = 3;

// Every read below is guarded: an unreadable getter or proxy must not escape.
export function readProperty(value: object, key: string): unknown {
  try {
    return Reflect.get(value, key);
  } catch {
    return undefined;
  }
}

function hasOwnProperty(value: object, key: string): boolean {
  try {
    return Object.hasOwn(value, key);
  } catch {
    return false;
  }
}

function readOwnProperty(value: object, key: string): unknown {
  return hasOwnProperty(value, key) ? readProperty(value, key) : undefined;
}

function asObject(value: unknown): object | undefined {
  return typeof value === 'object' && value !== null ? value : undefined;
}

export function boundedName(value: unknown): string | undefined {
  return typeof value === 'string' && ERROR_NAME.test(value) ? value : undefined;
}

export function ownName(value: object): string | undefined {
  return boundedName(readOwnProperty(value, 'name'));
}

export function constructorName(value: object): string | undefined {
  const constructor = readProperty(value, 'constructor');
  if (typeof constructor !== 'function') return undefined;
  return boundedName(readProperty(constructor, 'name'));
}

/**
 * An own `name` survives minification as a literal; `constructor.name` covers
 * the standard and unminified classes.
 */
export function errorClassName(value: object): string | undefined {
  const name = ownName(value);
  const constructor = constructorName(value);
  // `pg-protocol` sets `name` to the wire message type, so Pg's error carries the
  // lowercase label `error` and not a class name. Read the constructor only when
  // that Pg provenance is present; every other own name stays authoritative.
  if (name === 'error' && constructor === 'DatabaseError') return constructor;
  return name ?? constructor;
}

export function isPgDatabaseError(value: object): boolean {
  return constructorName(value) === 'DatabaseError' || ownName(value) === 'DatabaseError';
}

export function causeChain(exception: unknown): object[] {
  const chain: object[] = [];
  const seen = new Set<object>();
  let current: unknown = exception;
  while (chain.length <= CAUSE_DEPTH) {
    const value = asObject(current);
    if (!value || seen.has(value)) break;
    seen.add(value);
    chain.push(value);
    current = readProperty(value, 'cause');
  }
  return chain;
}

export function sqlStateFromError(value: object): string | undefined {
  if (!isPgDatabaseError(value)) return undefined;
  const code = readOwnProperty(value, 'code');
  return typeof code === 'string' && SQLSTATE.test(code) ? code : undefined;
}
