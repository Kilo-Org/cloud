import { config as loadEnv } from 'dotenv';

const E2E_ENV_FILES: ReadonlyArray<readonly [path: string, override: boolean]> = [
  ['.env', false],
  ['.env.test', true],
  ['.env.test.local', true],
];

export function loadE2eEnv(): Record<string, string> {
  const keys = new Set<string>();

  for (const [path, override] of E2E_ENV_FILES) {
    const result = loadEnv({ path, override });
    for (const key of Object.keys(result.parsed ?? {})) {
      keys.add(key);
    }
  }

  return Object.fromEntries(
    [...keys].flatMap(key => {
      const value = process.env[key];
      return value === undefined ? [] : [[key, value]];
    })
  );
}
