type TestFunction = (name: string, fn: () => void | Promise<void>) => unknown;

export const test: TestFunction = (name, fn) => {
  const globalTest = (globalThis as { test?: TestFunction }).test;
  if (!globalTest) {
    throw new Error('Jest test global is unavailable');
  }
  return globalTest(name, fn);
};

export const it = test;

export const describe: TestFunction = (name, fn) => {
  const globalDescribe = (globalThis as { describe?: TestFunction }).describe;
  if (!globalDescribe) {
    throw new Error('Jest describe global is unavailable');
  }
  return globalDescribe(name, fn);
};

export default test;
