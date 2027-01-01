import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';

import { readWranglerPort, stripJsonComments } from './wrangler-port.mjs';

function withTempDir(run: (dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kilo-wrangler-port-'));
  try {
    run(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('reads dev.port from a Wrangler JSONC config', () => {
  withTempDir(dir => {
    fs.writeFileSync(
      path.join(dir, 'wrangler.jsonc'),
      `{
        // line comment
        "name": "worker",
        /* block comment */
        "flags": ["nodejs_compat",],
        "vars": {
          "url": "https://example.test/a//b/*not-a-comment*/",
          "quote": "escaped \\"// still a string\\"",
          "text": "foo, }",
        },
        "dev": {
          "port": 8794, // trailing comma after the value
        },
      }`
    );

    assert.equal(readWranglerPort(dir), 8794);
  });
});

test('reads dev.port from a custom config file name', () => {
  withTempDir(dir => {
    fs.writeFileSync(
      path.join(dir, 'wrangler.dev.jsonc'),
      '{ "dev": { "port": 8800, "local_protocol": "http", }, }'
    );

    assert.equal(readWranglerPort(dir, 'wrangler.dev.jsonc'), 8800);
  });
});

test('reports a missing Wrangler config', () => {
  withTempDir(dir => {
    assert.throws(() => readWranglerPort(dir), {
      message: `No wrangler.jsonc found in ${dir}`,
    });
    assert.throws(() => readWranglerPort(dir, 'wrangler.dev.jsonc'), {
      message: `No wrangler.dev.jsonc found in ${dir}`,
    });
  });
});

test('reports a missing or non-numeric dev.port', () => {
  withTempDir(dir => {
    const configPath = path.join(dir, 'wrangler.jsonc');
    fs.writeFileSync(configPath, '{ "dev": {} }');
    assert.throws(() => readWranglerPort(dir), {
      message: `No dev.port in ${configPath}`,
    });

    fs.writeFileSync(configPath, '{ "dev": { "port": "8794" } }');
    assert.throws(() => readWranglerPort(dir), {
      message: `No dev.port in ${configPath}`,
    });
  });
});

test('rejects malformed JSONC instead of returning a partial config', () => {
  withTempDir(dir => {
    fs.writeFileSync(path.join(dir, 'wrangler.jsonc'), '{ "dev": { "port": 8794 /* }');
    assert.throws(() => readWranglerPort(dir), /unterminated block comment/);
  });
});

test('stripJsonComments remains available for JSONC parsing', () => {
  const parsed = JSON.parse(
    stripJsonComments('{ "dev": { "port": 8821, }, "list": [1, 2,], // trailing\n }')
  );
  assert.deepEqual(parsed, { dev: { port: 8821 }, list: [1, 2] });
});
