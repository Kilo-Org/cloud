type TestFunction = (name: string, fn: () => void | Promise<void>) => unknown;

export const test: TestFunction = (name, fn) => {
  const globalTest = (globalThis as { test?: TestFunction }).test;
  if (!globalTest) {
    throw new Error('Jest test global is unavailable');
  }
  return globalTest(name, fn);
};

export default test;
