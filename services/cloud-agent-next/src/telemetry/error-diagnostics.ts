const SQLSTATE = /^[0-9A-Z]{5}$/;
const ERROR_NAME = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/;
const CAUSE_DEPTH = 5;

function readProperty(value: object, key: string): unknown {
  try {
    return Reflect.get(value, key);
  } catch {
    return undefined;
  }
}

function readOwnProperty(value: object, key: string): unknown {
  try {
    return Object.hasOwn(value, key) ? Reflect.get(value, key) : undefined;
  } catch {
    return undefined;
  }
}

function boundedName(value: unknown): string | undefined {
  return typeof value === 'string' && ERROR_NAME.test(value) ? value : undefined;
}

function ownErrorName(value: object): string | undefined {
  return boundedName(readOwnProperty(value, 'name'));
}

function errorConstructorName(value: object): string | undefined {
  const constructor = readProperty(value, 'constructor');
  if (typeof constructor !== 'function') return undefined;
  return boundedName(readProperty(constructor, 'name'));
}

function errorClassName(value: object): string | undefined {
  const ownName = ownErrorName(value);
  const constructorName = errorConstructorName(value);
  if (ownName === 'error' && constructorName === 'DatabaseError') return constructorName;
  if (ownName === undefined || ownName === 'Error') return constructorName ?? ownName;
  return ownName;
}

function isPgDatabaseError(value: object): boolean {
  return errorConstructorName(value) === 'DatabaseError' || ownErrorName(value) === 'DatabaseError';
}

export function errorDetails(error: unknown): { errorName: string; sqlState?: string } {
  let errorName: string | undefined;
  let sqlState: string | undefined;
  let current = error;
  for (
    let depth = 0;
    depth < CAUSE_DEPTH && current !== null && typeof current === 'object';
    depth++
  ) {
    if (errorName === undefined) {
      errorName = errorClassName(current);
    }
    if (sqlState === undefined && isPgDatabaseError(current)) {
      const code = readOwnProperty(current, 'code');
      if (typeof code === 'string' && SQLSTATE.test(code)) {
        sqlState = code;
      }
    }
    current = readProperty(current, 'cause');
  }
  const resolvedName = errorName ?? 'Error';
  return sqlState ? { errorName: resolvedName, sqlState } : { errorName: resolvedName };
}
