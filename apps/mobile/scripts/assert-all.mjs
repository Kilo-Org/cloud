import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptsDir = dirname(fileURLToPath(import.meta.url));
const mobileDir = join(scriptsDir, '..');

const CHECKS = [
  ['colors', 'assert-theme-colors.mjs'],
  ['names', 'assert-language-search-names.mjs'],
  ['resolution', 'assert-react-native-resolution.mjs'],
  ['config', 'assert-expo-config.mjs'],
];

const results = await Promise.all(
  CHECKS.map(
    ([name, file]) =>
      new Promise(resolve => {
        const child = spawn(process.execPath, [join(scriptsDir, file)], {
          cwd: mobileDir,
          stdio: 'inherit',
        });
        child.on('error', error => {
          console.error(`assert:${name} failed to start: ${error.message}`);
          resolve(false);
        });
        child.on('close', (code, signal) => {
          if (code === 0 && signal === null) {
            resolve(true);
            return;
          }
          const detail = signal !== null ? `signal ${signal}` : `exit ${code ?? 'unknown'}`;
          console.error(`assert:${name} failed (${detail})`);
          resolve(false);
        });
      })
  )
);

if (results.some(passed => !passed)) {
  process.exit(1);
}
