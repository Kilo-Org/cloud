import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkWorkerRouting, normalizeHost } from './ci/check-worker-routing.mjs';
import { effectiveRoutes } from './deploy-bundle.mjs';
import { jsoncToJson } from './jsonc.mjs';
const repoRoot = fileURLToPath(new URL('../', import.meta.url));
function failure(files) {
  const root = mkdtempSync(join(tmpdir(), 'worker-hosts-'));
  try {
    for (const [name, config] of Object.entries(files)) {
      const path = join(root, 'services', name, 'wrangler.jsonc');
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify(config));
    }
    try {
      checkWorkerRouting(root);
      return '';
    } catch (error) {
      return error.message;
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
function collision(files) {
  const message = failure(files);
  assert.ok(message, 'expected a host collision');
  return message;
}
test('current service configs have no overlapping hosts', () => {
  assert.doesNotThrow(() => checkWorkerRouting(repoRoot));
});
test('routes and custom domains collide across different Workers', () => {
  const message = collision({
    a: { name: 'a', routes: [{ pattern: 'same.example.test', custom_domain: true }] },
    b: { name: 'b', routes: [{ pattern: 'same.example.test/*', zone_name: 'example.test' }] },
  });
  assert.match(message, /Worker a \(services\/a\/wrangler\.jsonc\)/);
  assert.match(message, /Worker b \(services\/b\/wrangler\.jsonc\)/);
  assert.ok(message.includes('same.example.test'));
});
test('wildcard hosts overlap concrete subdomains', () => {
  const message = collision({
    a: { name: 'a', routes: [{ pattern: '*.example.test/*', zone_name: 'example.test' }] },
    b: { name: 'b', routes: [{ pattern: 'api.example.test/*', zone_name: 'example.test' }] },
  });
  assert.match(message, /Worker a .* Worker b/);
  assert.match(message, /\*\.example\.test and api\.example\.test/);
});
test('host case and trailing dots are normalized before comparison', () => {
  for (const pattern of ['Example.Test', 'example.test.']) {
    const message = collision({
      a: { name: 'a', routes: [{ pattern, custom_domain: true }] },
      b: { name: 'b', routes: [{ pattern: 'example.test', custom_domain: true }] },
    });
    assert.ok(message.includes('example.test'), message);
  }
});
test('a non-ASCII host is refused with a punycode instruction', () => {
  const message = failure({
    a: { name: 'a', routes: [{ pattern: 'münich.example.test', custom_domain: true }] },
  });
  assert.match(message, /Worker a \(services\/a\/wrangler\.jsonc\)/);
  assert.ok(message.includes('münich.example.test'));
  assert.match(message, /punycode/i);
});
test('two environments of the same Worker cannot claim the same production host', () => {
  const message = collision({
    sts: {
      name: 'sts',
      routes: [{ pattern: 'sts.example.test', custom_domain: true }],
      env: { local: {} },
    },
  });
  assert.match(message, /Worker sts \(services\/sts\/wrangler\.jsonc\)/);
  assert.match(message, /Worker sts-local \(services\/sts\/wrangler\.jsonc\)/);
  assert.ok(message.includes('sts.example.test'));
});
test('an environment named production counts as its own Worker only with its own name', () => {
  const routes = [{ pattern: 'api.example.test', custom_domain: true }];
  const files = name => ({ a: { name: 'a', routes, env: { production: { name, routes } } } });
  assert.match(collision(files('a-live')), /Worker a .* Worker a-live/);
  assert.equal(failure(files('a')), '');
});
let unstableReadConfig;
try {
  const require = createRequire(join(repoRoot, 'services/usage-ingest/package.json'));
  unstableReadConfig = require('wrangler').unstable_readConfig;
} catch (error) {
  if (!['MODULE_NOT_FOUND', 'ERR_MODULE_NOT_FOUND'].includes(error.code)) throw error;
  unstableReadConfig = undefined;
}
test('effective hosts match Wrangler parser once', { skip: !unstableReadConfig }, () => {
  const claims = checkWorkerRouting(repoRoot);
  const actual = claims.map(c => `${c.file}|${c.worker}|${c.host}`).sort();
  const files = [...new Set(claims.map(c => c.file))].sort();
  const rendered = [];
  for (const file of files) {
    const config = JSON.parse(jsoncToJson(readFileSync(join(repoRoot, file), 'utf8')));
    for (const environment of [undefined, ...Object.keys(config.env ?? {}).sort()]) {
      const parsed = unstableReadConfig(
        { config: join(repoRoot, file), env: environment },
        { hideWarnings: true }
      );
      assert.equal(parsed.targetEnvironment, environment);
      for (const entry of effectiveRoutes(parsed)) {
        const pattern = typeof entry === 'string' ? entry : entry.pattern;
        const host = normalizeHost(pattern);
        if (host) {
          rendered.push(`${file}|${parsed.name}|${host}`);
        }
      }
    }
  }
  assert.deepEqual(rendered.sort(), actual);
});
