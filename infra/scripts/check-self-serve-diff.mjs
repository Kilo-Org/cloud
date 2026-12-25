#!/usr/bin/env node
/** Base/head compare for self-serve tfvars: additions, removals/changes, exact entry fields, unknown top-level keys, duplicate KV names, names already in infra/*.tf. Value domains live in the typed variables. */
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
  let entries = [];
  if (list) entries = list.map(name => [name, name]);
  else if (raw && typeof raw === 'object' && !Array.isArray(raw)) entries = Object.entries(raw);
  const map = new Map();
  for (const [name, entry] of entries) {
    if (collection === 'kv_namespaces' && typeof name !== 'string') {
      errors.push(
        `kv_namespaces entry ${JSON.stringify(name)} must be a string name: replace it with a quoted string.`
      );
      continue;
    }
    map.set(name, canonical(entry));
    const keys =
      entry && typeof entry === 'object' && !Array.isArray(entry) ? Object.keys(entry).sort() : [];
    if (expected && JSON.stringify(keys) !== JSON.stringify([...expected].sort()))
      errors.push(
        `${collection} entry ${JSON.stringify(name)} must have exactly the fields ${expected.join(', ')}: add missing and remove extra fields.`
      );
  }
  return map;
}
export function checkSelfServeDiff({ base, head, declaredNames = new Set(), fields }) {
  const collections = ['d1_databases', 'r2_buckets', 'kv_namespaces', 'queues'];
  if (!head || typeof head !== 'object' || Array.isArray(head)) {
    return {
      ok: false,
      additions: [],
      error: 'Head file must be a JSON object: replace it with an object.',
    };
  }
  const errors = [];
  const additions = [];
  for (const key of Object.keys(head)) {
    if (!collections.includes(key))
      errors.push(
        `Unknown top-level key ${JSON.stringify(key)}: remove it; allowed keys are ${collections.join(', ')}.`
      );
  }
  for (const collection of collections) {
    const shape = head[collection];
    const wrongKind = Array.isArray(shape) ? 'array' : shape === null ? 'null' : typeof shape;
    const wrongShape =
      shape !== undefined &&
      (collection === 'kv_namespaces'
        ? !Array.isArray(shape)
        : !shape || typeof shape !== 'object' || Array.isArray(shape));
    if (wrongShape) {
      errors.push(
        `${collection} must be ${collection === 'kv_namespaces' ? 'an array of names' : 'an object keyed by name'}: replace the ${wrongKind} with ${collection === 'kv_namespaces' ? 'an array' : 'an object'}.`
      );
    }
    const baseMap = entryMap(base, collection, errors, null);
    const headMap = entryMap(head, collection, errors, fields?.[collection]);
    for (const name of new Set([...baseMap.keys(), ...headMap.keys()])) {
      if (!baseMap.has(name) && declaredNames.has(name))
        errors.push(
          `Name ${JSON.stringify(name)} is already declared in infra/*.tf: choose a name no existing resource uses (unique across all types).`
        );
      if (!headMap.has(name))
        errors.push(
          `Removed ${collection} entry ${JSON.stringify(name)}: restore it unchanged; additions only.`
        );
      else if (!baseMap.has(name)) additions.push({ collection, name });
      else if (baseMap.get(name) !== headMap.get(name))
        errors.push(
          `Changed ${collection} entry ${JSON.stringify(name)}: restore its original values; additions only.`
        );
    }
  }
  return errors.length
    ? { ok: false, additions: [], error: errors.join('; ') }
    : { ok: true, additions, error: null };
}
function duplicateKey(text) {
  const stack = [];
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === '"') {
      let end = i + 1;
      while (end < text.length) {
        if (text[end] === '\\') end += 2;
        else if (text[end] === '"') break;
        else end++;
      }
      let key;
      try {
        key = JSON.parse(text.slice(i, end + 1));
      } catch {
        return null;
      }
      const top = stack[stack.length - 1];
      if (top?.keys && top.expectingKey) {
        if (top.keys.has(key)) return key;
        top.keys.add(key);
        top.expectingKey = false;
      }
      i = end;
    } else if (char === '{') stack.push({ keys: new Set(), expectingKey: true });
    else if (char === '[') stack.push({ keys: null });
    else if (char === '}' || char === ']') stack.pop();
    else if (char === ',' && stack[stack.length - 1]?.keys)
      stack[stack.length - 1].expectingKey = true;
  }
  return null;
}
function main() {
  const [basePath, headPath, ...rest] = process.argv.slice(2);
  if (!basePath || !headPath || rest.length) {
    console.error('Usage: node infra/scripts/check-self-serve-diff.mjs <base.json> <head.json>');
    process.exit(2);
  }
  let head, base, fields, headText;
  try {
    headText = readFileSync(headPath, 'utf8');
    head = JSON.parse(headText);
    base = JSON.parse(readFileSync(basePath, 'utf8'));
  } catch (error) {
    fail(
      `::error::${String(error.message).replace(/[\r\n]+/g, ' ')}: fix the file path or JSON syntax and push again.`
    );
  }
  const duplicate = duplicateKey(headText);
  if (duplicate !== null) {
    fail(
      `::error::Duplicate key ${JSON.stringify(duplicate)} in the head file: remove the repeated key so each key appears once.`
    );
  }
  try {
    const text = readFileSync(join(dirname(resolve(headPath)), 'variables.tf'), 'utf8');
    fields = {};
    for (const name of ['d1_databases', 'r2_buckets', 'queues']) {
      const object = text.indexOf('object({', text.indexOf(`variable "${name}"`));
      fields[name] = [
        ...text.slice(object, text.indexOf('})', object)).matchAll(/^\s*([a-z_][a-z0-9_]*)\s*=/gm),
      ].map(m => m[1]);
    }
  } catch {
    fail(
      '::error::Failed to read variables.tf beside the head file: run this check from a complete checkout.'
    );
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
