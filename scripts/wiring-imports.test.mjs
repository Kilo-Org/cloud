import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import test from 'node:test';
import { parseSync } from 'oxc-parser';
import { workspaceDirs } from './affected-workspaces.mjs';
import { wiringSuites } from './ci-wiring-suites.mjs';

const root = process.cwd();
const rootManifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const rootDeps = new Set([
  ...Object.keys(rootManifest.dependencies ?? {}),
  ...Object.keys(rootManifest.devDependencies ?? {}),
]);
const builtins = new Set(builtinModules);
const manifests = new Map(
  workspaceDirs(root).map(dir => {
    const manifest = JSON.parse(readFileSync(join(root, dir, 'package.json'), 'utf8'));
    return [manifest.name, { dir, manifest }];
  })
);
const utsManifest = manifests.get('cloudflare-uts')?.manifest ?? {
  dependencies: {},
  devDependencies: {},
};
const utsDeps = new Set([
  ...Object.keys(utsManifest.dependencies ?? {}),
  ...Object.keys(utsManifest.devDependencies ?? {}),
]);

function utsClosure() {
  const names = new Set(['cloudflare-uts']);
  const queue = ['cloudflare-uts'];
  while (queue.length > 0) {
    const name = queue.pop();
    const manifest = manifests.get(name)?.manifest;
    if (manifest === undefined) continue;
    for (const dep of [
      ...Object.keys(manifest.dependencies ?? {}),
      ...Object.keys(manifest.devDependencies ?? {}),
    ]) {
      if (manifests.has(dep) && !names.has(dep)) {
        names.add(dep);
        queue.push(dep);
      }
    }
  }
  return names;
}

const utsWorkspaceClosure = utsClosure();

function resolveRelative(fromFile, spec) {
  const base = resolve(dirname(fromFile), spec);
  for (const candidate of [
    base,
    `${base}.ts`,
    `${base}.mjs`,
    `${base}.js`,
    join(base, 'index.ts'),
    join(base, 'index.mjs'),
    join(base, 'index.js'),
  ]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return undefined;
}

function moduleSpecifiers(file, text) {
  const parsed = parseSync(file, text);
  const specs = [];
  for (const item of parsed.module?.staticImports ?? []) {
    if (item.moduleRequest?.value) specs.push(item.moduleRequest.value);
  }
  for (const item of parsed.module?.staticExports ?? []) {
    for (const entry of item.entries ?? []) {
      if (entry.moduleRequest?.value) specs.push(entry.moduleRequest.value);
    }
  }
  for (const item of parsed.module?.dynamicImports ?? []) {
    const request = item.moduleRequest;
    if (!request || typeof request.start !== 'number' || typeof request.end !== 'number') continue;
    const literal = text.slice(request.start, request.end).trim();
    const match = /^(['"])(.*)\1$/.exec(literal);
    if (match) specs.push(match[2]);
  }
  return specs;
}

function suggestion(spec) {
  if (utsDeps.has(spec) || utsWorkspaceClosure.has(spec)) {
    return `It is in the cloudflare-uts closure: put the suite under services/uts/test/script (run by pnpm --filter cloudflare-uts test) instead of the wiring suites.`;
  }
  if (manifests.has(spec)) {
    return `It is the workspace package ${spec}; add it to root devDependencies or run the test inside that workspace.`;
  }
  return `Add it to root package.json devDependencies.`;
}

test('wiring suites import only packages in the root install closure', () => {
  const seen = new Set();
  const violations = [];
  const visit = file => {
    const absolute = resolve(root, file);
    if (seen.has(absolute) || !existsSync(absolute)) return;
    seen.add(absolute);
    const text = readFileSync(absolute, 'utf8');
    for (const spec of moduleSpecifiers(absolute, text)) {
      if (spec.startsWith('node:') || spec.startsWith('/') || builtins.has(spec)) continue;
      if (spec.startsWith('.')) {
        const target = resolveRelative(absolute, spec);
        if (target !== undefined) visit(relative(root, target));
        continue;
      }
      if (rootDeps.has(spec)) continue;
      violations.push(
        `${relative(root, absolute)}: bare import '${spec}' is not in the root package.json dependencies or devDependencies (the install the wiring job runs). ${suggestion(spec)}`
      );
    }
  };
  for (const suite of wiringSuites) visit(suite);
  assert.deepEqual(violations, []);
});
