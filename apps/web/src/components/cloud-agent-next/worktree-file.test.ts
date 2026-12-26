import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';

it('passes the saved-file ESM parser, state, and Markdown regressions', () => {
  const result = spawnSync(
    process.execPath,
    ['--conditions=import', '--import', 'tsx', '--test', join(__dirname, 'worktree-file.test.mts')],
    { timeout: 25_000, stdio: 'ignore' }
  );
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(0);
}, 30_000);

it('passes the saved-file diff style preference regressions', () => {
  const result = spawnSync(
    process.execPath,
    [
      '--conditions=import',
      '--import',
      'tsx',
      '--test',
      join(__dirname, 'worktree-diff-style.test.mts'),
    ],
    { timeout: 25_000, stdio: 'ignore' }
  );
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(0);
}, 30_000);

it('returns from server-side localStorage setters after warning without touching browser globals', async () => {
  const globals = globalThis as Record<string, unknown>;
  const hadWindow = 'window' in globals;
  const originalWindow = globals.window;
  const originalWarn = console.warn;
  const warnings: unknown[][] = [];
  console.warn = (...args: unknown[]) => {
    warnings.push(args);
  };

  let setValue: ((value: string) => void) | undefined;
  let removeValue: (() => void) | undefined;
  try {
    Reflect.deleteProperty(globals, 'window');
    const { useLocalStorage } = await import('../../hooks/useLocalStorage/useLocalStorage');

    function ServerProbe() {
      const [, setStored, removeStored] = useLocalStorage('server-key', 'initial', {
        initializeWithValue: false,
      });
      setValue = setStored as (value: string) => void;
      removeValue = removeStored;
      return null;
    }

    renderToString(createElement(ServerProbe));
    expect(() => setValue?.('updated')).not.toThrow();
    expect(() => removeValue?.()).not.toThrow();
    expect(warnings).toEqual([
      ['Tried setting localStorage key "server-key" even though environment is not a client'],
      ['Tried removing localStorage key "server-key" even though environment is not a client'],
    ]);
  } finally {
    console.warn = originalWarn;
    if (hadWindow) globals.window = originalWindow;
  }
});
