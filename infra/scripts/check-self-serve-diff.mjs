#!/usr/bin/env node
/** Base/head compare for self-serve tfvars: additions, removals/changes, exact entry fields, duplicate KV names, names already in infra/*.tf. Value domains live in the typed variables. */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const canonical = v =>
  JSON.stringify(
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort())
      : v
  );
const fail = m => process.exit(console.error(m) ?? 1);
export function collectDeclaredNames(infraDir) {
  const names = new Set();
  if (!infraDir || !existsSync(resolve(infraDir))) return names;
  const pattern =
    /(?:\b(?:name|title|queue_name)\s*=\s*"((?:\\.|[^"\\])*)"|(?:^|[{,])\s*"((?:\\.|[^"\\])*)"\s*=)/gm;
  for (const entry of readdirSync(resolve(infraDir), { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.tf')) continue;
    const text = readFileSync(join(resolve(infraDir), entry.name), 'utf8');
    for (const m of text.matchAll(pattern)) names.add((m[1] ?? m[2]).replace(/\\(.)/g, '$1'));
  }
  return names;
}
function entryMap(file, collection, errors, expected) {
  const raw = file?.[collection];
  const list = collection === 'kv_namespaces' && Array.isArray(raw) ? raw : null;
  if (list && new Set(list).size !== list.length) errors.push('duplicate name in kv_namespaces');
  let entries = [];
  if (list) entries = list.map(name => [name, name]);
  else if (raw && typeof raw === 'object' && !Array.isArray(raw)) entries = Object.entries(raw);
  const map = new Map();
  for (const [name, entry] of entries) {
    map.set(name, canonical(entry));
    const keys =
      entry && typeof entry === 'object' && !Array.isArray(entry) ? Object.keys(entry).sort() : [];
    if (expected && JSON.stringify(keys) !== JSON.stringify([...expected].sort()))
      errors.push(`${collection} entry ${name} must have exactly fields ${expected}`);
  }
  return map;
}
export function checkSelfServeDiff({ base, head, declaredNames = new Set(), fields }) {
  const errors = [];
  const additions = [];
  for (const collection of ['d1_databases', 'r2_buckets', 'kv_namespaces', 'queues']) {
    const baseMap = entryMap(base, collection, errors, null);
    const headMap = entryMap(head, collection, errors, fields?.[collection]);
    for (const name of new Set([...baseMap.keys(), ...headMap.keys()])) {
      if (headMap.has(name) && declaredNames.has(name))
        errors.push(`Name ${name} is already declared in infra/*.tf`);
      if (!headMap.has(name)) errors.push(`Removed ${collection} entry ${name}`);
      else if (!baseMap.has(name)) additions.push({ collection, name });
      else if (baseMap.get(name) !== headMap.get(name))
        errors.push(`Changed ${collection} entry ${name}`);
    }
  }
  return errors.length
    ? { ok: false, additions: [], error: errors.join('; ') }
    : { ok: true, additions, error: null };
}
function main() {
  const [basePath, headPath, ...rest] = process.argv.slice(2);
  if (!basePath || !headPath || rest.length) {
    console.error('Usage: node infra/scripts/check-self-serve-diff.mjs <base.json> <head.json>');
    process.exit(2);
  }
  let head,
    base = {},
    fields;
  try {
    head = JSON.parse(readFileSync(headPath, 'utf8'));
    if (existsSync(basePath)) base = JSON.parse(readFileSync(basePath, 'utf8'));
    const text = readFileSync(join(dirname(resolve(headPath)), 'variables.tf'), 'utf8');
    fields = {};
    for (const name of ['d1_databases', 'r2_buckets', 'queues']) {
      const object = text.indexOf('object({', text.indexOf(`variable "${name}"`));
      fields[name] = [
        ...text.slice(object, text.indexOf('})', object)).matchAll(/^\s*([a-z_][a-z0-9_]*)\s*=/gm),
      ].map(m => m[1]);
    }
  } catch {
    fail('::error::Failed to read or parse a self-serve tfvars file or variables.tf');
  }
  const declaredNames = collectDeclaredNames('infra');
  const result = checkSelfServeDiff({ base, head, declaredNames, fields });
  if (!result.ok) fail(`::error::${result.error}`);
  if (!result.additions.length) console.log('No self-serve resource additions.');
  else {
    console.log(`Self-serve resource additions (${result.additions.length}):`);
    for (const { collection, name } of result.additions) {
      const type =
        collection === 'kv_namespaces'
          ? 'cloudflare_workers_kv_namespace'
          : `cloudflare_${collection.replace(/s$/, '')}`;
      console.log(`+ ${type}.self_serve[${JSON.stringify(name)}] (create)`);
    }
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
