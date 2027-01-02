import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';

const scriptPath = fileURLToPath(
  new URL('./update-default-slash-commands.mjs', import.meta.url).href
);

test('removes temporary directories when the kilo server fails', t => {
  const root = mkdtempSync(join(tmpdir(), 'update-default-slash-commands-test-'));
  t.onTestFinished(() => rmSync(root, { recursive: true, force: true }));

  const fakeKilo = join(root, 'kilo');
  writeFileSync(
    fakeKilo,
    `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "0.0.0-test"
  exit 0
fi
echo "serve failed" >&2
exit 1
`
  );
  chmodSync(fakeKilo, 0o755);

  const result = spawnSync(process.execPath, [scriptPath], {
    env: {
      ...process.env,
      TMPDIR: root,
      KILO_BIN_PATH: fakeKilo,
    },
    encoding: 'utf8',
  });

  expect(result.status).not.toBe(0);
  const leaked = readdirSync(root).filter(
    name => name.startsWith('kilo-home-') || name.startsWith('kilo-cmd-')
  );
  expect(leaked).toEqual([]);
});
